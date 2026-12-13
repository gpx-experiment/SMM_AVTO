// Пересылка сообщений из Direct/Messenger на личный WhatsApp (050 213 16 05) через WhatsApp Cloud API.
// Бот сам никогда не начинает 24-часовую сессию с получателем, поэтому каждое сообщение шлём
// через заранее одобренный в Meta Business Manager шаблон (WHATSAPP_TEMPLATE_NAME) с одной
// переменной {{1}} — в неё подставляется готовый текст "Источник • Имя: сообщение".
import { env } from "./env";

const V = env("META_API_VERSION") || "v23.0";
const PHONE_ID = env("WHATSAPP_PHONE_NUMBER_ID");
const TOKEN = env("WHATSAPP_ACCESS_TOKEN");
const TEMPLATE = env("WHATSAPP_TEMPLATE_NAME") || "lead_forward";
const LANG = env("WHATSAPP_TEMPLATE_LANG") || "az";

export const whatsappReady = () => !!(PHONE_ID && TOKEN && env("WHATSAPP_RECIPIENT"));

/** Шаблонный параметр не может содержать переносы строк и подряд идущие пробелы/табы */
function sanitizeParam(text: string) {
  return text.replace(/\s+/g, " ").trim().slice(0, 1000) || "(пусто)";
}

async function callGraph(body: unknown) {
  const res = await fetch(`https://graph.facebook.com/${V}/${PHONE_ID}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    // Лёгкий ретрай на троттлинг/временные ошибки Graph API
    if ((res.status === 429 || res.status >= 500)) {
      await new Promise((r) => setTimeout(r, 1500));
      const retry = await fetch(`https://graph.facebook.com/${V}/${PHONE_ID}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify(body),
      });
      if (retry.ok) return;
      throw new Error(`WhatsApp Cloud API ${retry.status}: ${(await retry.text()).slice(0, 300)}`);
    }
    throw new Error(`WhatsApp Cloud API ${res.status}: ${text.slice(0, 300)}`);
  }
}

/** Пересылает одно сообщение клиента/переписки как готовый шаблон на WHATSAPP_RECIPIENT */
export async function forwardToWhatsApp(line: string) {
  if (!whatsappReady()) throw new Error("Не заданы WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN и WHATSAPP_RECIPIENT");
  await callGraph({
    messaging_product: "whatsapp",
    to: env("WHATSAPP_RECIPIENT"),
    type: "template",
    template: {
      name: TEMPLATE,
      language: { code: LANG },
      components: [{ type: "body", parameters: [{ type: "text", text: sanitizeParam(line) }] }],
    },
  });
}

/** Свободный текст — работает только если получатель написал боту в последние 24 часа (используется редко) */
export async function sendWhatsAppText(text: string) {
  if (!whatsappReady()) throw new Error("Не заданы WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN и WHATSAPP_RECIPIENT");
  await callGraph({ messaging_product: "whatsapp", to: env("WHATSAPP_RECIPIENT"), type: "text", text: { body: text.slice(0, 4096) } });
}

export const SOURCE_LABEL: Record<string, string> = { instagram: "Instagram", messenger: "Messenger" };

/** Готовая строка: "Instagram • @elvin.m: Salam, İcbari neçəyədir?" или "... (ответ): ..." для исходящих */
export function formatForward(platform: "instagram" | "messenger", name: string, text: string, fromCustomer: boolean) {
  const who = fromCustomer ? name : `${name} (ответ)`;
  return `${SOURCE_LABEL[platform] ?? platform} • ${who}: ${text}`;
}
