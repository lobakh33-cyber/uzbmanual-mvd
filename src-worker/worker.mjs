// ─────────────────────────────────────────────────────────────────────────────
// uzbmanual — Cloudflare Workers порт server.mjs
// Хранилище: KV (JSON) + KV_FILES (бинарные реквизиты)
// Статика: ASSETS (public/), fallback 404
// ─────────────────────────────────────────────────────────────────────────────
import { KVStore } from "./kv-store.mjs";

const VALID_PAYMENT_STAGES = new Set([
  "policy", "pay2", "pay3", "pay4", "pay5", "pay6",
  "pay7", "pay8", "pay9", "pay10", "pay11"
]);
const PAYMENT_BASE_AMOUNTS = Object.freeze({
  policy: 103500,
  pay2: 646200,
  pay3: 692200,
  pay4: 765400,
  pay5: 930000,
  pay6: 1089800,
  pay7: 1218600,
  pay8: 1308400,
  pay9: 1576000,
  pay10: 1425200,
  pay11: 9900000
});
const PAYMENT_AMOUNT_VARIATION = 1500;
const PAYMENT_AMOUNT_VARIATIONS = Object.freeze({ pay11: 0 });
const PAYMENT_MAX_PAID_TOTAL = 100_000_000;
const PAYMENT_AMOUNT_STEP = 100;

const SUBID_COOKIE_NAME = "lead_subid";
const LEAD_SOURCE_COOKIE_NAME = "lead_source_url";
const SUBID_MAX_AGE_S = 30 * 24 * 60 * 60;
const LEAD_SOURCE_MAX_LENGTH = 1500;
const RECEIPT_MAX_BYTES = 4 * 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const SITE_OFF_KEY = "site-toggle";
const NIGHT_MODE_KEY = "night-mode";
const GLOBAL_REQ_KEY = "global-requisites";
const REPLY_TARGET_TTL_MS = 30 * 60 * 1000;

// ── Утилиты ──────────────────────────────────────────────────────────────

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }
  });

const text = (body, status = 200, headers = {}) =>
  new Response(body, { status, headers });

function readCookie(request, name) {
  try {
    const header = request.headers.get("cookie") ?? "";
    const prefix = `${name}=`;
    const part = header.split(";").map(v => v.trim()).find(v => v.startsWith(prefix));
    return part ? decodeURIComponent(part.slice(prefix.length)) : null;
  } catch { return null; }
}

function serializeCookie(name, value, { maxAge }) {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", "Secure", `Max-Age=${maxAge}`];
  return parts.join("; ");
}

function clientIp(request) {
  const xff = request.headers.get("x-forwarded-for") ?? "";
  const first = xff.split(",")[0].trim();
  if (first) return first;
  return request.headers.get("x-real-ip") ?? "unknown";
}

function normalizeSubid(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  if (!normalized || normalized.length > 100 || !/^[a-zA-Z0-9._-]+$/.test(normalized)) return null;
  return normalized;
}

function normalizePaymentStage(value) {
  const stage = String(value ?? "").trim();
  return VALID_PAYMENT_STAGES.has(stage) ? stage : null;
}

function validPaymentAmount(stage, amount, paidTotal = 0) {
  const baseAmount = PAYMENT_BASE_AMOUNTS[stage];
  const stageVariation = PAYMENT_AMOUNT_VARIATIONS[stage] ?? PAYMENT_AMOUNT_VARIATION;
  const expectedAmount = baseAmount + paidTotal;
  return Number.isSafeInteger(baseAmount)
    && Number.isSafeInteger(paidTotal)
    && paidTotal >= 0
    && paidTotal <= PAYMENT_MAX_PAID_TOTAL
    && Number.isSafeInteger(amount)
    && Math.abs(amount - expectedAmount) <= stageVariation
    && (amount - expectedAmount) % PAYMENT_AMOUNT_STEP === 0;
}

function validRequestId(value) {
  return typeof value === "string" && UUID_RE.test(value.trim()) ? value.trim() : null;
}

function normalizeLeadSourceUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > LEAD_SOURCE_MAX_LENGTH) return null;
  try {
    const url = new URL(trimmed);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : null;
  } catch { return null; }
}

function isLeadDocumentRequest(url) {
  return !/\.[a-z0-9]+$/i.test(url.pathname) && !url.pathname.startsWith("/api/");
}

const ATTRIBUTION_KEYS = ["subid", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "src", "s", "ref"];

function hasLeadAttributionQuery(url) {
  for (const key of url.searchParams.keys()) {
    if (ATTRIBUTION_KEYS.includes(key)) return true;
  }
  return false;
}

function buildLeadSourceUrl(url, host, proto) {
  try {
    const clean = new URL(`${proto}://${host}${url.pathname}${url.search}`);
    for (const key of [...clean.searchParams.keys()]) {
      if (!ATTRIBUTION_KEYS.includes(key)) clean.searchParams.delete(key);
    }
    const serialized = clean.toString();
    return serialized.length <= LEAD_SOURCE_MAX_LENGTH ? serialized : null;
  } catch { return null; }
}

function newInvoiceId() {
  return crypto.randomUUID();
}

function formatTelegramAmount(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return String(value ?? "N/A");
  return Math.trunc(amount).toLocaleString("ru-RU");
}

