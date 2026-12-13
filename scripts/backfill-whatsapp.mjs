// Разовая выгрузка: пересылает ВСЮ историю переписок Direct/Messenger на личный WhatsApp (WHATSAPP_RECIPIENT).
// Запуск (переменные Railway нужно подгрузить локально или выполнить прямо на хостинге):
//   node --env-file=.env scripts/backfill-whatsapp.mjs
// После первого успешного прогона дальнейшие новые сообщения пересылает уже обычный планировщик (каждые 5 минут).
import { PrismaClient } from "@prisma/client";
import crypto from "node:crypto";

const db = new PrismaClient();
const V = process.env.META_API_VERSION?.trim() || "v23.0";
const G = `https://graph.facebook.com/${V}`;

function decrypt(payload) {
  const hex = process.env.TOKEN_ENCRYPTION_KEY?.trim();
  if (!hex || hex.length !== 64) throw new Error("TOKEN_ENCRYPTION_KEY не задан (32 байта hex)");
  const [iv, tag, enc] = payload.split(".").map((s) => Buffer.from(s, "base64"));
  const d = crypto.createDecipheriv("aes-256-gcm", Buffer.from(hex, "hex"), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
}

async function graphGet(url) {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

function sanitizeParam(text) {
  return text.replace(/\s+/g, " ").trim().slice(0, 1000) || "(пусто)";
}

async function forwardToWhatsApp(line) {
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  const token = process.env.WHATSAPP_ACCESS_TOKEN?.trim();
  const to = process.env.WHATSAPP_RECIPIENT?.trim();
  const template = process.env.WHATSAPP_TEMPLATE_NAME?.trim() || "lead_forward";
  const lang = process.env.WHATSAPP_TEMPLATE_LANG?.trim() || "az";
  if (!phoneId || !token || !to) throw new Error("WHATSAPP_PHONE_NUMBER_ID / WHATSAPP_ACCESS_TOKEN / WHATSAPP_RECIPIENT не заданы");
  const body = { messaging_product: "whatsapp", to, type: "template",
    template: { name: template, language: { code: lang }, components: [{ type: "body", parameters: [{ type: "text", text: sanitizeParam(line) }] }] } };
  const res = await fetch(`${G}/${phoneId}/messages`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`WhatsApp Cloud API ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

/** Листает /{conversation-id}/messages до конца истории (с запасом по страницам) */
async function fullHistory(conversationId, token) {
  const out = [];
  let url = `${G}/${conversationId}/messages?${new URLSearchParams({ fields: "message,from,created_time", limit: "100", access_token: token })}`;
  for (let i = 0; url && i < 50; i++) {
    const r = await graphGet(url);
    out.push(...(r.data ?? []));
    url = r.paging?.next ?? "";
  }
  return out; // от новых к старым
}

async function run() {
  const to = process.env.WHATSAPP_RECIPIENT?.trim();
  if (!to) { console.error("Задайте WHATSAPP_RECIPIENT, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN в .env перед запуском"); process.exit(1); }

  for (const ws of await db.workspace.findMany()) {
    const pages = await db.account.findMany({ where: { workspaceId: ws.id, hidden: false, provider: "facebook", NOT: { externalId: { startsWith: "ads:" } } } });
    const igs = await db.account.findMany({ where: { workspaceId: ws.id, hidden: false, provider: "instagram" } });
    if (!pages.length) continue;
    const own = [...pages.map((p) => p.externalId), ...igs.flatMap((i) => [i.externalId, i.name.replace(/^@/, "")])];
    const mine = (from) => !!from && (own.includes(from.id ?? "") || own.includes(from.username ?? ""));

    for (const page of pages) {
      let token;
      try { token = decrypt(page.accessTokenEnc); } catch (e) { console.error(`${page.name}: не удалось расшифровать токен — ${e.message}`); continue; }

      for (const platform of igs.length ? ["instagram", "messenger"] : ["messenger"]) {
        let convs = [];
        try {
          let url = `${G}/${page.externalId}/conversations?${new URLSearchParams({ platform, fields: "id,updated_time,participants", limit: "50", access_token: token })}`;
          for (let i = 0; url && i < 10; i++) { const r = await graphGet(url); convs.push(...(r.data ?? [])); url = r.paging?.next ?? ""; }
        } catch (e) { console.error(`${platform}: не удалось получить список переписок — ${e.message}`); continue; }

        console.log(`${page.name} / ${platform}: ${convs.length} переписок`);
        for (const conv of convs) {
          let msgs;
          try { msgs = (await fullHistory(conv.id, token)).reverse(); } // от старых к новым
          catch (e) { console.error(`  ${conv.id}: ошибка истории — ${e.message}`); continue; }

          const who = (conv.participants?.data ?? []).find((p) => !mine(p));
          const name = who?.username ? `@${who.username}` : who?.name ?? "Без имени";

          // Если по этой переписке уже есть заявка и часть истории уже переслана планировщиком — не дублируем
          const lead = await db.lead.findFirst({ where: { workspaceId: ws.id, source: platform, externalId: conv.id } });
          const after = lead?.waLastSyncedAt ?? new Date(0);

          let last = null, failed = false;
          for (const m of msgs) {
            if (!m.message) continue;
            const at = new Date(m.created_time);
            if (at <= after) continue;
            const label = mine(m.from) ? `${name} (ответ)` : name;
            const line = `${platform === "instagram" ? "Instagram" : "Messenger"} • ${label}: ${m.message}`;
            try { await forwardToWhatsApp(line); last = at; await new Promise((r) => setTimeout(r, 1200)); }
            catch (e) { console.error(`  ${conv.id}: ${e.message}`); failed = true; break; } // стоп на этой переписке — вероятно не одобрен шаблон
          }
          if (last) {
            if (lead) await db.lead.update({ where: { id: lead.id }, data: { waLastSyncedAt: last } });
            console.log(`  ${name}: переслано сообщений до ${last.toISOString()}`);
          }
          if (failed) { console.error("Остановлено из-за ошибки WhatsApp API — проверьте шаблон/токен и перезапустите скрипт позже (уже отправленное не задублируется)."); process.exit(1); }
        }
      }
    }
  }
  console.log("Готово.");
}

run().finally(() => db.$disconnect());
