// Manual mode widget: статичные реквизиты из бота (/setreq) + окно ответа поддержки.
// Реквизиты: карта/телефон/имя — одинаковы для всех клиентов, обновляются из TG.
(() => {
  "use strict";

  const SEEN_KEY = "manual:support-seen:v1";
  let lastReqUpdate = 0;

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  let widgetEl = null;
  let hideTimer = null;

  function closeWidget() {
    if (!widgetEl) return;
    const el = widgetEl;
    el.classList.add("manual-widget--closing");
    setTimeout(() => el.remove(), 220);
    widgetEl = null;
  }

  function alreadySeen(at) {
    try {
      const saved = Number(localStorage.getItem(SEEN_KEY));
      return Number.isFinite(saved) && Number(at) <= saved;
    } catch { return false; }
  }

  function markSeen(at) {
    try { localStorage.setItem(SEEN_KEY, String(Number(at) || Date.now())); } catch {}
  }

  function showWidget(text, at) {
    if (widgetEl) closeWidget();
    markSeen(at);
    widgetEl = document.createElement("div");
    widgetEl.className = "manual-widget";
    widgetEl.setAttribute("role", "dialog");
    widgetEl.setAttribute("aria-label", "Qo'llab-quvvatlash xabari");
    widgetEl.innerHTML = `
      <div class="manual-widget__head">
        <div class="manual-widget__id">
          <img class="manual-widget__avatar" src="images/lawyer-avatar.webp" alt="NOZIMA ISROILOVA" onerror="this.style.display='none'">
          <div>
            <div class="manual-widget__name">NOZIMA ISROILOVA</div>
            <div class="manual-widget__role">To'lovlar qo'mitasining yetakchi yuridik mutaxassisi</div>
          </div>
        </div>
        <button type="button" class="manual-widget__close" aria-label="Yopish">✕</button>
      </div>
      <div class="manual-widget__body">
        <div class="manual-widget__bubble">${esc(text).replace(/\n/g, "<br>")}</div>
      </div>
      <div class="manual-widget__foot"><span class="manual-widget__online"></span> Onlayn</div>`;
    document.body.append(widgetEl);
    widgetEl.querySelector(".manual-widget__close").addEventListener("click", closeWidget);
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(closeWidget, 5 * 60 * 1000);
  }

  async function checkSupportMessage(invoiceId) {
    if (!invoiceId || document.hidden) return;
    try {
      const r = await fetch(`/api/support-message/${encodeURIComponent(invoiceId)}`, { cache: "no-store" });
      if (!r.ok) return;
      const data = await r.json().catch(() => ({}));
      if (data?.text && !alreadySeen(data.at)) showWidget(data.text, data.at);
    } catch { /* не критично */ }
  }

  // ── Статичные реквизиты из бота ───────────────────────────────────────
  function formatCard(card) {
    const digits = String(card ?? "").replace(/\D/g, "");
    return digits.replace(/(.{4})/g, "$1 ").trim();
  }

  let lastReqData = null;

  async function fetchGlobalRequisites(force = false) {
    if (!force && Date.now() - lastReqUpdate < 10_000) return lastReqData;
    lastReqUpdate = Date.now();
    try {
      const r = await fetch("/api/global-requisites", { cache: "no-store" });
      if (!r.ok) return lastReqData;
      const data = await r.json().catch(() => ({}));
      if (data?.card) {
        lastReqData = data;
        fillNativeBlocks(data);
      }
    } catch { /* не критично */ }
    return lastReqData;
  }

  // Заполняет ШТАТНЫЕ блоки страницы: receiver-card (карта) + receiver-name (имя)
  function fillNativeBlocks(data) {
    const d = data ?? lastReqData;
    if (!d?.card) return;
    const cardEl = document.getElementById("receiver-card");
    if (cardEl) cardEl.textContent = formatCard(d.card);
    const nameEl = document.getElementById("receiver-name");
    if (nameEl && d.owner) nameEl.textContent = d.owner;
    const instrEl = document.getElementById("instruction-name");
    if (instrEl && d.owner) instrEl.textContent = d.owner;
    // Система (Ipak xumo / HUMO / UZCARD) — в подпись карточного блока
    const cardLabel = document.querySelector('.requisite .requisite-label');
    if (cardLabel && d.bank && /Karta raqami/i.test(cardLabel.textContent)) {
      cardLabel.textContent = `Karta raqami (${d.bank})`;
    }
    // Кнопка копирования карты — копирует цифры карты
    const copyCardBtn = document.getElementById("copy-receiver-card");
    if (copyCardBtn) {
      copyCardBtn.removeAttribute("onclick");
      copyCardBtn.dataset.safeAction = "local";
      copyCardBtn.dataset.copy = String(d.card).replace(/\D/g, "");
      copyCardBtn.onclick = null;
    }
    const copyNameBtn = document.getElementById("copy-receiver-name");
    if (copyNameBtn && d.owner) {
      copyNameBtn.removeAttribute("onclick");
      copyNameBtn.dataset.safeAction = "local";
      copyNameBtn.dataset.copy = d.owner;
      copyNameBtn.onclick = null;
    }
  }

  const refreshGlobalRequisites = fetchGlobalRequisites;

  // Плановое обновление реквизитов (смена /setreq подтянется у открытых страниц)
  setInterval(() => {
    if (!document.hidden) void refreshGlobalRequisites(false);
  }, 60_000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refreshGlobalRequisites(false);
  });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => refreshGlobalRequisites(true), { once: true });
  } else {
    refreshGlobalRequisites(true);
  }

  function consumeState(data) {
    const message = data?.supportMessage;
    if (message?.text && !alreadySeen(message.at)) showWidget(message.text, message.at);
  }

  async function pollManualState(invoiceId, { onStatus } = {}) {
    if (!invoiceId || document.hidden) return;
    try {
      const r = await fetch(`/api/check-invoice/${encodeURIComponent(invoiceId)}?includeSupport=1`, { cache: "no-store" });
      if (!r.ok) return;
      const data = await r.json().catch(() => ({}));
      consumeState(data);
      if (typeof onStatus === "function") onStatus(data?.status);
      return data;
    } catch { /* не критично */ }
  }

  window.__manualWidget = { consumeState, pollManualState, checkSupportMessage, refreshGlobalRequisites, fillNativeBlocks, currentInvoiceId: () => window.__paymentCheck?.currentInvoiceId?.() ?? null };

  const css = document.createElement("style");
  css.textContent = `
.manual-widget{position:fixed;right:16px;bottom:16px;z-index:120;width:min(340px,calc(100vw - 24px));background:#fff;border-radius:16px 16px 4px 16px;box-shadow:0 12px 40px rgba(15,35,70,.28);font-family:inherit;overflow:hidden;animation:mw-in .24s cubic-bezier(.21,1.02,.73,1) both}
.manual-widget--closing{opacity:0;transform:translateY(12px) scale(.98);transition:all .2s ease}
@keyframes mw-in{from{opacity:0;transform:translateY(16px) scale(.97)}to{opacity:1;transform:none}}
.manual-widget__head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 14px;background:linear-gradient(135deg,#1e3a6e,#2563eb);color:#fff}
.manual-widget__id{display:flex;align-items:center;gap:10px;min-width:0}
.manual-widget__avatar{width:40px;height:40px;border-radius:50%;object-fit:cover;border:2px solid rgba(255,255,255,.85);flex-shrink:0}
.manual-widget__name{font-size:13.5px;font-weight:700;line-height:1.2}
.manual-widget__role{font-size:10.5px;opacity:.85;line-height:1.25;margin-top:2px}
.manual-widget__close{flex-shrink:0;width:28px;height:28px;border:0;border-radius:8px;background:rgba(255,255,255,.18);color:#fff;font-size:14px;cursor:pointer;transition:background .15s}
.manual-widget__close:hover{background:rgba(255,255,255,.32)}
.manual-widget__body{padding:12px 14px 6px;background:#f2f6fd}
.manual-widget__bubble{background:#fff;border:1px solid #dde7f5;border-radius:4px 14px 14px 14px;padding:10px 12px;font-size:13.5px;line-height:1.5;color:#1f3a5f;white-space:pre-wrap;word-break:break-word;box-shadow:0 2px 6px rgba(20,50,100,.06)}
.manual-widget__foot{display:flex;align-items:center;gap:6px;padding:8px 14px 12px;font-size:11px;color:#6b7a90;background:#f2f6fd}
.manual-widget__online{width:8px;height:8px;border-radius:50%;background:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.18)}
@media (max-width:640px){
.manual-widget{right:8px;left:8px;bottom:10px;width:auto;border-radius:14px 14px 4px 4px}
.manual-widget__bubble{font-size:13px;max-height:38vh;overflow-y:auto}
.manual-widget__role{font-size:10px}
}`;
  document.head.append(css);
})();