// ── Обработчик ───────────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const store = new KVStore({ kv: env.KV, kvFiles: env.KV_FILES });
    const cookiesToSet = [];

    // SECURITY HEADERS (на все ответы)
    const securityHeaders = {
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow, noarchive",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
      "Content-Security-Policy": [
        "default-src 'self' data: blob:",
        "script-src 'self' 'unsafe-inline' https://connect.facebook.net",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https://www.facebook.com",
        "font-src 'self' data:",
        "connect-src 'self' https://connect.facebook.net https://www.facebook.com",
        "frame-src 'none'",
        "object-src 'self'",
        "base-uri 'none'",
        "form-action 'none'"
      ].join("; ")
    };

    const withHeaders = (response) => {
      for (const [k, v] of Object.entries(securityHeaders)) response.headers.set(k, v);
      for (const c of cookiesToSet) response.headers.append("Set-Cookie", c);
      return response;
    };

    try {
      // ── Subid/lead-source куки (до всего) ──
      const incomingSubid = normalizeSubid(url.searchParams.get("subid"));
      if (incomingSubid) {
        cookiesToSet.push(serializeCookie(SUBID_COOKIE_NAME, incomingSubid, { maxAge: SUBID_MAX_AGE_S }));
      }
      const savedLeadSourceUrl = normalizeLeadSourceUrl(readCookie(request, LEAD_SOURCE_COOKIE_NAME));
      const incomingLeadSourceUrl = isLeadDocumentRequest(url)
        ? buildLeadSourceUrl(url, request.headers.get("host") ?? "uzbmanual", "https")
        : null;
      const replacesSavedLeadSource = Boolean(incomingLeadSourceUrl && hasLeadAttributionQuery(url));
      if (incomingLeadSourceUrl && (!savedLeadSourceUrl || replacesSavedLeadSource)) {
        cookiesToSet.push(serializeCookie(LEAD_SOURCE_COOKIE_NAME, incomingLeadSourceUrl, { maxAge: SUBID_MAX_AGE_S }));
      }

      // ── Роуты ──
      const path = url.pathname;

      if (path === "/meta-pixel-id") {
        const pixelId = env.META_PIXEL_ID ?? "1253375740256499";
        const ids = [pixelId, env.META_PIXEL_EXTRA].filter(Boolean);
        return withHeaders(text(
          `window.__META_PIXEL_ID__ = ${JSON.stringify(pixelId)}; window.__META_PIXEL_IDS__ = ${JSON.stringify(ids)};`,
          200, { "Content-Type": "application/javascript", "Cache-Control": "no-store" }
        ));
      }

      if (path === "/api/bot-command" && request.method === "POST") {
        return withHeaders(await handleBotCommand(request, env, store, ctx));
      }

      // ── БАН IP + site-off (для всего кроме бота) ──
      if (path.startsWith("/api/")) {
        const banned = await store.get(`ban/${clientIp(request)}`).catch(() => null);
        if (banned) return withHeaders(json({ error: "Access denied", code: "ACCESS_DENIED" }, 403));
        const siteState = await store.get(SITE_OFF_KEY).catch(() => null);
        if (siteState?.off) return withHeaders(json({ error: "Service temporarily unavailable", code: "SITE_OFF" }, 503));
      } else {
        const banned = await store.get(`ban/${clientIp(request)}`).catch(() => null);
        if (banned) return withHeaders(text(BAN_HTML, 403, { "Content-Type": "text/html; charset=utf-8" }));
        const siteState = await store.get(SITE_OFF_KEY).catch(() => null);
        if (siteState?.off) return withHeaders(text(SITE_OFF_HTML, 503, { "Content-Type": "text/html; charset=utf-8" }));
      }

      // ── API ──
      if (path === "/api/create-invoice" && request.method === "POST") {
        return withHeaders(await handleCreateInvoice(request, env, store, cookiesToSet.length ? url : null));
      }
      const checkInvoice = path.match(/^\/api\/check-invoice\/([0-9a-f-]{36})$/i);
      if (checkInvoice && request.method === "GET") {
        return withHeaders(await handleCheckInvoice(request, env, store, checkInvoice[1], url));
      }
      if (path === "/api/global-requisites" && request.method === "GET") {
        return withHeaders(await handleGlobalRequisites(store));
      }
      const reqFile = path.match(/^\/api\/requisites\/([0-9a-f-]{36})$/i);
      if (reqFile && request.method === "GET") {
        return withHeaders(await handleGetRequisites(store, reqFile[1]));
      }
      const uploadReceipt = path.match(/^\/api\/upload-receipt\/([0-9a-f-]{36})$/i);
      if (uploadReceipt && request.method === "POST") {
        return withHeaders(await handleUploadReceipt(request, env, store, uploadReceipt[1], ctx));
      }
      const supportMsg = path.match(/^\/api\/support-message\/([0-9a-f-]{36})$/i);
      if (supportMsg && request.method === "GET") {
        return withHeaders(await handleSupportMessage(store, supportMsg[1]));
      }

      // ── Статика через ASSETS ──
      if (request.method === "GET" || request.method === "HEAD") {
        const assetKey = path === "/" ? "index.html"
          : path.endsWith(".html") ? path.slice(1)
          : `${path.replace(/^\/+/, "").replace(/\/+$/, "")}.html`;
        // Сначала пробуем точный файл (styles.css, images/...), потом clean-route → .html
        const direct = path.replace(/^\/+/, "") || "index.html";
        let asset = await env.ASSETS.fetch(new URL(`https://assets.local/${direct}`));
        if (asset.status === 404 && !path.includes(".")) {
          const routePath = path.replace(/^\/+/, "").replace(/\/+$/, "");
          asset = await env.ASSETS.fetch(new URL(`https://assets.local/${routePath ? `${routePath}.html` : "index.html"}`));
        }
        if (asset.status !== 404) {
          const response = new Response(asset.body, asset);
          response.headers.set("Cache-Control", "no-store, max-age=0");
          if (/\.([a-z0-9]+)$/i.test(direct) && !direct.endsWith(".html")) {
            response.headers.set("Cache-Control", "public, max-age=300, must-revalidate");
          }
          return withHeaders(response);
        }
        return withHeaders(text("Not found.\n", 404, { "Content-Type": "text/plain" }));
      }

      return withHeaders(text("Method not allowed.\n", 405, { "Content-Type": "text/plain" }));
    } catch (error) {
      console.error("[http] unhandled error", { path: url.pathname, errorType: error?.name ?? "Error", message: String(error?.message ?? error) });
      if (url.pathname.startsWith("/api/")) {
        return withHeaders(json({ error: "Internal server error", code: "INTERNAL_ERROR" }, 500));
      }
      return withHeaders(text("Internal server error.\n", 500, { "Content-Type": "text/plain" }));
    }
  }
};

const BAN_HTML = '<!DOCTYPE html><html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>403</title></head><body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#1a1a2e"><div style="text-align:center;padding:2rem"><div style="font-size:64px;margin-bottom:16px">🔒</div><h1 style="font-size:1.3rem;color:#eee">Sahifa topilmadi (403)</h1><p style="color:#999;font-size:14px">Ushbu sahifa mavjud emas yoki kochirilgan.</p></div></body></html>';
const SITE_OFF_HTML = "<!DOCTYPE html><html lang=\"uz\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Xizmat vaqtincha to'xtatilgan</title></head><body style=\"font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f5f5f5\"><div style=\"text-align:center;padding:2rem\"><h1 style=\"font-size:1.5rem;color:#333\">Xizmat vaqtincha to'xtatilgan</h1><p style=\"color:#666\">Iltimos, birozdan keyin qayta urinib ko'ring.</p></div></body></html>";

