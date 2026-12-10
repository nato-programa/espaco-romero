import { toSaoPauloParts } from "./scheduling.ts";
import { Agendamento, Env } from "./types.ts";

export interface IncomingWhatsAppMessage {
  messageId: string;
  from: string; // dígitos exatamente como entregues pela Meta (wa_id)
  contactName: string;
  text: string;
  unsupportedMedia: boolean;
}

/**
 * Responde ao desafio GET de verificação do Webhook na Meta Cloud API.
 */
export function verifyMetaWebhookChallenge(
  url: URL,
  expectedVerifyToken?: string
): Response {
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge") ?? "";

  if (
    mode === "subscribe" &&
    expectedVerifyToken &&
    token === expectedVerifyToken
  ) {
    return new Response(challenge, {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  return new Response("Forbidden: verify_token inválido", { status: 403 });
}

/**
 * Valida a assinatura HMAC-SHA256 enviada pela Meta no header `X-Hub-Signature-256`
 * quando `WHATSAPP_APP_SECRET` estiver configurado.
 */
export async function verifyMetaWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  appSecret?: string
): Promise<boolean> {
  if (!appSecret) return true; // opcional em ambiente inicial de teste
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;

  const receivedHex = signatureHeader.slice("sha256=".length).trim().toLowerCase();
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody));
  const computedHex = Array.from(new Uint8Array(sigBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  if (computedHex.length !== receivedHex.length) return false;
  let mismatch = 0;
  for (let i = 0; i < computedHex.length; i++) {
    mismatch |= computedHex.charCodeAt(i) ^ receivedHex.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * Extrai mensagens recebidas do payload oficial do WhatsApp Cloud API,
 * ignorando eventos de status (delivered, read, sent).
 */
export function extractIncomingWhatsAppMessages(
  payload: unknown
): IncomingWhatsAppMessage[] {
  const result: IncomingWhatsAppMessage[] = [];
  if (!payload || typeof payload !== "object") return result;

  const entries = (payload as { entry?: unknown[] }).entry;
  if (!Array.isArray(entries)) return result;

  for (const entry of entries) {
    const changes = (entry as { changes?: unknown[] })?.changes;
    if (!Array.isArray(changes)) continue;

    for (const change of changes) {
      const value = (change as { value?: Record<string, unknown> })?.value;
      if (!value || typeof value !== "object") continue;

      const contacts = Array.isArray(value.contacts)
        ? (value.contacts as Array<{ wa_id?: string; profile?: { name?: string } }>)
        : [];
      const contactNameByWaId = new Map<string, string>();
      for (const c of contacts) {
        if (c.wa_id && c.profile?.name) {
          contactNameByWaId.set(c.wa_id, c.profile.name);
        }
      }

      const messages = Array.isArray(value.messages)
        ? (value.messages as Array<Record<string, unknown>>)
        : [];

      for (const msg of messages) {
        const messageId = String(msg.id ?? "");
        const from = String(msg.from ?? "").replace(/\D+/g, "");
        if (!from) continue;

        const contactName =
          contactNameByWaId.get(from) ??
          contacts[0]?.profile?.name ??
          "";

        const type = String(msg.type ?? "");
        if (type === "text") {
          const body = String((msg.text as { body?: string })?.body ?? "").trim();
          if (body) {
            result.push({
              messageId,
              from,
              contactName,
              text: body,
              unsupportedMedia: false,
            });
          }
        } else if (type === "button") {
          const body = String((msg.button as { text?: string })?.text ?? "").trim();
          if (body) {
            result.push({
              messageId,
              from,
              contactName,
              text: body,
              unsupportedMedia: false,
            });
          }
        } else if (type === "interactive") {
          const inter = msg.interactive as {
            button_reply?: { title?: string };
            list_reply?: { title?: string };
          };
          const body = (
            inter?.button_reply?.title ??
            inter?.list_reply?.title ??
            ""
          ).trim();
          if (body) {
            result.push({
              messageId,
              from,
              contactName,
              text: body,
              unsupportedMedia: false,
            });
          }
        } else {
          // Áudio, imagem, figurinha ou documento
          result.push({
            messageId,
            from,
            contactName,
            text: `[Cliente enviou arquivo do tipo ${type || "mídia"}]`,
            unsupportedMedia: true,
          });
        }
      }
    }
  }

  return result;
}

export async function sendWhatsAppTextMessage(
  env: Env,
  toPhone: string,
  bodyText: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; status: number; responseBody: unknown }> {
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = env.WHATSAPP_ACCESS_TOKEN;
  const version = env.WHATSAPP_GRAPH_VERSION || "v21.0";

  if (!phoneNumberId || !accessToken) {
    throw new Error(
      "WHATSAPP_PHONE_NUMBER_ID ou WHATSAPP_ACCESS_TOKEN não configurados nas variáveis de ambiente."
    );
  }

  const url = `https://graph.facebook.com/${version}/${phoneNumberId}/messages`;
  const resp = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: toPhone.replace(/\D+/g, ""),
      type: "text",
      text: {
        preview_url: false,
        body: bodyText,
      },
    }),
  });

  let parsed: unknown = null;
  try {
    parsed = await resp.json();
  } catch {
    parsed = await resp.text();
  }

  return { ok: resp.ok, status: resp.status, responseBody: parsed };
}

/**
 * Envia lembrete de agendamento 1 dia antes usando Template de Utilidade aprovado na Meta
 * (ou texto simples caso WHATSAPP_REMINDER_MODE="text" durante testes na janela aberta de 24h).
 */
export async function sendWhatsAppReminder(
  env: Env,
  agendamento: Agendamento,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; status: number; responseBody: unknown }> {
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = env.WHATSAPP_ACCESS_TOKEN;
  const version = env.WHATSAPP_GRAPH_VERSION || "v21.0";

  if (!phoneNumberId || !accessToken) {
    throw new Error(
      "WHATSAPP_PHONE_NUMBER_ID ou WHATSAPP_ACCESS_TOKEN não configurados."
    );
  }

  const parts = toSaoPauloParts(agendamento.inicio);
  const servicoNome = agendamento.servico_nome || "seu atendimento";
  const mode = (env.WHATSAPP_REMINDER_MODE || "template").toLowerCase();

  if (mode === "text") {
    const text = `Oi, ${agendamento.cliente_nome}! Passando para lembrar do seu agendamento de ${servicoNome} no Espaço Romero amanhã (${parts.shortDateBR}) às ${parts.time}. Se precisar remarcar ou cancelar, é só me avisar por aqui!`;
    return await sendWhatsAppTextMessage(env, agendamento.cliente_telefone, text, fetchImpl);
  }

  const templateName = env.WHATSAPP_REMINDER_TEMPLATE_NAME || "lembrete_agendamento";
  const templateLang = env.WHATSAPP_REMINDER_TEMPLATE_LANG || "pt_BR";
  const url = `https://graph.facebook.com/${version}/${phoneNumberId}/messages`;

  const resp = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: agendamento.cliente_telefone.replace(/\D+/g, ""),
      type: "template",
      template: {
        name: templateName,
        language: { code: templateLang },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: agendamento.cliente_nome },
              { type: "text", text: servicoNome },
              { type: "text", text: `${parts.weekdayShort} (${parts.shortDateBR})` },
              { type: "text", text: parts.time },
            ],
          },
        ],
      },
    }),
  });

  let parsed: unknown = null;
  try {
    parsed = await resp.json();
  } catch {
    parsed = await resp.text();
  }

  return { ok: resp.ok, status: resp.status, responseBody: parsed };
}
