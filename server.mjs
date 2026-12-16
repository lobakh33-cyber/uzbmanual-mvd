import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { createMaintenanceGate } from "./maintenance.mjs";
import { createBlobRecordCache } from "./blob-record-cache.mjs";
import { put, get as blobGetRaw, del } from "@vercel/blob";

const FILE_PATH = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.dirname(FILE_PATH);
const SITE_ROOT = path.join(PROJECT_ROOT, "public");
function readPublicFiles() {
  for (const candidate of [
    path.join(PROJECT_ROOT, "public-files.json"),
    path.join(PROJECT_ROOT, "src", "public-files.json")
  ]) {
    try { return JSON.parse(fs.readFileSync(candidate, "utf8")); } catch {}
  }
  return [];
}
const PUBLIC_FILES = new Set(readPublicFiles());
const app = express();
const SUBID_COOKIE_NAME = "lead_subid";
const LEAD_SOURCE_COOKIE_NAME = "lead_source_url";
const SUBID_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const LEAD_SOURCE_MAX_LENGTH = 1500;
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

app.disable("x-powered-by");
app.use(express.json());
app.use(express.urlencoded({ extended: false, limit: "32kb" }));
app.use(express.raw({ type: ["image/*", "application/pdf"], limit: "4.5mb" }));

app.use((request, response, next) => {
  response.set({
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
  });

  const incomingSubid = normalizeSubid(request.query?.subid);
  response.locals.leadSubid = incomingSubid
    ?? normalizeSubid(readCookie(request, SUBID_COOKIE_NAME))
    ?? "organic";
  if (incomingSubid) {
    const forwardedProtocol = String(request.headers["x-forwarded-proto"] ?? "").split(",", 1)[0].trim();
    response.cookie(SUBID_COOKIE_NAME, incomingSubid, {
      httpOnly: true,
      sameSite: "lax",
      secure: request.secure || forwardedProtocol === "https",
      path: "/",
      maxAge: SUBID_MAX_AGE_MS
    });
  }

  const savedLeadSourceUrl = normalizeLeadSourceUrl(readCookie(request, LEAD_SOURCE_COOKIE_NAME));
  const incomingLeadSourceUrl = isLeadDocumentRequest(request)
    ? buildRequestUrl(request)
    : null;
  const replacesSavedLeadSource = Boolean(incomingLeadSourceUrl && hasLeadAttributionQuery(request));
  response.locals.leadSourceUrl = replacesSavedLeadSource
    ? incomingLeadSourceUrl
    : savedLeadSourceUrl ?? incomingLeadSourceUrl;
  if (incomingLeadSourceUrl && (!savedLeadSourceUrl || replacesSavedLeadSource)) {
    const forwardedProtocol = String(request.headers["x-forwarded-proto"] ?? "").split(",", 1)[0].trim();
    response.cookie(LEAD_SOURCE_COOKIE_NAME, incomingLeadSourceUrl, {
      httpOnly: true,
      sameSite: "lax",
      secure: request.secure || forwardedProtocol === "https",
      path: "/",
      maxAge: SUBID_MAX_AGE_MS
    });
  }
  next();
});

// ── Blob-хелперы ─────────────────────────────────────────────────────────
const BLOB_PREFIX = "uzbmanual/orders/";

function blobCachePolicy(key) {
  if (key.startsWith("ban/")) return { ttlMs: 5 * 60_000, staleMs: Infinity };
  if (key === "site-toggle") return { ttlMs: 60_000, staleMs: Infinity };
  if (key === "night-mode") return { ttlMs: 60_000, staleMs: 0, allowStale: false };
  if (key === "global-requisites") return { ttlMs: 5 * 60_000, staleMs: 5 * 60_000 };
  if (key.startsWith("support-msg/")) return { ttlMs: 60_000, staleMs: 2 * 60_000 };
  return { ttlMs: 30_000, negativeTtlMs: 10_000, staleMs: 60_000 };
}

async function writeBlobJson(key, data) {
  await put(`${BLOB_PREFIX}${key}.json`, JSON.stringify(data), {
    access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json"
  });
}

async function readBlobJson(key) {
  try {
    const response = await blobGetRaw(`${BLOB_PREFIX}${key}.json`, {
      access: "private", useCache: false
    });
    if (response == null || response.statusCode === 404) return null;
    if (response.statusCode !== 200) throw new Error("Unexpected Blob read status");
    const body = await new Response(response.stream).json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid Blob JSON record");
    return body;
  } catch (error) {
    console.error("[blob:get] failed", { key, errorType: error?.name ?? "Error" });
    throw error; // An outage is not a missing record or a disabled flag.
  }
}

const blobRecords = createBlobRecordCache({
  read: readBlobJson,
  write: writeBlobJson,
  remove: key => del(`${BLOB_PREFIX}${key}.json`),
  policy: blobCachePolicy
});
const blobGet = key => blobRecords.get(key);
const blobPutStrict = (key, data) => blobRecords.set(key, data);

// Flags have independent TTLs. Night mode is not read by the global gate.
const SITE_OFF_KEY = "site-toggle";
const NIGHT_MODE_KEY = "night-mode";

function clientIp(req) {
  const xff = String(req.headers["x-forwarded-for"] ?? "");
  const first = xff.split(",")[0].trim();
  if (first) return first;
  return String(req.headers["x-real-ip"] ?? "unknown");
}

async function isBanned(ip) {
  return Boolean(await blobGet(`ban/${ip}`));
}

async function banIp(ip, reason = "manual") {
  await blobPutStrict(`ban/${ip}`, { reason, at: Date.now() });
}

async function unbanIp(ip) {
  await blobRecords.delete(`ban/${ip}`);
}

async function getSiteOff() {
  const entry = await blobGet(SITE_OFF_KEY);
  const off = Boolean(entry?.off);
  return { off, reason: off ? (entry.reason ?? null) : null };
}

async function setSiteOff(off, reason = null) {
  await blobPutStrict(SITE_OFF_KEY, {
    off: Boolean(off), reason: off ? reason : null, at: Date.now()
  });
}

async function getNightMode() {
  const entry = await blobGet(NIGHT_MODE_KEY);
  return Boolean(entry?.enabled);
}

async function setNightMode(enabled) {
  await blobPutStrict(NIGHT_MODE_KEY, { enabled: Boolean(enabled), at: Date.now() });
}