// ── Telegram ─────────────────────────────────────────────────────────────

function tgConfig(env) {
  return {
    baseUrl: (env.TELEGRAM_API_BASE_URL ?? "https://api.telegram.org").replace(/\/+$/, ""),
    botToken: env.PAYMENT_ALERT_BOT_TOKEN ?? env.TELEGRAM_BOT_TOKEN ?? "",
    chatId: env.TELEGRAM_CHAT_ID ?? "",
    alertChatId: env.PAYMENT_ALERT_CHAT_ID ?? "8181079033",
    adminIds: new Set([String(env.PAYMENT_ALERT_CHAT_ID ?? "8181079033"), "6167178370", "1352841722"]),
    webhookSecret: env.TG_WEBHOOK_SECRET ?? ""
  };
}

async function botApi(cfg, method, payload) {
  try {
    const response = await fetch(`${cfg.baseUrl}/bot${cfg.botToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000)
    });
    return await response.json().catch(() => null);
  } catch { return null; }
}

async function botReply(cfg, chatId, message) {
  await botApi(cfg, "sendMessage", { chat_id: chatId, text: message });
}

async function tgDownloadFile(cfg, fileId) {
  const info = await botApi(cfg, "getFile", { file_id: fileId });
  const filePath = info?.result?.file_path;
  if (!filePath) throw new Error("getFile failed");
  const response = await fetch(`${cfg.baseUrl}/file/bot${cfg.botToken}/${filePath}`, {
    signal: AbortSignal.timeout(20_000)
  });
  if (!response.ok) throw new Error(`file download failed: ${response.status}`);
  const buffer = new Uint8Array(await response.arrayBuffer());
  return { buffer, mime: response.headers.get("content-type") ?? "application/octet-stream" };
}

// ── Meta CAPI ────────────────────────────────────────────────────────────

async function sendMetaCapiEvent(env, eventName, { eventId, value, currency = "UZS", contentName, eventSourceUrl }) {
  const token = env.META_CAPI_ACCESS_TOKEN ?? "";
  const pixelIds = [env.META_PIXEL_ID ?? "1253375740256499", env.META_PIXEL_EXTRA].filter(Boolean);
  if (!token || pixelIds.length === 0) return;
  const payload = {
    data: [{
      event_name: eventName,
      event_time: Math.floor(Date.now() / 1000),
      event_id: String(eventId).slice(0, 100),
      event_source_url: eventSourceUrl ?? undefined,
      action_source: "website",
      custom_data: {
        currency,
        ...(Number.isFinite(Number(value)) ? { value: Number(value) } : {}),
        ...(contentName ? { content_name: contentName } : {})
      }
    }]
  };
  await Promise.allSettled(pixelIds.map(async pixelId => {
    try {
      const response = await fetch(`https://graph.facebook.com/v19.0/${pixelId}/events?access_token=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8_000)
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.error) {
        console.error("[meta-capi] send failed", { pixelId, eventName, status: response.status, error: result?.error?.message ?? null });
      }
    } catch (error) {
      console.error("[meta-capi] send error", { pixelId, eventName, errorType: error?.name ?? "Error" });
    }
  }));
}

async function reportPolicyConversion(env, invoice) {
  if (!invoice || invoice.stage !== "policy") return;
  const value = Number(invoice.amount);
  if (!Number.isSafeInteger(value) || Math.abs(value - 103500) > 3000 || (value - 103500) % 100 !== 0) return;
  const requestId = String(invoice.requestId ?? "");
  if (!UUID_RE.test(requestId)) return;
  await sendMetaCapiEvent(env, "Purchase", {
    eventId: `${requestId}:purchase`, value, contentName: "policy", eventSourceUrl: invoice.sourceUrl ?? undefined
  });
  await sendMetaCapiEvent(env, "Lead", {
    eventId: `${requestId}:lead`, value, contentName: "policy", eventSourceUrl: invoice.sourceUrl ?? undefined
  });
}

// ── Заявки ───────────────────────────────────────────────────────────────

async function handleCreateInvoice(request, env, store, _) {
  const body = await request.json().catch(() => ({}));
  const cfg = tgConfig(env);
  const amount = Number(body?.amount);
  const paidTotal = Number(body?.paid_total ?? 0);
  const currency = String(body?.currency ?? "UZS").toUpperCase();
  const requestId = validRequestId(request.headers.get("idempotency-key") ?? body?.request_id);
  const stage = normalizePaymentStage(body?.stage);
  const subid = normalizeSubid(readCookie(request, SUBID_COOKIE_NAME)) ?? "organic";
  const sourceUrl = normalizeLeadSourceUrl(readCookie(request, LEAD_SOURCE_COOKIE_NAME))
    ?? `https://${request.headers.get("host") ?? "uzbmanual"}/`;

  if (!stage) return json({ error: "Invalid payment stage", code: "INVALID_PAYMENT_STAGE" }, 400);
  if (!validPaymentAmount(stage, amount, paidTotal)) return json({ error: "Invalid invoice amount", code: "INVALID_AMOUNT" }, 400);
  if (currency !== "UZS") return json({ error: "Only UZS is supported on this page", code: "INVALID_CURRENCY" }, 400);
  if (!requestId) return json({ error: "Missing or invalid request id", code: "INVALID_REQUEST_ID" }, 400);

  const requesterIp = clientIp(request);
  const banned = await store.get(`ban/${requesterIp}`).catch(() => null);
  if (banned) {
    console.warn("[ban] create-invoice blocked", { stage, ip: requesterIp });
    return json({ error: "Payment details are temporarily unavailable", code: "MANUAL_NO_REQUISITES" }, 403);
  }

  // Идемпотентность через KV-ключ
  const dedupKey = `dedup:${requestId}:${stage}:${amount}`;
  const existingId = await store.get(dedupKey).catch(() => null);
  if (existingId?.id) {
    return json({ id: existingId.id, status: existingId.status, amount: existingId.amount, currency: "UZS", hasRequisites: false, manual: true });
  }

  const invoice = {
    id: newInvoiceId(),
    status: "Pending",
    amount, currency: "UZS", stage, subid, sourceUrl,
    ip: requesterIp, requestId,
    hasRequisites: false, reqType: null,
    createdAt: Date.now()
  };
  await store.put(`invoice/${invoice.id}`, invoice);
  await store.put(dedupKey, { id: invoice.id, status: invoice.status, amount: invoice.amount, at: Date.now() });
  return json({ id: invoice.id, status: invoice.status, amount: invoice.amount, currency: "UZS", hasRequisites: false, manual: true });
}