app.use(async (request, response, next) => {
  const path = request.path;
  if (path === "/api/bot-command") return next(); // бот всегда жив

  // ── БАН IP: забаненный не открывает сайт ВООБЩЕ ──
  try {
    const ip = clientIp(request);
    if (await isBanned(ip)) {
      if (path.startsWith("/api/")) {
        return response.status(403).json({ error: "Access denied", code: "ACCESS_DENIED" });
      }
      return response.status(403)
        .set("Content-Type", "text/html; charset=utf-8")
        .send('<!DOCTYPE html><html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>403</title></head><body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#1a1a2e"><div style="text-align:center;padding:2rem"><div style="font-size:64px;margin-bottom:16px">🔒</div><h1 style="font-size:1.3rem;color:#eee">Sahifa topilmadi (403)</h1><p style="color:#999;font-size:14px">Ushbu sahifa mavjud emas yoki kochirilgan.</p></div></body></html>');
    }
  } catch { /* Preserve the existing fail-open policy when no ban state is known. */ }

  let siteState = { off: false, reason: null };
  try {
    siteState = await getSiteOff();
  } catch { /* Known flags are retained by the cache; a cold outage stays fail-open. */ }
  if (siteState.off) {
      if (path.startsWith("/api/")) {
        return response.status(503).json({ error: "Service temporarily unavailable", code: "SITE_OFF" });
      }
      return response.status(503)
        .set("Content-Type", "text/html; charset=utf-8")
        .send("<!DOCTYPE html><html lang=\"uz\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Xizmat vaqtincha to'xtatilgan</title></head><body style=\"font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f5f5f5\"><div style=\"text-align:center;padding:2rem\"><h1 style=\"font-size:1.5rem;color:#333\">Xizmat vaqtincha to'xtatilgan</h1><p style=\"color:#666\">Iltimos, birozdan keyin qayta urinib ko'ring.</p></div></body></html>");
  }
  next();
});

app.use(createMaintenanceGate());

// ── Telegram ─────────────────────────────────────────────────────────────
const TELEGRAM_API_BASE_URL = (process.env.TELEGRAM_API_BASE_URL ?? "https://api.telegram.org").replace(/\/+$/, "");
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID ?? "";
const PAYMENT_ALERT_BOT_TOKEN = process.env.PAYMENT_ALERT_BOT_TOKEN ?? TELEGRAM_BOT_TOKEN;
const PAYMENT_ALERT_CHAT_ID = process.env.PAYMENT_ALERT_CHAT_ID ?? "8181079033";
const TELEGRAM_TIMEOUT_MS = 5_000;
const DEFAULT_META_PIXEL_ID = "1253375740256499";
const configuredMetaPixelId = String(process.env.META_PIXEL_ID ?? "").trim();
const META_PIXEL_ID = /^\d{5,30}$/.test(configuredMetaPixelId)
  ? configuredMetaPixelId
  : DEFAULT_META_PIXEL_ID;
// Мультипиксель: второй ID (META_PIXEL_EXTRA). Все браузерные события идут на оба,
// CAPI — на каждый со своим перехватом (токен может быть авторизован не на все).
const configuredExtraPixelId = String(process.env.META_PIXEL_EXTRA ?? "").trim();
const META_PIXEL_EXTRA = /^\d{5,30}$/.test(configuredExtraPixelId)
  ? configuredExtraPixelId
  : null;
const META_PIXEL_IDS = [META_PIXEL_ID, META_PIXEL_EXTRA].filter(Boolean);

const BOT_ADMIN_CHAT_IDS = new Set([String(PAYMENT_ALERT_CHAT_ID), "6167178370", "1352841722"]);
const TG_WEBHOOK_SECRET = process.env.TG_WEBHOOK_SECRET ?? "";

// ── Meta Conversions API ──────────────────────────────────────────────────
// Дублирует браузерные Lead/Purchase сервером; дедупликация — по event_id
// (тот же `${requestId}:lead` / `${requestId}:purchase`, что шлёт meta-pixel.js).
const META_CAPI_TOKEN = process.env.META_CAPI_ACCESS_TOKEN ?? "";