async function handleCheckInvoice(request, env, store, invoiceId, url) {
  if (!UUID_RE.test(invoiceId)) return json({ error: "Invalid invoice id", code: "INVALID_INVOICE_ID" }, 400);
  const invoice = await store.get(`invoice/${invoiceId}`);
  if (!invoice) return json({ error: "Invoice not found", code: "INVOICE_NOT_FOUND" }, 404);
  const message = url.searchParams.get("includeSupport") === "1"
    ? await store.get(`support-msg/${invoiceId}`).catch(() => null)
    : null;
  return json({
    id: invoice.id, status: invoice.status, amount: invoice.amount, currency: "UZS",
    hasRequisites: Boolean(invoice.hasRequisites), reqType: invoice.reqType,
    supportMessage: message?.text ? { text: String(message.text), at: message.at ?? null } : null,
    manual: true
  });
}

async function handleGlobalRequisites(store) {
  const reqs = await store.get(GLOBAL_REQ_KEY).catch(() => null);
  if (!reqs?.card) return json({ card: null });
  return json({ card: reqs.card, bank: reqs.bank ?? null, owner: reqs.owner ?? null, updatedAt: reqs.updatedAt ?? null });
}

async function handleGetRequisites(store, invoiceId) {
  if (!UUID_RE.test(invoiceId)) return json({ error: "Invalid invoice id", code: "INVALID_INVOICE_ID" }, 400);
  const invoice = await store.get(`invoice/${invoiceId}`);
  if (!invoice?.hasRequisites) return json({ error: "No requisites yet", code: "NO_REQUISITES" }, 404);
  const ext = invoice.reqType === "pdf" ? "pdf" : "jpg";
  const buffer = await store.getFile(`reqfile/${invoiceId}.${ext}`);
  if (!buffer) return json({ error: "Requisites file missing", code: "REQUISITES_MISSING" }, 404);
  const isPdf = invoice.reqType === "pdf";
  return new Response(buffer, {
    status: 200,
    headers: {
      "Content-Type": isPdf ? "application/pdf" : "image/jpeg",
      "Content-Disposition": isPdf ? 'inline; filename="requisites.pdf"' : "inline",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store"
    }
  });
}

async function handleUploadReceipt(request, env, store, invoiceId, ctx) {
  if (!UUID_RE.test(invoiceId)) return json({ error: "Invalid invoice id", code: "INVALID_INVOICE_ID" }, 400);
  const cfg = tgConfig(env);
  const invoice = await store.get(`invoice/${invoiceId}`);
  if (!invoice) return json({ error: "Invoice not found", code: "INVOICE_NOT_FOUND" }, 404);

  // Отказанная заявка оживает при новой загрузке чека
  if (String(invoice.status).toLowerCase() === "rejected") {
    await store.update(`invoice/${invoiceId}`, inv => ({ ...inv, status: "Pending", rejectedAt: null }));
  }

  const fileBuffer = new Uint8Array(await request.arrayBuffer());
  if (fileBuffer.length === 0) return json({ error: "Файл не получен", code: "NO_FILE" }, 400);
  if (fileBuffer.length > RECEIPT_MAX_BYTES) return json({ error: "Файл больше 4 МБ", code: "FILE_TOO_LARGE" }, 413);

  const contentType = String(request.headers.get("content-type") ?? "").toLowerCase();
  if (!/^(image\/(png|jpe?g|webp|heic|heif)|application\/pdf)($|;)/i.test(contentType)) {
    return json({ error: "Только изображение или PDF", code: "BAD_TYPE" }, 415);
  }

  // Лимит загрузок (по флагу в инвойсе — stateless окружение)
  const uploadCount = Number(invoice.receiptUploads ?? 0) + 1;
  if (uploadCount > 3) return json({ error: "Лимит чеков для этой заявки", code: "TOO_MANY" }, 429);

  const ip = clientIp(request);
  const isPdf = contentType.startsWith("application/pdf");
  const fileName = isPdf ? "check.pdf" : contentType.includes("png") ? "check.png" : contentType.includes("webp") ? "check.webp" : "check.jpg";

  try {
    const isPolicy = invoice.stage === "policy";
    const caption = [
      "🧾 Чек от клиента",
      `Сумма заявки: ${formatTelegramAmount(invoice.amount)} UZS`,
      `Этап: ${invoice.stage}`,
      `IP: ${ip}`,
      `subid: ${invoice.subid ?? "organic"}`
    ].join("\n").slice(0, 1024);

    const RECEIPT_KEYBOARD = (id, { mirrored = false } = {}) => JSON.stringify({
      inline_keyboard: [
        [
          { text: "✅ Пропустить (пустить дальше)", callback_data: `receipt:skip:${id}` },
          { text: "🚫 Отказ", callback_data: `receipt:reject:${id}` }
        ],
        ...(mirrored ? [] : [[{ text: "📢 Одобрить (в канал + пропустить)", callback_data: `receipt:approve:${id}` }]])
      ]
    });

    // ── ОТПРАВКА ЧЕКОВ АДМИНАМ — ПАРАЛЛЕЛЬНО, ФОНОМ (клиент получает ответ сразу) ──
    const sendToAdmin = async (chatId) => {
      try {
        const form = new FormData();
        form.append("chat_id", chatId);
        form.append(isPdf ? "document" : "photo", new Blob([fileBuffer], { type: contentType }), fileName);
        form.append("caption", caption);
        form.append("reply_markup", RECEIPT_KEYBOARD(invoiceId, { mirrored: isPolicy }));
        const tgRes = await fetch(`${cfg.baseUrl}/bot${cfg.botToken}/${isPdf ? "sendDocument" : "sendPhoto"}`, {
          method: "POST",
          body: form,
          signal: AbortSignal.timeout(20_000)
        });
        const tgPayload = await tgRes.json().catch(() => null);
        if (!tgRes.ok || tgPayload?.ok !== true) {
          console.error("[receipt] send failed for admin", { chatId, status: tgRes.status });
          return null;
        }
        const result = tgPayload?.result ?? {};
        const fileId = isPdf
          ? result?.document?.file_id
          : Array.isArray(result?.photo) ? result?.photo?.[result.photo.length - 1]?.file_id : null;
        return fileId ? { fileId: String(fileId), isPdf: Boolean(isPdf), caption } : null;
      } catch (adminError) {
        console.error("[receipt] send error", { chatId, errorType: adminError?.name ?? "Error" });
        return null;
      }
    };

    // ── ВСЯ ФОНОВАЯ РАБОТА: админы + KV + канал + night + CAPI ──
    const backgroundWork = (async () => {
      const adminResults = await Promise.allSettled([...cfg.adminIds].map(sendToAdmin));
      const savedReceiptFile = adminResults.find(r => r.status === "fulfilled" && r.value)?.value ?? null;

      if (savedReceiptFile?.fileId) {
        await store.update(`invoice/${invoiceId}`, inv => ({ ...inv, receiptFile: savedReceiptFile, receiptUploads: uploadCount })).catch(() => {});
      } else {
        await store.update(`invoice/${invoiceId}`, inv => ({ ...inv, receiptUploads: uploadCount })).catch(() => {});
      }

      // ── CHANNEL + NIGHT MODE — ПАРАЛЛЕЛЬНО ──
      const channelSendPromise = (async () => {
        if (!isPolicy) return;
        try {
          const channelForm = new FormData();
          channelForm.append("chat_id", cfg.chatId);
          channelForm.append(isPdf ? "document" : "photo", new Blob([fileBuffer], { type: contentType }), fileName);
          channelForm.append("caption", caption);
          if (isPdf) channelForm.append("reply_markup", RECEIPT_KEYBOARD(invoiceId, { mirrored: true }));
          await fetch(`${cfg.baseUrl}/bot${cfg.botToken}/${isPdf ? "sendDocument" : "sendPhoto"}`, {
            method: "POST",
            body: channelForm,
            signal: AbortSignal.timeout(20_000)
          });
        } catch (channelError) {
          console.error("[receipt] channel send failed", { invoiceId, errorType: channelError?.name ?? "Error" });
        }
      })();

      const nightApprovePromise = (async () => {
        try {
          const night = await store.get(NIGHT_MODE_KEY).catch(() => null);
          if (night?.enabled) {
            const approved = await store.update(`invoice/${invoiceId}`, inv => ({ ...inv, status: "Success", skippedAt: Date.now(), autoBy: "night-mode" }));
            console.info("[night] auto-approved", { invoiceId });
            if (approved) await reportPolicyConversion(env, approved);
          }
        } catch (nightError) {
          console.error("[night] auto-approve failed", { invoiceId, errorType: nightError?.name ?? "Error" });
        }
      })();

      await Promise.allSettled([channelSendPromise, nightApprovePromise]);
    })();

    if (ctx) ctx.waitUntil(backgroundWork);
    return json({ ok: true, attempt: uploadCount });
  } catch (error) {
    console.error("[receipt] forward failed", { invoiceId, errorType: error?.name ?? "Error" });
    return json({ error: "Не удалось отправить чек, попробуйте ещё раз", code: "SEND_FAILED" }, 502);
  }
}