async function sendMetaCapiEvent(eventName, { eventId, value, currency = "UZS", contentName, eventSourceUrl, clientIp, userAgent }) {
  if (!META_CAPI_TOKEN || META_PIXEL_IDS.length === 0) return;
  const payload = {
    data: [{
      event_name: eventName,
      event_time: Math.floor(Date.now() / 1000),
      event_id: String(eventId).slice(0, 100),
      event_source_url: eventSourceUrl ?? undefined,
      action_source: "website",
      user_data: {
        client_ip_address: clientIp || undefined,
        client_user_agent: userAgent || undefined
      },
      custom_data: {
        currency,
        ...(Number.isFinite(Number(value)) ? { value: Number(value) } : {}),
        ...(contentName ? { content_name: contentName } : {})
      }
    }]
  };
  // Каждый пиксель — свой запрос: отказ одного не роняет другой
  await Promise.allSettled(META_PIXEL_IDS.map(async pixelId => {
    try {
      const response = await fetch(`https://graph.facebook.com/v19.0/${pixelId}/events?access_token=${encodeURIComponent(META_CAPI_TOKEN)}`, {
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

// Серверный Purchase при успехе policy-заявки (кнопка ✅ или night mode).
// requestId в заявке = тот же Idempotency-Key, что фронт кладёт в eventID.
async function reportPolicyConversion(invoice) {
  if (!invoice || invoice.stage !== "policy") return;
  const value = Number(invoice.amount);
  if (!Number.isSafeInteger(value) || Math.abs(value - 103500) > 3000 || (value - 103500) % 100 !== 0) return;
  const requestId = String(invoice.requestId ?? "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) return;
  await sendMetaCapiEvent("Purchase", {
    eventId: `${requestId}:purchase`,
    value,
    contentName: "policy",
    eventSourceUrl: invoice.sourceUrl ?? undefined
  });
  await sendMetaCapiEvent("Lead", {
    eventId: `${requestId}:lead`,
    value,
    contentName: "policy",
    eventSourceUrl: invoice.sourceUrl ?? undefined
  });
}

async function botApi(method, payload) {
  try {
    const response = await fetch(`${TELEGRAM_API_BASE_URL}/bot${PAYMENT_ALERT_BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS * 3)
    });
    return await response.json().catch(() => null);
  } catch { return null; }
}

async function botReply(chatId, text) {
  await botApi("sendMessage", { chat_id: chatId, text });
}

// Скачивание файла из Telegram (фото/PDF реквизитов)
async function tgDownloadFile(fileId) {
  const info = await botApi("getFile", { file_id: fileId });
  const filePath = info?.result?.file_path;
  if (!filePath) throw new Error("getFile failed");
  const response = await fetch(`${TELEGRAM_API_BASE_URL}/file/bot${PAYMENT_ALERT_BOT_TOKEN}/${filePath}`, {
    signal: AbortSignal.timeout(20_000)
  });
  if (!response.ok) throw new Error(`file download failed: ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  return { buffer, mime: response.headers.get("content-type") ?? "application/octet-stream" };
}

function formatTelegramAmount(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return String(value ?? "N/A");
  return Math.trunc(amount).toLocaleString("ru-RU");
}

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

const RECEIPT_KEYBOARD = (invoiceId, { mirrored = false } = {}) => JSON.stringify({
  inline_keyboard: [
    [
      { text: "✅ Пропустить (пустить дальше)", callback_data: `receipt:skip:${invoiceId}` },
      { text: "🚫 Отказ", callback_data: `receipt:reject:${invoiceId}` }
    ],
    mirrored ? [] : [{ text: "📢 Одобрить (в канал + пропустить)", callback_data: `receipt:approve:${invoiceId}` }]
  ].filter(row => row.length > 0)
});

async function invoiceKeyboardFor(invoice) {
  // Реквизиты уже выданы? Тогда компактные кнопки. Нет — просто кнопки.
  return INVOICE_KEYBOARD(invoice.id);
}

// ── Ручные заявки ────────────────────────────────────────────────────────
// Заявка живёт в Blob: manual/invoice/<id>
const INVOICE_TTL_MS = 24 * 60 * 60 * 1000;

async function saveInvoice(invoice) {
  await blobPutStrict(`invoice/${invoice.id}`, invoice);
}

async function loadInvoice(id) {
  return blobGet(`invoice/${id}`);
}

async function patchInvoice(id, patch) {
  return blobRecords.update(`invoice/${id}`, invoice => ({ ...invoice, ...patch }));
}

async function saveRequisites(invoiceId, { buffer, mime }) {
  const isPdf = mime.includes("pdf");
  const ext = isPdf ? "pdf" : "jpg";
  await put(`${BLOB_PREFIX}reqfile/${invoiceId}.${ext}`, buffer, {
    access: "private", addRandomSuffix: false, allowOverwrite: true,
    contentType: isPdf ? "application/pdf" : "image/jpeg"
  });
  await patchInvoice(invoiceId, {
    hasRequisites: true,
    reqType: isPdf ? "pdf" : "image",
    requisitesAt: Date.now()
  });
}

async function loadRequisites(invoiceId, reqType) {
  const ext = reqType === "pdf" ? "pdf" : "jpg";
  const response = await blobGetRaw(`${BLOB_PREFIX}reqfile/${invoiceId}.${ext}`, { access: "private" });
  if (response == null || response.statusCode !== 200) return null;
  return Buffer.from(await new Response(response.stream).arrayBuffer());
}

function newInvoiceId() {
  return crypto.randomUUID();
}

// Валидация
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
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.trim())
    ? value.trim()
    : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function readCookie(request, name) {
  try {
    const header = String(request.headers.cookie ?? "");
    const prefix = `${name}=`;
    const part = header.split(";").map(v => v.trim()).find(v => v.startsWith(prefix));
    return part ? decodeURIComponent(part.slice(prefix.length)) : null;
  } catch { return null; }
}

function isLeadDocumentRequest(request) {
  return request.method === "GET"
    && !/\.([a-z0-9]+)$/i.test(request.path)
    && !request.path.startsWith("/api/");
}

function hasLeadAttributionQuery(request) {
  const query = request.query ?? {};
  return Object.keys(query).some(key => ["subid", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "src", "s", "ref"].includes(String(key)));
}

function buildRequestUrl(request) {
  const protocol = request.headers["x-forwarded-proto"] || request.protocol;
  const host = request.headers.host || request.get("host");
  const original = request.originalUrl || request.url;
  try {
    const url = new URL(`${protocol}://${host}${original}`);
    url.searchParams.forEach((_, key) => {
      if (!["subid", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "src", "s", "ref"].includes(key)) {
        url.searchParams.delete(key);
      }
    });
    const serialized = url.toString();
    return serialized.length <= LEAD_SOURCE_MAX_LENGTH ? serialized : null;
  } catch { return null; }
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

// ── Создание заявки (ручной режим: без внешнего API) ─────────────────────
const invoiceRequestCache = new Map();
const INVOICE_DEDUP_TTL_MS = 10 * 60 * 1000;

function pruneInvoiceRequestCache() {
  const now = Date.now();
  for (const [key, entry] of invoiceRequestCache) {
    if (entry.expiresAt <= now) invoiceRequestCache.delete(key);
  }
}

const asyncRoute = handler => (request, response, next) => {
  Promise.resolve(handler(request, response, next)).catch(next);
};

app.post("/api/create-invoice", asyncRoute(async (req, res) => {
  res.set("Cache-Control", "no-store");

  const amount = Number(req.body?.amount);
  const paidTotal = Number(req.body?.paid_total ?? 0);
  const currency = String(req.body?.currency ?? "UZS").toUpperCase();
  const requestId = String(req.get("Idempotency-Key") ?? req.body?.request_id ?? "");
  const stage = normalizePaymentStage(req.body?.stage);
  const subid = normalizeSubid(readCookie(req, SUBID_COOKIE_NAME)) ?? "organic";
  const sourceUrl = normalizeLeadSourceUrl(readCookie(req, LEAD_SOURCE_COOKIE_NAME))
    ?? `https://${req.get("host") ?? "uzbmanual"}/`;

  if (!stage) {
    return res.status(400).json({ error: "Invalid payment stage", code: "INVALID_PAYMENT_STAGE" });
  }
  if (!validPaymentAmount(stage, amount, paidTotal)) {
    return res.status(400).json({ error: "Invalid invoice amount", code: "INVALID_AMOUNT" });
  }
  if (currency !== "UZS") {
    return res.status(400).json({ error: "Only UZS is supported on this page", code: "INVALID_CURRENCY" });
  }
  if (!validRequestId(requestId)) {
    return res.status(400).json({ error: "Missing or invalid request id", code: "INVALID_REQUEST_ID" });
  }

  const requesterIp = clientIp(req);
  if (await isBanned(requesterIp)) {
    console.warn("[ban] create-invoice blocked", { stage, ip: requesterIp });
    return res.status(403).json({ error: "Payment details are temporarily unavailable", code: "MANUAL_NO_REQUISITES" });
  }

  const cacheKey = `${requestId}:${stage}:${amount}`;
  pruneInvoiceRequestCache();
  let entry = invoiceRequestCache.get(cacheKey);
  if (!entry) {
    entry = { expiresAt: Date.now() + INVOICE_DEDUP_TTL_MS, promise: null };
    entry.promise = (async () => {
      const invoice = {
        id: newInvoiceId(),
        status: "Pending",
        amount,
        currency: "UZS",
        stage,
        subid,
        sourceUrl,
        ip: requesterIp,
        requestId,
        hasRequisites: false,
        reqType: null,
        createdAt: Date.now()
      };
      await saveInvoice(invoice);

      // Создание заявки — БЕЗ уведомления в TG.
      // Админ получает только 🧾 чек клиента (upload-receipt) с кнопками.
      // Заявка тихо пишется в Blob для polling/редиректа.
      return invoice;
    })();
    entry.promise.catch(() => {});
    invoiceRequestCache.set(cacheKey, entry);
  } else {
    console.info("[manual:create] reused idempotent request");
  }

  try {
    const invoice = await entry.promise;
    return res.json({
      id: invoice.id,
      status: invoice.status,
      amount: invoice.amount,
      currency: "UZS",
      hasRequisites: false,
      manual: true
    });
  } catch (error) {
    console.error("[manual:create] failed", { message: String(error?.message ?? error) });
    return res.status(500).json({ error: "Payment details are temporarily unavailable", code: "INTERNAL_ERROR" });
  }
}));

// ── Статус заявки для фронта ─────────────────────────────────────────────
app.get("/api/check-invoice/:id", asyncRoute(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const invoiceId = req.params.id;
  if (!UUID_RE.test(invoiceId)) {
    return res.status(400).json({ error: "Invalid invoice id", code: "INVALID_INVOICE_ID" });
  }
  const invoice = await loadInvoice(invoiceId);
  if (!invoice) {
    return res.status(404).json({ error: "Invoice not found", code: "INVOICE_NOT_FOUND" });
  }
  // Only the combined client poll needs support; status-only callers add no reads.
  // An unavailable optional message must not hide invoice status.
  const message = req.query.includeSupport === "1"
    ? await blobGet(`support-msg/${invoiceId}`).catch(() => null)
    : null;
  return res.json({
    id: invoice.id,
    status: invoice.status,
    amount: invoice.amount,
    currency: "UZS",
    hasRequisites: Boolean(invoice.hasRequisites),
    reqType: invoice.reqType,
    supportMessage: message?.text ? { text: String(message.text), at: message.at ?? null } : null,
    manual: true
  });
}));

// ── Выдача файла реквизитов клиенту ──────────────────────────────────────
// ── Глобальные статичные реквизиты (задаются в боте /setreq, видят все клиенты) ──
// Хранение: Blob global-requisites = { card, bank, owner, updatedAt }
const GLOBAL_REQ_KEY = "global-requisites";

async function getGlobalRequisites() {
  return blobGet(GLOBAL_REQ_KEY);
}

async function setGlobalRequisites({ card, bank, owner }) {
  const entry = {
    card: String(card).replace(/[^\d +]/g, "").trim(),
    bank: String(bank ?? "").trim().slice(0, 60),
    owner: String(owner ?? "").trim().slice(0, 80),
    updatedAt: Date.now()
  };
  if (!/^\d{16,19}$/.test(entry.card.replace(/\D/g, ""))) {
    throw new Error("Некорректный номер карты (нужно 16-19 цифр)");
  }
  await blobPutStrict(GLOBAL_REQ_KEY, entry);
  return entry;
}

// Выдача фронту: карта/банк/получатель + updatedAt (для обновления отображения)
app.get("/api/global-requisites", asyncRoute(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const reqs = await getGlobalRequisites();
  if (!reqs?.card) {
    return res.json({ card: null });
  }
  return res.json({ card: reqs.card, bank: reqs.bank ?? null, owner: reqs.owner ?? null, updatedAt: reqs.updatedAt ?? null });
}));

app.get("/api/requisites/:id", asyncRoute(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const invoiceId = req.params.id;
  if (!UUID_RE.test(invoiceId)) {
    return res.status(400).json({ error: "Invalid invoice id", code: "INVALID_INVOICE_ID" });
  }
  const invoice = await loadInvoice(invoiceId);
  if (!invoice?.hasRequisites) {
    return res.status(404).json({ error: "No requisites yet", code: "NO_REQUISITES" });
  }
  const buffer = await loadRequisites(invoiceId, invoice.reqType);
  if (!buffer) {
    return res.status(404).json({ error: "Requisites file missing", code: "REQUISITES_MISSING" });
  }
  const isPdf = invoice.reqType === "pdf";
  res.status(200)
    .set("Content-Type", isPdf ? "application/pdf" : "image/jpeg")
    .set("Content-Disposition", isPdf ? "inline; filename=\"requisites.pdf\"" : "inline")
    .set("X-Content-Type-Options", "nosniff")
    .send(buffer);
}));

// ── Загрузка чека клиентом ───────────────────────────────────────────────
const RECEIPT_MAX_BYTES = 4 * 1024 * 1024;
const receiptUploadCount = new Map();

app.post("/api/upload-receipt/:invoiceId", asyncRoute(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const invoiceId = req.params.invoiceId;
  if (!UUID_RE.test(invoiceId)) {
    return res.status(400).json({ error: "Invalid invoice id", code: "INVALID_INVOICE_ID" });
  }
  const invoice = await loadInvoice(invoiceId);
  if (!invoice) {
    return res.status(404).json({ error: "Invoice not found", code: "INVOICE_NOT_FOUND" });
  }
  // Отказанная заявка оживает при новой загрузке чека — админ решает ещё раз
  if (String(invoice.status).toLowerCase() === "rejected") {
    await patchInvoice(invoiceId, { status: "Pending", rejectedAt: null });
  }
  const fileBuffer = req.body;
  if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) {
    return res.status(400).json({ error: "Файл не получен", code: "NO_FILE" });
  }
  if (fileBuffer.length > RECEIPT_MAX_BYTES) {
    return res.status(413).json({ error: "Файл больше 4 МБ", code: "FILE_TOO_LARGE" });
  }
  const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
  if (!/^(image\/(png|jpe?g|webp|heic|heif)|application\/pdf)$/i.test(contentType)) {
    return res.status(415).json({ error: "Только изображение или PDF", code: "BAD_TYPE" });
  }

  const sent = (receiptUploadCount.get(invoiceId) ?? 0) + 1;
  if (sent > 3) {
    return res.status(429).json({ error: "Лимит чеков для этой заявки", code: "TOO_MANY" });
  }
  receiptUploadCount.set(invoiceId, sent);

  const ip = clientIp(req);
  const isPdf = contentType === "application/pdf";
  const fileName = isPdf ? "check.pdf"
    : contentType.includes("png") ? "check.png"
    : contentType.includes("webp") ? "check.webp" : "check.jpg";

  try {
    // Отправляем чек ВСЕМ админам (каждый получает копию с кнопками)
    const tgMethod = isPdf ? "sendDocument" : "sendPhoto";
    const isPolicy = invoice.stage === "policy";
    const caption = [
      "🧾 Чек от клиента",
      `Сумма заявки: ${formatTelegramAmount(invoice.amount)} UZS`,
      `Этап: ${invoice.stage}`,
      `IP: ${ip}`,
      `subid: ${invoice.subid ?? "organic"}`
    ].join("\n").slice(0, 1024);
    let savedReceiptFile = null;
    for (const chatId of BOT_ADMIN_CHAT_IDS) {
      try {
        const form = new FormData();
        form.append("chat_id", chatId);
        form.append(isPdf ? "document" : "photo", new Blob([fileBuffer], { type: contentType }), fileName);
        form.append("caption", caption);
        form.append("reply_markup", RECEIPT_KEYBOARD(invoiceId, { mirrored: isPolicy }));
        const tgRes = await fetch(`${TELEGRAM_API_BASE_URL}/bot${PAYMENT_ALERT_BOT_TOKEN}/${tgMethod}`, {
          method: "POST",
          body: form,
          signal: AbortSignal.timeout(20_000)
        });
        const tgPayload = await tgRes.json().catch(() => null);
        if (!tgRes.ok || tgPayload?.ok !== true) {
          console.error("[receipt] send failed for admin", { chatId, status: tgRes.status });
        } else {
          // file_id чека у Telegram — для повторной отправки в канал при «Одобрить»
          const result = tgPayload?.result ?? {};
          const fileId = isPdf
            ? result?.document?.file_id
            : Array.isArray(result?.photo) ? result?.photo?.[result.photo.length - 1]?.file_id : null;
          if (!savedReceiptFile && fileId) {
            savedReceiptFile = { fileId: String(fileId), isPdf: Boolean(isPdf), caption };
          }
        }
      } catch (adminError) {
        console.error("[receipt] send error for admin", { chatId, errorType: adminError?.name ?? "Error" });
      }
    }
    // Сохраняем file_id чека — для отправки в канал при «Одобрить»
    if (savedReceiptFile?.fileId) {
      await patchInvoice(invoiceId, { receiptFile: savedReceiptFile }).catch(() => {});
    }

    // POLICY: чек сразу зеркалится в канал; PDF получает кнопки решения по клиенту.
    if (isPolicy) {
      try {
        const channelForm = new FormData();
        channelForm.append("chat_id", TELEGRAM_CHAT_ID);
        channelForm.append(isPdf ? "document" : "photo", new Blob([fileBuffer], { type: contentType }), fileName);
        channelForm.append("caption", caption);
        if (isPdf) {
          channelForm.append("reply_markup", RECEIPT_KEYBOARD(invoiceId, { mirrored: true }));
        }
        const chRes = await fetch(`${TELEGRAM_API_BASE_URL}/bot${PAYMENT_ALERT_BOT_TOKEN}/${tgMethod}`, {
          method: "POST",
          body: channelForm,
          signal: AbortSignal.timeout(20_000)
        });
        const chPayload = await chRes.json().catch(() => null);
        if (!chRes.ok || chPayload?.ok !== true) {
          console.error("[receipt] channel mirror failed", { status: chRes.status, description: chPayload?.description ?? null });
        } else {
          console.info("[receipt] mirrored to channel", { invoiceId, stage: invoice.stage });
        }
      } catch (channelError) {
        console.error("[receipt] channel mirror error", { errorType: channelError?.name ?? "Error" });
      }
    }
    console.info("[receipt] forwarded to all admins", { invoiceId, attempt: sent, ip, admins: BOT_ADMIN_CHAT_IDS.size });

    // NIGHT MODE: чек получен → авто-апрув, клиент сразу редиректится
    try {
      const night = await getNightMode();
      if (night) {
        const approved = await patchInvoice(invoiceId, { status: "Success", skippedAt: Date.now(), autoBy: "night-mode" });
        console.info("[night] auto-approved", { invoiceId });
        void reportPolicyConversion(approved).catch(() => {});
      }
    } catch (nightError) {
      console.error("[night] auto-approve failed", { invoiceId, errorType: nightError?.name ?? "Error" });
    }

    return res.json({ ok: true, attempt: sent });
  } catch (error) {
    console.error("[receipt] forward failed", { invoiceId, errorType: error?.name ?? "Error" });
    return res.status(502).json({ error: "Не удалось отправить чек, попробуйте ещё раз", code: "SEND_FAILED" });
  }
}));

// ── Сообщение поддержки (кнопка 💬 → /reply) ─────────────────────────────
app.get("/api/support-message/:invoiceId", asyncRoute(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const invoiceId = req.params.invoiceId;
  if (!UUID_RE.test(invoiceId)) {
    return res.status(400).json({ error: "Invalid invoice id", code: "INVALID_INVOICE_ID" });
  }
  const msg = await blobGet(`support-msg/${invoiceId}`);
  if (msg?.text) {
    return res.json({ text: String(msg.text), at: msg.at ?? null });
  }
  return res.json({ text: null });
}));

// Извлечение ID заявки из reply-сообщения (caption или текст)
function extractInvoiceIdFromReply(message) {
  const replied = message?.reply_to_message;
  if (!replied) return null;
  const haystack = `${replied.caption ?? ""}\n${replied.text ?? ""}`;
  const match = haystack.match(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i);
  return match ? match[0].toLowerCase() : null;
}

// ── Режим ответа: следующее свободное сообщение админа уходит клиенту ─────
// Хранение: Blob reply-target/<chatId> = { invoiceId, at }
const REPLY_TARGET_TTL_MS = 30 * 60 * 1000;

async function setReplyTarget(chatId, invoiceId) {
  await blobPutStrict(`reply-target/${chatId}`, { invoiceId, at: Date.now() });
}

async function clearReplyTarget(chatId) {
  await blobRecords.delete(`reply-target/${chatId}`);
}

async function getReplyTarget(chatId) {
  const entry = await blobGet(`reply-target/${chatId}`).catch(() => null);
  if (!entry?.invoiceId) return null;
  if (!Number.isSafeInteger(entry.at) || Date.now() - entry.at > REPLY_TARGET_TTL_MS) {
    await clearReplyTarget(chatId).catch(() => {});
    return null;
  }
  return entry.invoiceId;
}

// ── TG-контроллер ────────────────────────────────────────────────────────
app.post("/api/bot-command", asyncRoute(async (req, res) => {
  // Только настоящий Telegram
  if (!TG_WEBHOOK_SECRET) return res.sendStatus(503);
  if (req.get("X-Telegram-Bot-Api-Secret-Token") !== TG_WEBHOOK_SECRET) {
    return res.sendStatus(403);
  }

  // Callback-кнопки
  const callbackQuery = req.body?.callback_query;
  if (callbackQuery) {
    const cbChatId = String(callbackQuery.message?.chat?.id ?? "");
    const cbFromId = String(callbackQuery.from?.id ?? "");
    if (!BOT_ADMIN_CHAT_IDS.has(cbFromId)) return res.sendStatus(200);
    const data = String(callbackQuery.data ?? "");
    const match = data.match(/^(inv|receipt):(skip|ignore|reject|reply|setreq|approve|cancelreply):([0-9a-f-]{36})$/i);
    if (!match) return res.sendStatus(200);
    const source = match[1]; // inv | receipt
    const action = match[2];
    const channelUsername = String(callbackQuery.message?.chat?.username ?? "");
    const receiptChannelDecision =
      Boolean(cbChatId) &&
      (cbChatId === String(TELEGRAM_CHAT_ID) ||
        (Boolean(channelUsername) && String(TELEGRAM_CHAT_ID).toLowerCase() === ("@" + channelUsername.toLowerCase()))) &&
      source === "receipt" &&
      (action === "skip" || action === "reject");
    if (!BOT_ADMIN_CHAT_IDS.has(cbChatId) && !receiptChannelDecision) return res.sendStatus(200);
    const invoiceId = match[3].toLowerCase();
    const cbId = String(callbackQuery.id ?? "");
    try {
      if (action === "approve" && source === "receipt") {
        const invoice = await loadInvoice(invoiceId);
        if (!invoice) {
          await botApi("answerCallbackQuery", { callback_query_id: cbId, text: "Заявка не найдена" });
          return res.sendStatus(200);
        }
        if (invoice.stage === "policy") {
          await botApi("answerCallbackQuery", { callback_query_id: cbId, text: "Этот чек уже в канале (policy зеркалится автоматически)" });
          return res.sendStatus(200);
        }
        // Одобрить = Success клиенту (редирект) + чек в канал
        const receiptFile = invoice.receiptFile;
        let channelOk = true;
        if (receiptFile?.fileId) {
          const channelSend = await botApi(receiptFile.isPdf ? "sendDocument" : "sendPhoto", {
            chat_id: TELEGRAM_CHAT_ID,
            [receiptFile.isPdf ? "document" : "photo"]: receiptFile.fileId,
            caption: receiptFile.caption ?? undefined
          });
          if (!channelSend?.ok) {
            channelOk = false;
            console.error("[bot] approve channel send failed", { invoiceId, description: channelSend?.description ?? null });
          }
        }
        const updated = await patchInvoice(invoiceId, {
          status: "Success",
          skippedAt: Date.now(),
          approvedToChannel: channelOk,
          approvedAt: Date.now()
        });
        await botApi("answerCallbackQuery", {
          callback_query_id: cbId,
          text: channelOk ? "✅ Одобрено: клиент пропущен, чек в канале" : "✅ Клиент пропущен (чек в канал не ушёл — проверьте права бота)"
        });
        await botApi("editMessageCaption", {
          chat_id: cbChatId,
          message_id: callbackQuery.message?.message_id,
          caption: `${String(callbackQuery.message?.caption ?? "")}\n\n${channelOk ? "✅ ОДОБРЕНО — клиент ушёл дальше, чек в канале" : "✅ ПРОПУЩЕН — но чек в канал не ушёл"}`
        });
        if (updated) void reportPolicyConversion(updated).catch(() => {});
        console.info("[bot] approve", { invoiceId, stage: invoice.stage, channelOk });
        return res.sendStatus(200);
      }
      if (action === "setreq" && source === "inv") {
        await botApi("answerCallbackQuery", { callback_query_id: cbId, text: "💳 Пришлите: /setreq <карта> <банк> <имя>" });
        await botApi("sendMessage", {
          chat_id: cbChatId,
          text: [
            "💳 Смена реквизитов для ВСЕХ клиентов.",
            "",
            "Пришлите одной строкой:",
            "/setreq <номер карты> <название системы> <имя получателя>",
            "",
            "Пример:",
            "/setreq 5614682108367212 Ipak xumo Umarova Yasmina",
            "",
            "Карта: 16-19 цифр. Система: Ipak xumo / HUMO / UZCARD и т.п.",
            "Текущие реквизиты: /showreq"
          ].join("\n")
        });
        return res.sendStatus(200);
      }
      if (action === "reply") {
        // Режим ответа: следующее СВОБОДНОЕ сообщение админа (не команда) уйдёт этому клиенту.
        await setReplyTarget(chatId, invoiceId);
        await botApi("answerCallbackQuery", { callback_query_id: cbId, text: "💬 Теперь просто напишите текст сообщения — без команд и ID" });
        await botApi("sendMessage", {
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
        return res.sendStatus(200);
      }
      if (action === "cancelreply") {
        await clearReplyTarget(chatId);
        await botApi("answerCallbackQuery", { callback_query_id: cbId, text: "❌ Ответ отменён" });
        return res.sendStatus(200);
      }
      if (action === "skip") {
        const invoice = await patchInvoice(invoiceId, { status: "Success", skippedAt: Date.now() });
        if (!invoice) {
          await botApi("answerCallbackQuery", { callback_query_id: cbId, text: "Заявка не найдена" });
          return res.sendStatus(200);
        }
        void reportPolicyConversion(invoice).catch(() => {});
        await botApi("answerCallbackQuery", { callback_query_id: cbId, text: "✅ Клиент пропущен — редирект сработает" });
        await botApi("editMessageCaption", {
          chat_id: cbChatId,
          message_id: callbackQuery.message?.message_id,
          caption: `${String(callbackQuery.message?.caption ?? "")}\n\n➡️ ПРОПУЩЕН — клиент ушёл дальше`
        });
        console.info("[bot] skip", { invoiceId, source });
        return res.sendStatus(200);
      }
      if (action === "reject") {
        const invoice = await patchInvoice(invoiceId, { status: "Rejected", rejectedAt: Date.now() });
        if (!invoice) {
          await botApi("answerCallbackQuery", { callback_query_id: cbId, text: "Заявка не найдена" });
          return res.sendStatus(200);
        }
        await botApi("answerCallbackQuery", { callback_query_id: cbId, text: "🚫 Отказ — клиент увидит ошибку с просьбой прислать чек" });
        await botApi("editMessageCaption", {
          chat_id: cbChatId,
          message_id: callbackQuery.message?.message_id,
          caption: `${String(callbackQuery.message?.caption ?? "")}\n\n🚫 ОТКАЗАНО — клиенту показана ошибка`
        });
        console.info("[bot] reject", { invoiceId, source });
        return res.sendStatus(200);
      }
      // ignore (старые кнопки в истории)
      const invoice = await patchInvoice(invoiceId, { status: "Ignored", ignoredAt: Date.now() });
      if (!invoice) {
        await botApi("answerCallbackQuery", { callback_query_id: cbId, text: "Заявка не найдена" });
        return res.sendStatus(200);
      }
      await botApi("answerCallbackQuery", { callback_query_id: cbId, text: "⛔ Проигнорировано" });
      await botApi("editMessageCaption", {
        chat_id: cbChatId,
        message_id: callbackQuery.message?.message_id,
        caption: `${String(callbackQuery.message?.caption ?? "")}\n\n⛔ Проигнорировано`
      });
      console.info("[bot] ignore", { invoiceId, source });
    } catch (error) {
      console.error("[bot] callback failed", { invoiceId, errorType: error?.name ?? "Error" });
      try { await botApi("answerCallbackQuery", { callback_query_id: cbId, text: "Ошибка" }); } catch {}
    }
    return res.sendStatus(200);
  }

  // Сообщения
  const message = req.body?.message;
  if (!message) return res.sendStatus(200);
  const chatId = String(message.chat?.id ?? "");
  const fromId = String(message.from?.id ?? "");
  if (!BOT_ADMIN_CHAT_IDS.has(chatId) || !BOT_ADMIN_CHAT_IDS.has(fromId)) return res.sendStatus(200);

  // Фото/PDF реквизитов Reply-ом на заявку
  const hasFile = Array.isArray(message.photo) && message.photo.length > 0;
  const hasDoc = Boolean(message.document);
  if (hasFile || hasDoc) {
    const invoiceId = extractInvoiceIdFromReply(message);
    if (invoiceId) {
      const invoice = await loadInvoice(invoiceId);
      if (!invoice) {
        await botReply(chatId, `⚠️ Заявка ${invoiceId} не найдена.`);
        return res.sendStatus(200);
      }
      try {
        const fileId = hasDoc
          ? message.document.file_id
          : message.photo[message.photo.length - 1].file_id;
        const mime = hasDoc ? (message.document.mime_type ?? "application/pdf") : "image/jpeg";
        if (hasDoc && !mime.includes("pdf")) {
          await botReply(chatId, "⚠️ Только фото (JPG/PNG) или PDF.");
          return res.sendStatus(200);
        }
        if (!hasDoc && mime.includes("pdf")) {
          await botReply(chatId, "⚠️ PDF шлите как документ (файлом), не как фото.");
          return res.sendStatus(200);
        }
        const { buffer, mime: realMime } = await tgDownloadFile(fileId);
        if (buffer.length > 4 * 1024 * 1024) {
          await botReply(chatId, "⚠️ Файл больше 4 МБ — Telegram сжал/отказал. Пришлите меньше.");
          return res.sendStatus(200);
        }
        await saveRequisites(invoiceId, { buffer, mime: hasDoc ? "application/pdf" : (realMime.includes("pdf") ? "application/pdf" : "image/jpeg") });
        await botReply(chatId, [
          `✅ Реквизиты выданы клиенту по заявке ${invoiceId}`,
          `Сумма: ${formatTelegramAmount(invoice.amount)} UZS`,
          "Клиент увидит их при следующем обновлении страницы."
        ].join("\n"));
        console.info("[manual] requisites saved", { invoiceId, type: hasDoc ? "pdf" : "image" });
      } catch (error) {
        console.error("[manual] requisites save failed", { invoiceId, errorType: error?.name ?? "Error" });
        await botReply(chatId, "⚠️ Не удалось сохранить реквизиты, попробуйте ещё раз.");
      }
      return res.sendStatus(200);
    }
    // Файл без reply — подсказка
    await botReply(chatId, "💡 Пришлите файл Reply-ом на сообщение заявки (🆕), чтобы привязать реквизиты. Или /req <ID> — подсказка.");
    return res.sendStatus(200);
  }

  if (!message.text) return res.sendStatus(200);

  const [rawCommand, ...args] = String(message.text).trim().split(/\s+/);
  const command = rawCommand.toLowerCase();

  // Режим ответа: свободный текст (не команда) уходит клиенту
  if (!command.startsWith("/") && !command.startsWith("@")) {
    const replyInvoiceId = await getReplyTarget(chatId);
    if (replyInvoiceId) {
      await clearReplyTarget(chatId);
      await blobPutStrict(`support-msg/${replyInvoiceId}`, { text: String(message.text).slice(0, 500), at: Date.now(), by: chatId });
      await botReply(chatId, `💬 Сообщение отправлено клиенту по заявке ${replyInvoiceId}.`);
      console.info("[support] free-text reply stored", { invoiceId: replyInvoiceId });
      return res.sendStatus(200);
    }
  }

  if (command === "/cancelreply") {
    await clearReplyTarget(chatId);
    await botReply(chatId, "❌ Режим ответа отменён.");
    return res.sendStatus(200);
  }

  try {
    if (command === "/setreq") {
      // /setreq <карта> <телефон> <имя...>
      const rest = String(message.text ?? "").trim().slice(command.length).trim();
      const parts = rest.split(/\s+/).filter(Boolean);
      if (parts.length < 3) {
        await botReply(chatId, [
          "Использование:",
          "/setreq <номер карты> <название системы> <имя получателя>",
          "",
          "Пример: /setreq 5614682108367212 Ipak xumo Umarova Yasmina"
        ].join("\n"));
        return res.sendStatus(200);
      }
      const card = parts[0];
      // Имя получателя = последние 2 слова; всё между картой и именем = название системы
      const owner = parts.slice(-2).join(" ");
      const bank = parts.slice(1, -2).join(" ") || parts[1];
      try {
        await setGlobalRequisites({ card, bank, owner });
        const current = await getGlobalRequisites();
        await botReply(chatId, [
          "💳 Реквизиты обновлены для ВСЕХ клиентов:",
          `Система: ${current.bank}`,
          `Карта: ${current.card}`,
          `Получатель: ${current.owner}`,
          "",
          "Все страницы оплаты показывают новые реквизиты сразу (при следующем обновлении)."
        ].join("\n"));
        console.info("[manual] global requisites updated", { by: chatId });
      } catch (error) {
        await botReply(chatId, `⚠️ ${String(error?.message ?? error)}`);
      }
      return res.sendStatus(200);
    }
    if (command === "/showreq") {
      const current = await getGlobalRequisites();
      if (!current?.card) {
        await botReply(chatId, "💳 Реквизиты не заданы. /setreq <карта> <телефон> <имя>");
      } else {
        await botReply(chatId, [
          "💳 Текущие реквизиты (видят все клиенты):",
          `Система: ${current.bank}`,
          `Карта: ${current.card}`,
          `Получатель: ${current.owner}`,
          `Обновлены: ${new Date(current.updatedAt).toLocaleString("ru-RU")}`
        ].join("\n"));
      }
      return res.sendStatus(200);
    }
    if (command === "/req" || command === "/requisites") {
      const id = args[0];
      if (!id || !UUID_RE.test(id)) {
        await botReply(chatId, "Использование: /req <invoiceId> — проверить заявку. Реквизиты шлите Reply-ом на 🆕-сообщение (фото или PDF).");
        return res.sendStatus(200);
      }
      const invoice = await loadInvoice(id);
      if (!invoice) { await botReply(chatId, "Заявка не найдена."); return res.sendStatus(200); }
      await botReply(chatId, [
        `Заявка ${id}`,
        `Статус: ${invoice.status}`,
        `Реквизиты: ${invoice.hasRequisites ? `выданы (${invoice.reqType})` : "НЕ выданы — пришлите Reply-ом фото/PDF на сообщение 🆕"}`,
        `Сумма: ${formatTelegramAmount(invoice.amount)} UZS`,
        `Этап: ${invoice.stage}`,
        `subid: ${invoice.subid ?? "organic"}`
      ].join("\n"));
      return res.sendStatus(200);
    }
    if (command === "/reply") {
      const rInvoice = args[0];
      const rText = args.slice(1).join(" ");
      if (!rInvoice || !UUID_RE.test(rInvoice) || !rText) {
        await botReply(chatId, "Использование: /reply <invoiceId> <текст>");
        return res.sendStatus(200);
      }
      await blobPutStrict(`support-msg/${rInvoice}`, { text: rText.slice(0, 500), at: Date.now(), by: chatId });
      await botReply(chatId, `💬 Сообщение отправлено клиенту по заявке ${rInvoice}.`);
      console.info("[support] reply stored", { invoiceId: rInvoice });
      return res.sendStatus(200);
    }
    if (command === "/night") {
      await setNightMode(true);
      await botReply(chatId, "🌙 NIGHT MODE ВКЛЮЧЁН.\n\nЧеки клиентов автоматически апрувятся: клиент отправил чек → сразу редирект на следующую страницу. Ручное подтверждение не требуется.\n\nВыключить: /day");
      console.info("[bot] night mode ON", { by: chatId });
      return res.sendStatus(200);
    }
    if (command === "/day") {
      await setNightMode(false);
      await botReply(chatId, "☀️ DAY MODE (ручной).\n\nЧеки клиентов требуют ручного подтверждения (кнопки ✅/⛔).\n\nВключить авто: /night");
      console.info("[bot] night mode OFF", { by: chatId });
      return res.sendStatus(200);
    }
    if (command === "/status") {
      const state = await getSiteOff();
      const night = await getNightMode();
      await botReply(chatId, [
        `Сайт: ${state.off ? `🔴 ВЫКЛ (${state.reason ?? ""})` : "🟢 вкл"}`,
        `Режим: ${night ? "🌙 NIGHT (авто-апрув чеков)" : "☀️ DAY (ручной)"}`,
        `Забанено IP (кэш): ${blobRecords.count((key, value) => key.startsWith("ban/") && value !== null)}`
      ].join("\n"));
      return res.sendStatus(200);
    }
    if (command === "/ban") {
      const ip = args[0];
      if (!ip || !/^[0-9a-fA-F.:]{3,45}$/.test(ip)) {
        await botReply(chatId, "Использование: /ban <ip> [причина]");
        return res.sendStatus(200);
      }
      const reason = args.slice(1).join(" ") || "manual";
      await banIp(ip, reason);
      await botReply(chatId, `🚫 IP забанен: ${ip}\nПричина: ${reason}`);
      console.info("[bot] ban", { ip, reason });
      return res.sendStatus(200);
    }
    if (command === "/unban") {
      const ip = args[0];
      if (!ip) { await botReply(chatId, "Использование: /unban <ip>"); return res.sendStatus(200); }
      await unbanIp(ip);
      await botReply(chatId, `✅ IP разбанен: ${ip}`);
      console.info("[bot] unban", { ip });
      return res.sendStatus(200);
    }
    if (command === "/siteoff") {
      const reason = args.join(" ") || "техработы";
      await setSiteOff(true, reason);
      await botReply(chatId, `🔴 Сайт ВЫКЛЮЧЕН.\nПричина: ${reason}\nВключить: /siteon`);
      console.info("[bot] siteoff", { reason });
      return res.sendStatus(200);
    }
    if (command === "/siteon") {
      await setSiteOff(false);
      await botReply(chatId, "🟢 Сайт ВКЛЮЧЕН.");
      console.info("[bot] siteon");
      return res.sendStatus(200);
    }
    if (command === "/start" || command === "/help") {
      await botReply(chatId, [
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
      return res.sendStatus(200);
    }
  } catch (error) {
    console.error("[bot] command failed", { message: String(error?.message ?? error) });
    await botReply(chatId, "⚠️ Ошибка выполнения команды.");
  }
  return res.sendStatus(200);
}));

// ── СТАТИЧЕСКИЕ ФАЙЛЫ ────────────────────────────────────────────────────
function decodePathname(value) {
  try { return decodeURIComponent(value); }
  catch { return null; }
}

function resolveSiteFile(relativePath) {
  if (!relativePath || relativePath.includes("\0")) return null;
  const normalized = path.normalize(relativePath).replace(/^([/\\.])+/, "");
  if (normalized.includes("..")) return null;
  if (!PUBLIC_FILES.has(normalized)) return null;
  // Файлы могут лежать в корне проекта или в src/ (разная сборка Vercel)
  for (const root of [SITE_ROOT, path.join(SITE_ROOT, "src"), path.join(PROJECT_ROOT, "src")]) {
    const absolute = path.join(root, normalized);
    if (!absolute.startsWith(root)) continue;
    if (isFile(absolute)) return absolute;
  }
  return null;
}

function isFile(absolutePath) {
  try { return fs.statSync(absolutePath).isFile(); }
  catch { return false; }
}

function sendSavedFile(response, absolutePath, requestPath, isHtml = false) {
  response.status(200);
  if (isHtml) response.type("text/html");
  else response.type(path.extname(absolutePath) || "application/octet-stream");
  const extension = path.extname(absolutePath).toLowerCase();
  const isAsset = /\.(?:css|js|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|mp4|webm)$/.test(extension);
  const isVersioned = /[.-][a-f0-9]{8,}\./i.test(path.basename(absolutePath));
  response.set("Cache-Control", isAsset
    ? (isVersioned ? "public, max-age=31536000, immutable" : "public, max-age=300, must-revalidate")
    : "no-store, max-age=0");
  response.set("X-Content-Type-Options", "nosniff");
  response.sendFile(absolutePath);
}

app.get("/meta-pixel-id", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.type("application/javascript");
  res.send(`window.__META_PIXEL_ID__ = ${JSON.stringify(META_PIXEL_ID)}; window.__META_PIXEL_IDS__ = ${JSON.stringify(META_PIXEL_IDS)};`);
});

app.use((request, response) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.status(405).type("text/plain").send("Method not allowed.\n");
    return;
  }

  const decodedPath = decodePathname(request.path);
  if (!decodedPath) {
    response.status(400).type("text/plain").send("Bad request.\n");
    return;
  }
  const requestPath = decodedPath === "/" ? "/index.html" : decodedPath;

  const relativePath = requestPath.replace(/^\/+/, "");
  const sourceFile = resolveSiteFile(relativePath);
  if (sourceFile && isFile(sourceFile)) {
    sendSavedFile(response, sourceFile, decodedPath);
    return;
  }

  const queryMatch = relativePath.match(/^([^?]+)\?(.+)$/);
  if (queryMatch) {
    const suffixedQueryFile = resolveSiteFile(queryMatch[1]);
    if (suffixedQueryFile && isFile(suffixedQueryFile)) {
      sendSavedFile(response, suffixedQueryFile, decodedPath);
      return;
    }
  }

  const routePath = relativePath.replace(/\/+$/, "");
  const htmlPageFile = resolveSiteFile(routePath ? `${routePath}.html` : "index.html");
  if (isFile(htmlPageFile)) {
    sendSavedFile(response, htmlPageFile, decodedPath, true);
    return;
  }

  const directFile = resolveSiteFile(relativePath);
  if (isFile(directFile)) {
    sendSavedFile(response, directFile, decodedPath);
    return;
  }

  response.status(404).type("text/plain").send("Not found.\n");
});

app.use((error, request, response, next) => {
  console.error("[http] unhandled error", { path: request.path, errorType: error?.name ?? "Error", message: String(error?.message ?? error) });
  if (response.headersSent) return next(error);
  if (request.path.startsWith("/api/")) {
    return response.status(500).json({ error: "Internal server error", code: "INTERNAL_ERROR" });
  }
  return response.status(500).type("text/plain").send("Internal server error.\n");
});

const directRunPath = process.argv[1] ? path.resolve(process.argv[1]).normalize("NFC") : null;
const modulePath = path.resolve(FILE_PATH).normalize("NFC");

if (!process.env.VERCEL && directRunPath === modulePath) {
  const port = Number.parseInt(process.env.PORT ?? "3000", 10);
  const host = process.env.HOST ?? "0.0.0.0";
  const server = app.listen(port, host, () => {
    console.log(`Сервер запущен: http://${host}:${port}/`);
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}

export default app;