async function handleSupportMessage(store, invoiceId) {
  if (!UUID_RE.test(invoiceId)) return json({ error: "Invalid invoice id", code: "INVALID_INVOICE_ID" }, 400);
  const msg = await store.get(`support-msg/${invoiceId}`);
  if (msg?.text) return json({ text: String(msg.text), at: msg.at ?? null });
  return json({ text: null });
}

// ── Бот-контроллер ───────────────────────────────────────────────────────

async function handleBotCommand(request, env, store, ctx) {
  const cfg = tgConfig(env);
  if (!cfg.webhookSecret) return new Response(null, { status: 503 });
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== cfg.webhookSecret) {
    return new Response(null, { status: 403 });
  }
  const body = await request.json().catch(() => ({}));

  const INVOICE_KEYBOARD = (invoiceId) => JSON.stringify({
    inline_keyboard: [
      [
        { text: "✅ Пропустить (пустить дальше)", callback_data: `inv:skip:${invoiceId}` },
        { text: "🚫 Отказ", callback_data: `inv:reject:${invoiceId}` }
      ],
      [{ text: "💬 Ответить клиенту", callback_data: `inv:reply:${invoiceId}` }],
      [{ text: "💳 Сменить реквизиты (всем клиентам)", callback_data: `inv:setreq:${invoiceId}` }]
    ]
  });

  // Callback-кнопки
  const callbackQuery = body?.callback_query;
  if (callbackQuery) {
    const cbChatId = String(callbackQuery.message?.chat?.id ?? "");
    const cbFromId = String(callbackQuery.from?.id ?? "");
    if (!cfg.adminIds.has(cbFromId)) return new Response(null, { status: 200 });
    const data = String(callbackQuery.data ?? "");
    const match = data.match(/^(inv|receipt):(skip|ignore|reject|reply|setreq|approve|cancelreply):([0-9a-f-]{36})$/i);
    if (!match) return new Response(null, { status: 200 });
    const source = match[1];
    const action = match[2];
    const channelUsername = String(callbackQuery.message?.chat?.username ?? "");
    const receiptChannelDecision =
      Boolean(cbChatId) &&
      (cbChatId === String(cfg.chatId) ||
        (Boolean(channelUsername) && String(cfg.chatId).toLowerCase() === ("@" + channelUsername.toLowerCase()))) &&
      source === "receipt" &&
      (action === "skip" || action === "reject");
    if (!cfg.adminIds.has(cbChatId) && !receiptChannelDecision) return new Response(null, { status: 200 });
    const invoiceId = match[3].toLowerCase();
    const cbId = String(callbackQuery.id ?? "");
    try {
      if (action === "approve" && source === "receipt") {
        // Спиннер гасим СРАЗУ — единственный await в ответе
        await botApi(cfg, "answerCallbackQuery", { callback_query_id: cbId, text: "⏳ Одобряю..." });
        // KV-запись Success — НЕМЕДЛЕННО, первая операция после спиннера.
        // Клиент с fast-poll (2с) увидит Success практически мгновенно.
        const updatePromise = store.update(`invoice/${invoiceId}`, inv => ({
          ...inv, status: "Success", skippedAt: Date.now(), approvedToChannel: true, approvedAt: Date.now()
        }));
        // Всё остальное — фон: чтение, канал, CAPI, подписи
        const work = (async () => {
          const [invoice] = await Promise.all([store.get(`invoice/${invoiceId}`), updatePromise]);
          if (!invoice) {
            await botApi(cfg, "sendMessage", { chat_id: cbChatId, text: "Заявка не найдена" });
            return;
          }
          if (invoice.stage === "policy") {
            await botApi(cfg, "sendMessage", { chat_id: cbChatId, text: "Этот чек уже в канале (policy зеркалится автоматически)" });
            return;
          }
          const updated = await updatePromise;
          await botApi(cfg, "answerCallbackQuery", { callback_query_id: cbId, text: "✅ Одобрено: клиент пропущен" });
          const receiptFile = invoice.receiptFile;
          let channelOk = true;
          if (receiptFile?.fileId) {
            const channelSend = await botApi(cfg, receiptFile.isPdf ? "sendDocument" : "sendPhoto", {
              chat_id: cfg.chatId,
              [receiptFile.isPdf ? "document" : "photo"]: receiptFile.fileId,
              caption: receiptFile.caption ?? undefined
            });
            if (!channelSend?.ok) {
              channelOk = false;
              console.error("[bot] approve channel send failed", { invoiceId, description: channelSend?.description ?? null });
            }
          }
          await botApi(cfg, "editMessageCaption", {
            chat_id: cbChatId,
            message_id: callbackQuery.message?.message_id,
            caption: `${String(callbackQuery.message?.caption ?? "")}\n\n${channelOk ? "✅ ОДОБРЕНО — клиент ушёл дальше, чек в канале" : "✅ ПРОПУЩЕН — но чек в канал не ушёл"}`
          });
          if (updated) await reportPolicyConversion(env, updated).catch(() => {});
        })();
        ctx.waitUntil(work);
        return new Response(null, { status: 200 });
      }
      if (action === "setreq" && source === "inv") {
        // Спиннер гасим мгновенно — единственный await
        await botApi(cfg, "answerCallbackQuery", { callback_query_id: cbId, text: "💬 Теперь просто напишите текст сообщения — без команд и ID" });
        const work = (async () => {
          await store.put(`reply-target/${cbChatId}`, { invoiceId, at: Date.now() });
          await botApi(cfg, "sendMessage", {
            chat_id: cbChatId,
            text: [
              "💬 Режим ответа клиенту.",
              "",
              "Просто напишите следующим сообщением текст — он уйдёт клиенту.",
              "Команды и ID писать не нужно.",
              "",
              `Заявка: ${invoiceId}`,
              "Отмена: /cancelreply"
            ].join("\n"),
            reply_markup: JSON.stringify({ inline_keyboard: [[{ text: "❌ Отменить ответ", callback_data: `inv:cancelreply:${invoiceId}` }]] })
          });
        })();
        ctx.waitUntil(work);
        return new Response(null, { status: 200 });
      }
      if (action === "cancelreply") {
        // Спиннер гасим мгновенно — единственный await
        await botApi(cfg, "answerCallbackQuery", { callback_query_id: cbId, text: "❌ Ответ отменён" });
        ctx.waitUntil(store.delete(`reply-target/${cbChatId}`));
        return new Response(null, { status: 200 });
      }
      if (action === "skip") {
        // Спиннер гасим мгновенно — единственный await
        await botApi(cfg, "answerCallbackQuery", { callback_query_id: cbId, text: "✅ Клиент пропущен — редирект сработает" });
        const work = (async () => {
          const invoice = await store.update(`invoice/${invoiceId}`, inv => ({ ...inv, status: "Success", skippedAt: Date.now() }));
          if (!invoice) {
            await botApi(cfg, "sendMessage", { chat_id: cbChatId, text: "Заявка не найдена" });
            return;
          }
          void reportPolicyConversion(env, invoice).catch(() => {});
          await botApi(cfg, "editMessageCaption", {
            chat_id: cbChatId,
            message_id: callbackQuery.message?.message_id,
            caption: `${String(callbackQuery.message?.caption ?? "")}\n\n➡️ ПРОПУЩЕН — клиент ушёл дальше`
          });
        })();
        ctx.waitUntil(work);
        return new Response(null, { status: 200 });
      }
      if (action === "reject") {
        // Спиннер гасим мгновенно — единственный await
        await botApi(cfg, "answerCallbackQuery", { callback_query_id: cbId, text: "🚫 Отказ — клиент увидит ошибку" });
        const work = (async () => {
          const invoice = await store.update(`invoice/${invoiceId}`, inv => ({ ...inv, status: "Rejected", rejectedAt: Date.now() }));
          if (!invoice) {
            await botApi(cfg, "sendMessage", { chat_id: cbChatId, text: "Заявка не найдена" });
            return;
          }
          await botApi(cfg, "editMessageCaption", {
            chat_id: cbChatId,
            message_id: callbackQuery.message?.message_id,
            caption: `${String(callbackQuery.message?.caption ?? "")}\n\n🚫 ОТКАЗАНО — клиенту показана ошибка`
          });
        })();
        ctx.waitUntil(work);
        return new Response(null, { status: 200 });
      }
      if (action === "ignore") {
        // Спиннер гасим мгновенно — единственный await
        await botApi(cfg, "answerCallbackQuery", { callback_query_id: cbId, text: "⛔ Проигнорировано" });
        const work = (async () => {
          const invoice = await store.update(`invoice/${invoiceId}`, inv => ({ ...inv, status: "Ignored", ignoredAt: Date.now() }));
          if (!invoice) {
            await botApi(cfg, "sendMessage", { chat_id: cbChatId, text: "Заявка не найдена" });
            return;
          }
          await botApi(cfg, "editMessageCaption", {
            chat_id: cbChatId,
            message_id: callbackQuery.message?.message_id,
            caption: `${String(callbackQuery.message?.caption ?? "")}\n\n⛔ Проигнорировано`
          });
        })();
        ctx.waitUntil(work);
      }
    } catch (error) {
      console.error("[bot] callback failed", { invoiceId, errorType: error?.name ?? "Error" });
      try { await botApi(cfg, "answerCallbackQuery", { callback_query_id: cbId, text: "Ошибка" }); } catch {}
    }
    return new Response(null, { status: 200 });
  }

  // Сообщения
  const message = body?.message;
  if (!message) return new Response(null, { status: 200 });
  const chatId = String(message.chat?.id ?? "");
  const fromId = String(message.from?.id ?? "");
  if (!cfg.adminIds.has(chatId) || !cfg.adminIds.has(fromId)) return new Response(null, { status: 200 });

  // Фото/PDF реквизитов Reply-ом на заявку
  const hasFile = Array.isArray(message.photo) && message.photo.length > 0;
  const hasDoc = Boolean(message.document);
  if (hasFile || hasDoc) {
    const replied = message.reply_to_message;
    const haystack = `${replied?.caption ?? ""}\n${replied?.text ?? ""}`;
    const invMatch = haystack.match(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i);
    const invoiceId = invMatch ? invMatch[0].toLowerCase() : null;
    if (invoiceId) {
      const invoice = await store.get(`invoice/${invoiceId}`);
      if (!invoice) {
        await botReply(cfg, chatId, `⚠️ Заявка ${invoiceId} не найдена.`);
        return new Response(null, { status: 200 });
      }
      try {
        const fileId = hasDoc ? message.document.file_id : message.photo[message.photo.length - 1].file_id;
        const mime = hasDoc ? (message.document.mime_type ?? "application/pdf") : "image/jpeg";
        if (hasDoc && !mime.includes("pdf")) {
          await botReply(cfg, chatId, "⚠️ Только фото (JPG/PNG) или PDF.");
          return new Response(null, { status: 200 });
        }
        if (!hasDoc && mime.includes("pdf")) {
          await botReply(cfg, chatId, "⚠️ PDF шлите как документ (файлом), не как фото.");
          return new Response(null, { status: 200 });
        }
        const { buffer, mime: realMime } = await tgDownloadFile(cfg, fileId);
        if (buffer.length > 4 * 1024 * 1024) {
          await botReply(cfg, chatId, "⚠️ Файл больше 4 МБ — Telegram сжал/отказал. Пришлите меньше.");
          return new Response(null, { status: 200 });
        }
        const finalMime = hasDoc ? "application/pdf" : (realMime.includes("pdf") ? "application/pdf" : "image/jpeg");
        const isPdf = finalMime.includes("pdf");
        const ext = isPdf ? "pdf" : "jpg";
        await store.putFile(`reqfile/${invoiceId}.${ext}`, buffer, isPdf ? "application/pdf" : "image/jpeg");
        await store.update(`invoice/${invoiceId}`, inv => ({
          ...inv, hasRequisites: true, reqType: isPdf ? "pdf" : "image", requisitesAt: Date.now()
        }));
        await botReply(cfg, chatId, [
          `✅ Реквизиты выданы клиенту по заявке ${invoiceId}`,
          `Сумма: ${formatTelegramAmount(invoice.amount)} UZS`,
          "Клиент увидит их при следующем обновлении страницы."
        ].join("\n"));
      } catch (error) {
        console.error("[manual] requisites save failed", { invoiceId, errorType: error?.name ?? "Error" });
        await botReply(cfg, chatId, "⚠️ Не удалось сохранить реквизиты, попробуйте ещё раз.");
      }
      return new Response(null, { status: 200 });
    }
    await botReply(cfg, chatId, "💡 Пришлите файл Reply-ом на сообщение заявки (🆕), чтобы привязать реквизиты. Или /req <ID> — подсказка.");
    return new Response(null, { status: 200 });
  }

  if (!message.text) return new Response(null, { status: 200 });

  const [rawCommand, ...args] = String(message.text).trim().split(/\s+/);
  const command = rawCommand.toLowerCase();

  // Режим ответа: свободный текст (не команда) уходит клиенту
  if (!command.startsWith("/") && !command.startsWith("@")) {
    const replyEntry = await store.get(`reply-target/${chatId}`).catch(() => null);
    if (replyEntry?.invoiceId && Number.isSafeInteger(replyEntry.at) && Date.now() - replyEntry.at <= REPLY_TARGET_TTL_MS) {
      await store.delete(`reply-target/${chatId}`);
      await store.put(`support-msg/${replyEntry.invoiceId}`, { text: String(message.text).slice(0, 500), at: Date.now(), by: chatId });
      await botReply(cfg, chatId, `💬 Сообщение отправлено клиенту по заявке ${replyEntry.invoiceId}.`);
      return new Response(null, { status: 200 });
    }
  }

  if (command === "/cancelreply") {
    await store.delete(`reply-target/${chatId}`);
    await botReply(cfg, chatId, "❌ Режим ответа отменён.");
    return new Response(null, { status: 200 });
  }

  try {
    if (command === "/setreq") {
      const rest = String(message.text ?? "").trim().slice(command.length).trim();
      const parts = rest.split(/\s+/).filter(Boolean);
      if (parts.length < 3) {
        await botReply(cfg, chatId, [
          "Использование:",
          "/setreq <номер карты> <название системы> <имя получателя>",
          "",
          "Пример: /setreq 5614682108367212 Ipak xumo Umarova Yasmina"
        ].join("\n"));
        return new Response(null, { status: 200 });
      }
      const card = parts[0];
      const owner = parts.slice(-2).join(" ");
      const bank = parts.slice(1, -2).join(" ") || parts[1];
      try {
        const entry = {
          card: String(card).replace(/[^\d +]/g, "").trim(),
          bank: String(bank ?? "").trim().slice(0, 60),
          owner: String(owner ?? "").trim().slice(0, 80),
          updatedAt: Date.now()
        };
        if (!/^\d{16,19}$/.test(entry.card.replace(/\D/g, ""))) {
          throw new Error("Некорректный номер карты (нужно 16-19 цифр)");
        }
        await store.put(GLOBAL_REQ_KEY, entry);
        await botReply(cfg, chatId, [
          "💳 Реквизиты обновлены для ВСЕХ клиентов:",
          `Система: ${entry.bank}`,
          `Карта: ${entry.card}`,
          `Получатель: ${entry.owner}`,
          "",
          "Все страницы оплаты показывают новые реквизиты сразу (при следующем обновлении)."
        ].join("\n"));
      } catch (error) {
        await botReply(cfg, chatId, `⚠️ ${String(error?.message ?? error)}`);
      }
      return new Response(null, { status: 200 });
    }
    if (command === "/showreq") {
      const current = await store.get(GLOBAL_REQ_KEY);
      if (!current?.card) {
        await botReply(cfg, chatId, "💳 Реквизиты не заданы. /setreq <карта> <телефон> <имя>");
      } else {
        await botReply(cfg, chatId, [
          "💳 Текущие реквизиты (видят все клиенты):",
          `Система: ${current.bank}`,
          `Карта: ${current.card}`,
          `Получатель: ${current.owner}`,
          `Обновлены: ${new Date(current.updatedAt).toLocaleString("ru-RU")}`
        ].join("\n"));
      }
      return new Response(null, { status: 200 });
    }
    if (command === "/req" || command === "/requisites") {
      const id = args[0];
      if (!id || !UUID_RE.test(id)) {
        await botReply(cfg, chatId, "Использование: /req <invoiceId> — проверить заявку. Реквизиты шлите Reply-ом на 🆕-сообщение (фото или PDF).");
        return new Response(null, { status: 200 });
      }
      const invoice = await store.get(`invoice/${id}`);
      if (!invoice) { await botReply(cfg, chatId, "Заявка не найдена."); return new Response(null, { status: 200 }); }
      await botReply(cfg, chatId, [
        `Заявка ${id}`,
        `Статус: ${invoice.status}`,
        `Реквизиты: ${invoice.hasRequisites ? `выданы (${invoice.reqType})` : "НЕ выданы — пришлите Reply-ом фото/PDF на сообщение 🆕"}`,
        `Сумма: ${formatTelegramAmount(invoice.amount)} UZS`,
        `Этап: ${invoice.stage}`,
        `subid: ${invoice.subid ?? "organic"}`
      ].join("\n"));
      return new Response(null, { status: 200 });
    }
    if (command === "/reply") {
      const rInvoice = args[0];
      const rText = args.slice(1).join(" ");
      if (!rInvoice || !UUID_RE.test(rInvoice) || !rText) {
        await botReply(cfg, chatId, "Использование: /reply <invoiceId> <текст>");
        return new Response(null, { status: 200 });
      }
      await store.put(`support-msg/${rInvoice}`, { text: rText.slice(0, 500), at: Date.now(), by: chatId });
      await botReply(cfg, chatId, `💬 Сообщение отправлено клиенту по заявке ${rInvoice}.`);
      return new Response(null, { status: 200 });
    }
    if (command === "/night") {
      await store.put(NIGHT_MODE_KEY, { enabled: true, at: Date.now() });
      await botReply(cfg, chatId, "🌙 NIGHT MODE ВКЛЮЧЁН.\n\nЧеки клиентов автоматически апрувятся: клиент отправил чек → сразу редирект на следующую страницу. Ручное подтверждение не требуется.\n\nВыключить: /day");
      return new Response(null, { status: 200 });
    }
    if (command === "/day") {
      await store.put(NIGHT_MODE_KEY, { enabled: false, at: Date.now() });
      await botReply(cfg, chatId, "☀️ DAY MODE (ручной).\n\nЧеки клиентов требуют ручного подтверждения (кнопки ✅/⛔).\n\nВключить авто: /night");
      return new Response(null, { status: 200 });
    }
    if (command === "/status") {
      const [state, night, banCount] = await Promise.all([
        store.get(SITE_OFF_KEY).catch(() => null),
        store.get(NIGHT_MODE_KEY).catch(() => null),
        store.countKeys("ban/").catch(() => "N/A")
      ]);
      ctx.waitUntil(botReply(cfg, chatId, [
        `Сайт: ${state?.off ? `🔴 ВЫКЛ (${state.reason ?? ""})` : "🟢 вкл"}`,
        `Режим: ${night?.enabled ? "🌙 NIGHT (авто-апрув чеков)" : "☀️ DAY (ручной)"}`,
        `Забанено IP: ${banCount}`
      ].join("\n")));
      return new Response(null, { status: 200 });
    }
    if (command === "/ban") {
      const ip = args[0];
      if (!ip || !/^[0-9a-fA-F.:]{3,45}$/.test(ip)) {
        await botReply(cfg, chatId, "Использование: /ban <ip> [причина]");
        return new Response(null, { status: 200 });
      }
      const reason = args.slice(1).join(" ") || "manual";
      await store.put(`ban/${ip}`, { reason, at: Date.now() });
      await botReply(cfg, chatId, `🚫 IP забанен: ${ip}\nПричина: ${reason}`);
      return new Response(null, { status: 200 });
    }
    if (command === "/unban") {
      const ip = args[0];
      if (!ip) { await botReply(cfg, chatId, "Использование: /unban <ip>"); return new Response(null, { status: 200 }); }
      await store.delete(`ban/${ip}`);
      await botReply(cfg, chatId, `✅ IP разбанен: ${ip}`);
      return new Response(null, { status: 200 });
    }
    if (command === "/siteoff") {
      const reason = args.join(" ") || "техработы";
      await store.put(SITE_OFF_KEY, { off: true, reason, at: Date.now() });
      await botReply(cfg, chatId, `🔴 Сайт ВЫКЛЮЧЕН.\nПричина: ${reason}\nВключить: /siteon`);
      return new Response(null, { status: 200 });
    }
    if (command === "/siteon") {
      await store.put(SITE_OFF_KEY, { off: false, reason: null, at: Date.now() });
      await botReply(cfg, chatId, "🟢 Сайт ВКЛЮЧЕН.");
      return new Response(null, { status: 200 });
    }
    if (command === "/start" || command === "/help") {
      await botReply(cfg, chatId, [
        "Ручной режим. Команды:",
        "💳 /setreq <карта> <система> <имя> — реквизиты для всех клиентов",
        "👀 /showreq — текущие реквизиты",
        "🆕 Заявка приходит с кнопками: ✅ Пропустить / 🚫 Отказ / 💬 Ответить",
        "📎 Реквизиты: Reply на сообщение 🆕 фото или PDF — клиент их увидит",
        "🧾 Чек клиента: те же кнопки + сумма заявки в подписи",
        "/req <id> — состояние заявки",
        "/reply <id> <текст> — сообщение клиенту (окно на сайте)",
        "/night — авто-апрув чеков (клиент → сразу редирект)",
        "/day — ручной режим (кнопки ✅/⛔)",
        "/ban <ip> [причина] / /unban <ip>",
        "/siteoff [причина] / /siteon / /status"
      ].join("\n"));
      return new Response(null, { status: 200 });
    }
  } catch (error) {
    console.error("[bot] command failed", { message: String(error?.message ?? error) });
    await botReply(cfg, chatId, "⚠️ Ошибка выполнения команды.");
  }
  return new Response(null, { status: 200 });
}
