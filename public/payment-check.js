(() => {
  "use strict";

  const paymentScript = document.currentScript
    || document.querySelector('script[src*="payment-check.js"][data-page-key]');
  if (!paymentScript) return;

  const pageKey = String(paymentScript.dataset.pageKey || "").trim();
  const baseAmount = Number(paymentScript.dataset.amount);
  const amount = Number(window.PaymentAmounts?.getAmount(pageKey) ?? baseAmount);
  const nextPage = String(paymentScript.dataset.nextPage || "").trim();
  const trackPolicyConversion = paymentScript.dataset.trackPolicyConversion === "true";
  if (!Number.isSafeInteger(baseAmount) || baseAmount <= 0
    || !Number.isSafeInteger(amount) || amount <= 0
    || !/^[a-z0-9-]+$/i.test(pageKey) || !nextPage.startsWith("/")) {
    console.error("Invalid CrocoPay page configuration");
    return;
  }

  const paymentWindowMs = 10 * 60 * 1000;
  const statusPollIntervalMs = 5000;
  // Ускоренный poll после отправки чека: статус может смениться админом в TG
  // в любой момент — клиент должен увидеть Success максимум за 2 сек.
  const fastPollIntervalMs = 2000;
  const fastPollWindowMs = 10 * 60 * 1000;
  const lateStatusPollIntervalMs = 30_000;
  const lateStatusWindowMs = 30 * 60 * 1000;
  const storageVersion = "v4";
  const invoiceStorageKey = `crocopay:${pageKey}:invoice:${storageVersion}`;
  const requestIdStorageKey = `crocopay:${pageKey}:request-id:${storageVersion}`;
  const invoiceCreationLockName = `crocopay:${pageKey}:create-invoice:${storageVersion}`;
  const lateInvoiceStorageKey = `crocopay:${pageKey}:late-invoices:${storageVersion}`;
  const legacyInvoiceStorageKey = `crocopay:${pageKey}:invoice:v1`;
  const legacyRequestIdStorageKey = `crocopay:${pageKey}:request-id:v1`;

  let currentInvoiceId = null;
  let paymentDeadline = 0;
  let paymentCountdownInterval = null;
  let statusPollInterval = null;
  let fastPollStopTimeout = null;
  let statusCatchUpTimeout = null;
  let statusCheckPromise = null;
  let completedInvoiceId = null;
  const lateInvoices = new Map();
  let lateStatusPollInterval = null;
  let lateStatusStopTimeout = null;
  let lateStatusCheckPromise = null;
  let invoiceCreationPromise = null;
  let modalTimerInterval = null;
  let receiptSentAt = 0; // момент отправки чека — включает ускоренный polling

  const normalizedText = element => element?.textContent?.replace(/\s+/g, " ").trim() || "";
  const formatAmount = value => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  const setHidden = (element, hidden) => element?.classList.toggle("hidden", Boolean(hidden));

  function isValidCardNumber(value) {
    if (typeof value !== "string" || !/^[\d\s-]+$/.test(value.trim())) return false;
    const digits = value.replace(/\D/g, "");
    if (digits.length !== 16) return false;
    let sum = 0;
    let doubleDigit = false;
    for (let index = digits.length - 1; index >= 0; index -= 1) {
      let digit = Number(digits[index]);
      if (doubleDigit) {
        digit *= 2;
        if (digit > 9) digit -= 9;
      }
      sum += digit;
      doubleDigit = !doubleDigit;
    }
    return sum % 10 === 0;
  }

  function paymentRequisite(invoice) {
    const method = String(invoice?.payment_option || "").toUpperCase();
    if (isValidCardNumber(invoice?.card)) return { type: "card", value: invoice.card, method };
    if (!["PAYME", "CLICK"].includes(method) || invoice?.currency !== "UZS") return null;
    const phone = invoice?.phone;
    if (typeof phone !== "string" || !/^\+998\d{9}$/.test(phone)) return null;
    return { type: "phone", value: phone, method };
  }

  // Ручной режим: заявка валидна без карты (реквизиты придут файлом из бота)
  const MANUAL_MODE = true;
  function manualRequisite(invoice) {
    if (!MANUAL_MODE) return paymentRequisite(invoice);
    return validInvoiceId(invoice?.id) ? { type: "manual", value: invoice.id, method: "MANUAL" } : null;
  }

  const copyIcon = `
    <svg class="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"></path>
    </svg>`;

  function setupPaymentUi() {
    const heading = Array.from(document.querySelectorAll("h2, .requisite-label")).find(element =>
      /Qabul qiluvchining ismi|Qabul qiluvchi/i.test(normalizedText(element))
    );
    const checkButton = document.getElementById("check-payment-btn")
      || Array.from(document.querySelectorAll("button")).find(element =>
        /Men pul o'tkazdim/i.test(normalizedText(element))
      );
    const countdown = document.getElementById("payment-countdown")
      || Array.from(document.querySelectorAll("p, span")).find(element =>
        /^QOLGAN VAQT:/i.test(normalizedText(element))
      );
    if (!checkButton) {
      throw new Error("Payment page markup is incomplete");
    }

    if (countdown) {
      countdown.id = "payment-countdown";
      countdown.textContent = "QOLGAN VAQT: --:--";
    }
    checkButton.id = "check-payment-btn";
    checkButton.dataset.safeAction = "local";
    checkButton.disabled = !MANUAL_MODE; // ручной режим: кнопка активна сразу (заявка создастся по клику)

    let amountShell;
    let detailsElements;
    const existingCard = document.getElementById("receiver-card");
    const existingName = document.getElementById("receiver-name");

    if (existingCard && existingName) {
      const cardShell = existingCard.parentElement?.parentElement;
      const nameShell = existingName.parentElement?.parentElement;
      const amountCopy = document.getElementById("copy-payment-amount");
      amountShell = amountCopy?.parentElement;
      if (!cardShell || !nameShell || !amountShell) {
        throw new Error("Existing payment details markup is incomplete");
      }
      detailsElements = [cardShell, nameShell];
      // ВАЖНО: берём именно блок СУММЫ (.requisite-value), а не первый <p> —
      // иначе переименовываем заголовок «To'lov summasi» и получаем дубль id.
      const amountText = amountShell.querySelector(".requisite-value")
        || amountShell.querySelector("p.requisite-value")
        || amountShell.querySelector("p");
      if (amountText) {
        amountText.id = "payment-amount";
        amountText.textContent = `${formatAmount(amount)} UZS`;
      }
    } else {
      const recipientShell = heading.nextElementSibling;
      amountShell = recipientShell?.nextElementSibling;
      if (!recipientShell || !amountShell) {
        throw new Error("Payment details placeholders are missing");
      }
      recipientShell.innerHTML = `
        <div class="flex min-h-[50px] items-stretch overflow-hidden rounded-lg border border-blue-200 bg-white shadow-sm">
          <div class="flex flex-1 items-center px-4 py-3">
            <p id="receiver-card" class="text-lg font-bold text-gray-900 tracking-widest uppercase">Yuklanmoqda...</p>
          </div>
          <button type="button" id="copy-receiver-card" data-safe-action="local" class="flex w-[60px] shrink-0 items-center justify-center bg-[#2563eb] text-white transition-colors hover:bg-blue-600 disabled:cursor-not-allowed disabled:opacity-50" aria-label="Nusxa olish">${copyIcon}</button>
        </div>
        <div class="mt-4 flex min-h-[50px] items-stretch overflow-hidden rounded-lg border border-blue-200 bg-white shadow-sm">
          <div class="min-w-0 flex-1 px-4 py-3">
            <p class="mb-1 text-[11px] font-semibold uppercase tracking-wide text-blue-900">Qabul qiluvchining ismi va familiyasi</p>
            <p id="receiver-name" class="break-words text-base font-bold uppercase text-gray-900">Yuklanmoqda...</p>
          </div>
          <button type="button" id="copy-receiver-name" data-safe-action="local" class="flex w-[60px] shrink-0 items-center justify-center bg-[#2563eb] text-white transition-colors hover:bg-blue-600 disabled:cursor-not-allowed disabled:opacity-50" aria-label="Nusxa olish">${copyIcon}</button>
        </div>`;
      amountShell.innerHTML = `
        <div class="flex min-h-[50px] items-stretch overflow-hidden rounded-lg border border-blue-200 bg-white shadow-sm">
          <div class="flex flex-1 items-center px-4 py-3">
            <p id="payment-amount" class="text-lg font-bold text-gray-900 tracking-widest uppercase">${formatAmount(amount)} UZS</p>
          </div>
          <button type="button" id="copy-payment-amount" data-safe-action="local" class="flex w-[60px] shrink-0 items-center justify-center bg-[#2563eb] text-white transition-colors hover:bg-blue-600" aria-label="Nusxa olish">${copyIcon}</button>
        </div>`;
      detailsElements = [recipientShell];
    }

    const card = document.getElementById("receiver-card");
    const name = document.getElementById("receiver-name");
    const copyCard = document.getElementById("copy-receiver-card");
    const copyName = document.getElementById("copy-receiver-name");
    const copyAmount = document.getElementById("copy-payment-amount");
    if (!card || !name || !copyCard || !copyName || !copyAmount || !amountShell) {
      throw new Error("Payment controls are incomplete");
    }
    for (const button of [copyCard, copyName, copyAmount]) {
      button.removeAttribute("onclick");
      button.dataset.safeAction = "local";
    }

    let methodLabel = document.getElementById("payment-method-label");
    if (!methodLabel) {
      methodLabel = document.createElement("p");
      methodLabel.id = "payment-method-label";
      methodLabel.className = "mb-3 text-sm font-semibold text-blue-900";
      heading.after(methodLabel);
    }
    detailsElements.push(methodLabel);

    let warning = document.querySelector("[data-crocopay-warning]");
    if (!warning && /Diqqat:.*AYNAN/is.test(normalizedText(amountShell.nextElementSibling))) {
      warning = amountShell.nextElementSibling;
      warning.dataset.crocopayWarning = "true";
    }
    if (!warning) {
      warning = document.createElement("div");
      warning.dataset.crocopayWarning = "true";
      warning.className = "mb-6 flex items-start gap-3 rounded-lg border-l-4 border-yellow-400 bg-[#fff8e1] px-4 py-3 shadow-sm";
      warning.innerHTML = `
        <span class="mt-0.5 text-lg text-yellow-600" aria-hidden="true">⚠️</span>
        <p class="text-[13px] leading-snug text-gray-800">Diqqat: yuqorida ko'rsatilgan summani AYNAN o'sha holda o'tkazing. Boshqa summa (yaxlitlangan yoki kam) yuborilsa, to'lov avtomatik tasdiqlanmaydi.</p>`;
      amountShell.after(warning);
    }

    let requestPanel = document.getElementById("payment-details-request-panel");
    if (!requestPanel) {
      requestPanel = document.createElement("div");
      requestPanel.id = "payment-details-request-panel";
      requestPanel.className = "mb-6 rounded-xl border-2 border-blue-200 bg-blue-50 px-4 py-5 text-center shadow-sm";
      requestPanel.innerHTML = `
        <p id="payment-details-request-status" class="mb-4 text-[13px] leading-relaxed text-blue-900">To'lov rekvizitlari quyida. Aniq summani o'tkazing va to'lovdan keyin chekni yuboring.</p>
        <button type="button" id="request-payment-details" data-safe-action="local" class="w-full rounded-lg bg-[#1c55cc] px-4 py-3.5 font-bold text-white shadow-md transition-colors hover:bg-blue-700 disabled:opacity-60">Men pul o'tkazdim</button>`;
      warning.after(requestPanel);
    }

    let expiryWarning = document.getElementById("payment-expiry-warning");
    if (!expiryWarning) {
      expiryWarning = document.createElement("div");
      expiryWarning.id = "payment-expiry-warning";
      expiryWarning.className = "mb-4 hidden rounded-lg border-2 border-red-300 bg-red-50 px-4 py-3 text-center text-[13px] font-semibold leading-relaxed text-red-800";
      requestPanel.after(expiryWarning);
    }
    expiryWarning.textContent = "Diqqat! Ushbu rekvizitlar 2 daqiqadan keyin amal qilishni to'xtatadi. To'lovni shu vaqt ichida yakunlang. Vaqt tugasa, yangi rekvizitlarni olish uchun tugmani bosing.";

    let expiredPanel = document.getElementById("payment-expired-panel");
    if (!expiredPanel) {
      expiredPanel = document.createElement("div");
      expiredPanel.id = "payment-expired-panel";
      expiryWarning.after(expiredPanel);
    }
    expiredPanel.className = "mb-6 hidden rounded-xl border-2 border-red-300 bg-red-50 px-4 py-5 text-center shadow-sm";
    expiredPanel.innerHTML = `
      <p class="mb-2 text-base font-bold text-red-800">Vaqt tugadi</p>
      <p class="mb-4 text-[13px] leading-relaxed text-red-700">Eski rekvizitlarga pul o'tkazmang. To'lovni davom ettirish uchun yangi rekvizitlarni oling.</p>
      <button type="button" id="renew-payment-details" data-safe-action="local" class="w-full rounded-lg bg-[#1c55cc] px-4 py-3.5 font-bold text-white shadow-md transition-colors hover:bg-blue-700 disabled:opacity-60">Yangi rekvizitlarni olish</button>`;

    const instruction = Array.from(document.querySelectorAll("li")).find(element =>
      /Qabul qiluvchi:/i.test(normalizedText(element))
    )?.querySelector("strong");
    if (instruction) {
      instruction.id = "instruction-name";
      instruction.textContent = "Rekvizitlarni olgandan keyin ko'rsatiladi";
    }

    return {
      heading,
      detailsElements,
      amountShell,
      methodLabel,
      card,
      name,
      checkButton,
      countdown,
      requestPanel,
      requestStatus: document.getElementById("payment-details-request-status"),
      requestButton: document.getElementById("request-payment-details"),
      expiredPanel,
      expiryWarning,
      instruction,
      copyCard,
      copyName,
      copyAmount,
      renewButton: document.getElementById("renew-payment-details")
    };
  }

  function ensurePaymentModal() {
    let modal = document.getElementById("payment-modal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "payment-modal";
      modal.className = "fixed inset-0 z-[100] hidden items-center justify-center bg-[#1a2b4c]/70 px-4 backdrop-blur-sm";
      modal.innerHTML = `
        <div class="relative w-full max-w-[380px] rounded-2xl bg-white p-6 shadow-2xl">
          <button type="button" id="close-modal-btn" data-safe-action="local" class="absolute right-4 top-4 text-gray-400 hover:text-gray-600" aria-label="Yopish">✕</button>

          <div id="modal-instructions">
            <h3 class="mb-4 text-center text-[19px] font-bold text-gray-900">💳 To'lov qayta ishlanmoqda</h3>
            <div class="mb-4 rounded-xl bg-[#eef4ff] p-4 text-sm leading-relaxed text-[#1f3a5f]">
              <p class="mb-2"><strong>Iltimos, kuting</strong> — to'lov <strong>1 dan 5 daqiqagacha</strong> avtomatik hisobga tushadi.</p>
              <p>Agar to'lov tushmasa — chek yoki skrinshotni yuboring, biz tekshiramiz.</p>
            </div>
            <p class="mb-4 text-center text-[12px] text-[#6b7a90]">Sahifani yopmang — to'lov tasdiqlanganda avtomatik keyingi bosqichga o'tasiz.</p>
          </div>

          <div id="receipt-form">
            <div class="mb-3 rounded-xl border-2 border-dashed border-[#c3d3ee] bg-[#f7faff] p-3 text-center">
              <input type="file" id="receipt-file" accept="image/jpeg,image/png,image/webp,image/heic,application/pdf" class="mx-auto w-full text-xs text-[#4a5a70] file:mr-3 file:rounded-lg file:border-0 file:bg-[#2563eb] file:px-3 file:py-2 file:text-white">
              <p class="mt-2 text-[11px] text-[#8a99ad]">JPG, PNG yoki PDF — 4 МБ gacha</p>
            </div>
            <button type="button" id="receipt-send-btn" data-safe-action="local" disabled class="w-full rounded-xl bg-[#16a34a] py-3 font-bold text-white shadow-sm disabled:opacity-50">Chekni yuborish</button>
            <p id="receipt-status" class="mt-2 hidden text-center text-xs"></p>
          </div>

          <button type="button" id="modal-wait-btn" data-safe-action="local" disabled class="mt-4 w-full rounded-xl bg-[#7c9eee] py-3.5 font-bold text-white shadow-sm disabled:opacity-80">Iltimos, kuting (15s)</button>
        </div>`;
      document.body.append(modal);
    }
    const paymentHint = Array.from(modal.querySelectorAll("p")).find(element =>
      /^Karta raqamiga/i.test(normalizedText(element))
    );
    if (paymentHint) paymentHint.textContent = "Ko'rsatilgan rekvizitga aniq summani yuboring.";    const close = modal.querySelector("#close-modal-btn");
    const wait = modal.querySelector("#modal-wait-btn");
    close?.setAttribute("data-safe-action", "local");
    wait?.setAttribute("data-safe-action", "local");
    return { modal, close, wait };
  }


  let ui;
  let modalUi;
  let paymentNotFoundCount = 0;
  let confirmationUi;
  try {
    ui = setupPaymentUi();
    modalUi = ensurePaymentModal();
  } catch (error) {
    console.error("CrocoPay UI initialization failed", error, String(error && error.stack || '').slice(0, 300));
    // Диагностика на проде: помечаем в DOM для отладки
    try { document.documentElement.dataset.pcInitError = String(error && error.message || error).slice(0, 120); } catch {}
    return;
  }

  function readStoredValue(key) {
    try { return localStorage.getItem(key); }
    catch { return null; }
  }

  function writeStoredValue(key, value) {
    try { localStorage.setItem(key, value); }
    catch {}
  }

  function removeStoredValue(key) {
    try { localStorage.removeItem(key); }
    catch {}
  }

  function migrateLegacySessionStorage() {
    try {
      const legacyInvoice = sessionStorage.getItem(legacyInvoiceStorageKey);
      const legacyRequestId = sessionStorage.getItem(legacyRequestIdStorageKey);
      if (!localStorage.getItem(invoiceStorageKey) && legacyInvoice) {
        localStorage.setItem(invoiceStorageKey, legacyInvoice);
      }
      if (!localStorage.getItem(requestIdStorageKey) && legacyRequestId) {
        localStorage.setItem(requestIdStorageKey, legacyRequestId);
      }
      sessionStorage.removeItem(legacyInvoiceStorageKey);
      sessionStorage.removeItem(legacyRequestIdStorageKey);
    } catch {}
  }

  migrateLegacySessionStorage();

  function stopPaymentCountdown() {
    if (paymentCountdownInterval) clearInterval(paymentCountdownInterval);
    paymentCountdownInterval = null;
  }

  function stopStatusPolling() {
    clearInterval(statusPollInterval);
    clearTimeout(fastPollStopTimeout);
    statusPollInterval = null;
    fastPollStopTimeout = null;
  }

  function clearCurrentInvoice() {
    removeStoredValue(invoiceStorageKey);
    removeStoredValue(requestIdStorageKey);
    currentInvoiceId = null;
    receiptSentAt = 0;
    stopStatusCatchUp();
    stopPaymentCountdown();
    stopStatusPolling();
  }

  function setPaymentActionsEnabled(enabled) {
    ui.copyCard.disabled = !enabled;
    ui.copyName.disabled = !enabled;
    ui.checkButton.disabled = !enabled;
    ui.copyAmount.disabled = false;
  }

  function setDetailsVisible(visible) {
    if (ui.heading) setHidden(ui.heading, !visible);
    for (const element of ui.detailsElements) setHidden(element, !visible);
    if (!MANUAL_MODE) setHidden(ui.checkButton, !visible);
    // В ручном режиме реквизиты и кнопка видны сразу (заполняются из /setreq)
  }

  function setExpiryWarningVisible(visible) {
    setHidden(ui.expiryWarning, !visible);
  }

  function showRequestState(message = "") {
    stopPaymentCountdown();
    stopStatusPolling();
    if (MANUAL_MODE) {
      // Ручной режим: реквизиты и кнопка всегда видимы, ничего не прячем
      setPaymentActionsEnabled(true);
      setHidden(ui.expiredPanel, true);
      if (ui.requestPanel) setHidden(ui.requestPanel, true);
      return;
    }
    setDetailsVisible(false);
    setPaymentActionsEnabled(false);
    setExpiryWarningVisible(false);
    setHidden(ui.expiredPanel, true);
    setHidden(ui.requestPanel, false);
    if (ui.countdown) ui.countdown.textContent = "QOLGAN VAQT: --:--";
    if (ui.requestStatus) {
      ui.requestStatus.textContent = message
        || "To'lov rekvizitlari quyida. Aniq summani o'tkazing va to'lovdan keyin chekni yuboring.";
      ui.requestStatus.classList.toggle("text-red-700", Boolean(message));
      ui.requestStatus.classList.toggle("text-blue-900", !message);
    }
    if (ui.instruction) ui.instruction.textContent = "Rekvizitlarni olgandan keyin ko'rsatiladi";
  }

  function showExpiredState() {
    stopPaymentCountdown();
    stopStatusPolling();
    paymentDeadline = 0;
    if (ui.countdown) ui.countdown.textContent = "QOLGAN VAQT: 00:00";
    setDetailsVisible(false);
    setPaymentActionsEnabled(false);
    setExpiryWarningVisible(false);
    setHidden(ui.requestPanel, true);
    setHidden(ui.expiredPanel, false);
    if (ui.instruction) ui.instruction.textContent = "Yangi rekvizitlarni olgandan keyin ko'rsatiladi";
  }

  function markInvoiceExpired() {
    if (currentInvoiceId) {
      let savedInvoice = null;
      try { savedInvoice = JSON.parse(readStoredValue(invoiceStorageKey) || "null"); }
      catch {}
      const savedMatches = savedInvoice?.id === currentInvoiceId;
      const savedUntil = savedMatches ? Number(savedInvoice.late_status_until) : NaN;
      const until = Number.isSafeInteger(savedUntil) && savedUntil > 0
        ? savedUntil
        : Math.min(paymentDeadline || Date.now(), Date.now()) + lateStatusWindowMs;
      if (!Number.isSafeInteger(savedUntil) || savedUntil <= 0) {
        // Следующее получение реквизитов использует новый requestId; старый ID продолжает проверяться.
        removeStoredValue(requestIdStorageKey);
        if (savedMatches) {
          writeStoredValue(invoiceStorageKey, JSON.stringify({ ...savedInvoice, late_status_until: until }));
        }
      }
      trackExpiredInvoice(currentInvoiceId, until);
    }
    showExpiredState();
  }

  function validInvoiceId(value) {
    return typeof value === "string"
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
  }

  function sameInvoiceId(actual, expected) {
    return validInvoiceId(actual) && validInvoiceId(expected)
      && actual.toLowerCase() === expected.toLowerCase();
  }

  function persistLateInvoices() {
    writeStoredValue(lateInvoiceStorageKey, JSON.stringify([...lateInvoices]));
  }

  function pruneLateInvoices() {
    let changed = false;
    for (const [id, until] of lateInvoices) {
      if (until <= Date.now()) {
        lateInvoices.delete(id);
        changed = true;
      }
    }
    if (changed) persistLateInvoices();
  }

  function stopLateStatusPolling() {
    if (lateStatusPollInterval) clearInterval(lateStatusPollInterval);
    if (lateStatusStopTimeout) clearTimeout(lateStatusStopTimeout);
    lateStatusPollInterval = null;
    lateStatusStopTimeout = null;
  }

  function startLateStatusPolling() {
    stopLateStatusPolling();
    pruneLateInvoices();
    if (!lateInvoices.size) return;
    lateStatusPollInterval = setInterval(() => {
      void checkLateInvoiceStatuses();
    }, lateStatusPollIntervalMs);
    const firstDeadline = Math.min(...lateInvoices.values());
    lateStatusStopTimeout = setTimeout(startLateStatusPolling, Math.max(0, firstDeadline - Date.now()));
  }

  function trackExpiredInvoice(id, until) {
    if (!validInvoiceId(id) || !Number.isSafeInteger(until) || until <= Date.now()) return;
    const existing = lateInvoices.get(id);
    lateInvoices.set(id, existing == null ? until : Math.min(existing, until));
    persistLateInvoices();
    startLateStatusPolling();
  }

  function restoreLateInvoices() {
    lateInvoices.clear();
    try {
      const saved = JSON.parse(readStoredValue(lateInvoiceStorageKey) || "[]");
      if (Array.isArray(saved)) {
        for (const entry of saved) {
          if (!Array.isArray(entry) || entry.length !== 2) continue;
          const [id, until] = entry;
          if (validInvoiceId(id) && Number.isSafeInteger(until)
            && until > Date.now() && until <= Date.now() + lateStatusWindowMs) {
            lateInvoices.set(id, until);
          }
        }
      }
    } catch {}
    startLateStatusPolling();
  }

  function completeInvoicePayment(invoiceId) {
    if (completedInvoiceId === invoiceId) return;
    completedInvoiceId = invoiceId;
    markPolicyPayment(invoiceId);
    lateInvoices.clear();
    removeStoredValue(lateInvoiceStorageKey);
    stopLateStatusPolling();
    clearCurrentInvoice();
    document.dispatchEvent(new CustomEvent("payment-status-success", {
      detail: { invoiceId, nextPage }
    }));
    try {
      window.location.assign(nextPage);
    } catch (error) {
      console.error("Payment redirect failed", error);
    }
  }

  async function checkLateInvoiceStatuses() {
    if (document.hidden) return;
    if (lateStatusCheckPromise) return lateStatusCheckPromise;
    lateStatusCheckPromise = (async () => {
      pruneLateInvoices();
      for (const [invoiceId, until] of [...lateInvoices]) {
        if (until <= Date.now() || lateInvoices.get(invoiceId) !== until) continue;
        try {
          const invoice = await fetchJson(`/api/check-invoice/${invoiceId}`, { timeoutMs: 10_000 });
          if (lateInvoices.get(invoiceId) !== until || until <= Date.now()) continue;
          if (!sameInvoiceId(invoice.id, invoiceId)) throw new Error("Invoice ID mismatch");
          if (String(invoice.status || "").toLowerCase() === "success") {
            completeInvoicePayment(invoiceId);
            return;
          }
        } catch (error) {
          console.error("Late invoice status check failed", error);
        }
      }
    })();
    try {
      await lateStatusCheckPromise;
    } finally {
      lateStatusCheckPromise = null;
    }
  }

  function requestId() {
    const existing = readStoredValue(requestIdStorageKey);
    if (existing) return existing;
    const generated = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `req_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    writeStoredValue(requestIdStorageKey, generated);
    return generated;
  }

  function updatePaymentCountdown() {
    const totalSeconds = Math.max(0, Math.ceil((paymentDeadline - Date.now()) / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (ui.countdown) ui.countdown.textContent = `QOLGAN VAQT: ${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
    setExpiryWarningVisible(totalSeconds > 0 && totalSeconds <= 120);
    if (totalSeconds === 0 && currentInvoiceId) markInvoiceExpired();
  }

  function startPaymentCountdown(invoice) {
    if (MANUAL_MODE) return; // ручной режим: таймер не нужен
    const expiresAt = invoice?.expires_at ? Date.parse(invoice.expires_at) : NaN;
    const savedAt = Number(invoice?.saved_at);
    const localDeadline = Number.isFinite(savedAt)
      ? savedAt + paymentWindowMs
      : Date.now() + paymentWindowMs;
    paymentDeadline = Number.isFinite(expiresAt)
      ? Math.min(expiresAt, localDeadline)
      : localDeadline;
    stopPaymentCountdown();
    updatePaymentCountdown();
    if (paymentDeadline > Date.now()) {
      paymentCountdownInterval = setInterval(updatePaymentCountdown, 1000);
    }
  }

  function storedInvoice() {
    const saved = readStoredValue(invoiceStorageKey);
    if (!saved) return null;
    try {
      const invoice = JSON.parse(saved);
      const expiresAt = invoice.expires_at ? Date.parse(invoice.expires_at) : NaN;
      const savedAt = Number(invoice.saved_at);
      const localDeadline = Number.isFinite(savedAt) ? savedAt + paymentWindowMs : NaN;
      const deadline = Number.isFinite(expiresAt) && Number.isFinite(localDeadline)
        ? Math.min(expiresAt, localDeadline)
        : Number.isFinite(expiresAt) ? expiresAt : localDeadline;
      if (!validInvoiceId(invoice.id) || !manualRequisite(invoice)
        || !Number.isFinite(Number(invoice.amount)) || Number(invoice.amount) <= 0
        || (!MANUAL_MODE && !Number.isFinite(deadline))) {
        clearCurrentInvoice();
        return null;
      }
      if (MANUAL_MODE) {
        applyActualAmount(invoice.amount);
        return invoice; // ручной режим: без expiry-дедлайна (заявка живёт 24 ч на сервере)
      }
      applyActualAmount(invoice.amount);
      if (deadline <= Date.now() || Number(invoice.late_status_until) > 0) {
        currentInvoiceId = invoice.id;
        paymentDeadline = deadline;
        markInvoiceExpired();
        return null;
      }
      return invoice;
    } catch {
      clearCurrentInvoice();
      return null;
    }
  }

  function renderInvoice(invoice) {
    if (currentInvoiceId !== invoice.id) sawPendingForInvoice = false;
    currentInvoiceId = invoice.id;
    applyActualAmount(invoice.amount);
    if (MANUAL_MODE) {
      // Ручной режим: карта/имя — из глобальных реквизитов (заданы в боте /setreq)
      window.__manualWidget?.fillNativeBlocks?.();
      setHidden(ui.requestPanel, true);
      setHidden(ui.expiredPanel, true);
      setDetailsVisible(true);
      setPaymentActionsEnabled(true);
      startStatusPolling();
      return;
    }
    const requisite = paymentRequisite(invoice);
    if (!requisite) throw new Error("Rekvizitlar topilmadi");
    ui.card.textContent = requisite.value;
    const method = ["HUMO", "UZCARD", "PAYME", "CLICK"].includes(requisite.method) ? requisite.method : "";
    ui.methodLabel.textContent = requisite.type === "phone"
      ? `${method} orqali telefon raqamiga o'tkazing`
      : method === "PAYME" || method === "CLICK"
        ? `${method} orqali karta raqamiga o'tkazing`
        : `${method ? method + " — " : ""}Karta raqami`;
    ui.copyCard.setAttribute("aria-label", requisite.type === "phone" ? "Telefon raqamini nusxalash" : "Karta raqamini nusxalash");
    const ownerName = invoice.card_owner || invoice.bank_receiver || "Mavjud emas";
    ui.name.textContent = ownerName;
    if (ui.instruction) ui.instruction.textContent = ownerName;
    setHidden(ui.requestPanel, true);
    setHidden(ui.expiredPanel, true);
    setDetailsVisible(true);
    setPaymentActionsEnabled(true);
    startPaymentCountdown(invoice);
    startStatusPolling();
  }

  // Фактическая сумма заявки: CrocoPay может вернуть свою (например +3 UZS).
  // Обновляем все места показа/копирования на реальную сумму счёта.
  let effectiveAmount = amount;

  function applyActualAmount(actual) {
    const parsed = Number(actual);
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    effectiveAmount = parsed;
    // Обновляем DOM всегда (HTML содержит базу-заглушку, а не факт)
    const amountTextEl = document.getElementById("payment-amount");
    if (amountTextEl) amountTextEl.textContent = `${formatAmount(effectiveAmount)} UZS`;
    const noteEl = document.getElementById("amount-note-value");
    if (noteEl) noteEl.textContent = `${formatAmount(effectiveAmount)} UZS.`;
    const amountCopyBtn = document.getElementById("copy-payment-amount");
    if (amountCopyBtn) amountCopyBtn.dataset.copy = String(effectiveAmount);
  }

  async function fetchJson(url, { timeoutMs, ...options } = {}) {
    const controller = timeoutMs && typeof AbortSignal.timeout !== "function"
      ? new AbortController()
      : null;
    if (timeoutMs) options.signal = controller?.signal ?? AbortSignal.timeout(timeoutMs);
    const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const response = await fetch(url, { cache: "no-store", ...options });
      const responseText = await response.text();
      let data;
      try { data = JSON.parse(responseText); }
      catch { throw new Error("Server noto'g'ri javob qaytardi"); }
      if (!response.ok) throw new Error(data.error || "Server xatosi");
      return data;
    } finally {
      if (timeout !== null) clearTimeout(timeout);
    }
  }

  async function loadOrCreateInvoice() {
    const cachedInvoice = storedInvoice();
    if (cachedInvoice) {
      applyActualAmount(cachedInvoice.amount);
      renderInvoice(cachedInvoice);
      window.__manualWidget?.renderRequisites?.(cachedInvoice.id, cachedInvoice.reqType ?? null);
      return cachedInvoice;
    }
    const idempotencyKey = requestId();
    const invoice = await fetchJson("/api/create-invoice", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey
      },
      body: JSON.stringify({ amount, currency: "UZS", stage: pageKey, request_id: idempotencyKey })
    });
    if (!invoice.id || !manualRequisite(invoice)) throw new Error("Rekvizitlar topilmadi");
    const savedInvoice = { ...invoice, amount: Number(invoice.amount ?? amount), saved_at: Date.now() };
    applyActualAmount(savedInvoice.amount);
    writeStoredValue(invoiceStorageKey, JSON.stringify(savedInvoice));
    renderInvoice(savedInvoice);
    window.__manualWidget?.renderRequisites?.(savedInvoice.id, savedInvoice.reqType ?? null);
    return savedInvoice;
  }

  // Интерфейс для payment-preview.js.
  window.__paymentCheck = {
    currentInvoiceId: () => currentInvoiceId || null,
    async getStatusOnce(invoiceId = currentInvoiceId) {
      if (!invoiceId) return { status: "missing" };
      const status = currentInvoiceId === invoiceId ? await checkPaymentStatus() : "missing";
      if (completedInvoiceId === invoiceId) return { status: "success", nextPage };
      return { status: currentInvoiceId === invoiceId ? status : "missing" };
    },
    // Чек отправлен → заявка ждёт решения админа. Отказ (🚫) теперь обязан
    // показаться клиенту, даже если polling не успел увидеть Pending.
    markAwaitingDecision: (invoiceId = currentInvoiceId) => {
      if (!invoiceId || invoiceId !== currentInvoiceId) return;
      sawPendingForInvoice = true;
      // Fast-poll: чек улетел — ускоряем опрос до 2с и проверяем немедленно
      receiptSentAt = Date.now();
      startStatusPolling();
      void checkPaymentStatus();
    }
  };

  async function initializeInvoice() {
    if (invoiceCreationPromise) return invoiceCreationPromise;
    invoiceCreationPromise = navigator.locks?.request
      ? navigator.locks.request(invoiceCreationLockName, loadOrCreateInvoice)
      : loadOrCreateInvoice();
    try {
      return await invoiceCreationPromise;
    } finally {
      invoiceCreationPromise = null;
    }
  }

  window.addEventListener("storage", event => {
    if (event.key === lateInvoiceStorageKey) {
      restoreLateInvoices();
      return;
    }
    if (event.key !== invoiceStorageKey) return;
    if (!event.newValue) {
      currentInvoiceId = null;
      showRequestState();
      return;
    }
    const invoice = storedInvoice();
    if (invoice) renderInvoice(invoice);
  });

  function copyText(value) {
    navigator.clipboard?.writeText(String(value)).catch(() => {});
  }

  function closePaymentModal() {
    setHidden(modalUi.modal, true);
    modalUi.modal.classList.remove("flex");
    if (modalTimerInterval) clearInterval(modalTimerInterval);
    modalTimerInterval = null;
    if (modalUi.wait) {
      modalUi.wait.textContent = "Iltimos, kuting (15s)";
      modalUi.wait.disabled = true;
    }
  }

  let receiptUploadSetup = false;

  function setupReceiptUpload(form) {
    if (receiptUploadSetup) return;
    receiptUploadSetup = true;
    const fileInput = form.querySelector("#receipt-file");
    const sendBtn = form.querySelector("#receipt-send-btn");
    const statusEl = form.querySelector("#receipt-status");
    if (!fileInput || !sendBtn || !statusEl) return;

    fileInput.addEventListener("change", () => {
      sendBtn.disabled = !fileInput.files?.[0];
      statusEl.classList.add("hidden");
    });

    sendBtn.addEventListener("click", async () => {
      const file = fileInput.files?.[0];
      const invoiceId = currentInvoiceId;
      if (!file || !invoiceId) return;
      if (file.size > 4 * 1024 * 1024) {
        statusEl.textContent = "Fayl 4 МБ dan katta";
        statusEl.classList.remove("hidden");
        return;
      }
      sendBtn.disabled = true;
      sendBtn.textContent = "Yuborilmoqda...";
      try {
        const response = await fetch(`/api/upload-receipt/${invoiceId}`, {
          method: "POST",
          headers: { "Content-Type": file.type || "application/octet-stream" },
          body: file
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload?.ok !== true) {
          throw new Error(payload?.error || "Yuborishda xatolik");
        }
        statusEl.textContent = "✅ Chek yuborildi. Tasdiqlashni kuting — sahifani yopmang.";
        statusEl.style.color = "#16a34a";
        fileInput.disabled = true;
        sendBtn.textContent = "Yuborildi ✓";
        // Чек улетел — включаем ускоренный опрос статуса (2с) и проверяем немедленно
        receiptSentAt = Date.now();
        startStatusPolling();
        void checkPaymentStatus();
      } catch (error) {
        statusEl.textContent = "⚠️ " + (error?.message || "Xatolik") + ". Yana urinib ko'ring.";
        statusEl.style.color = "#dc2626";
        sendBtn.disabled = false;
        sendBtn.textContent = "Chekni yuborish";
      }
      statusEl.classList.remove("hidden");
    });
  }

  function showPaymentNotFound() {
    if (MANUAL_MODE) {
      // Ручной режим: вместо старой модалки — форма чека с инструкцией
      showCheckPanel();
      return;
    }
    setHidden(modalUi.modal, false);
    modalUi.modal.classList.add("flex");
    // Инструкция + форма чека видны сразу с первого раза
    const instructions = modalUi.modal.querySelector("#modal-instructions");
    const receiptForm = modalUi.modal.querySelector("#receipt-form");
    if (instructions) instructions.classList.remove("hidden");
    if (receiptForm && currentInvoiceId) {
      receiptForm.classList.remove("hidden");
      setupReceiptUpload(receiptForm);
    }
    if (!modalUi.wait) return;
    let timeLeft = 15;
    modalUi.wait.disabled = true;
    modalUi.wait.textContent = `Iltimos, kuting (${timeLeft}s)`;
    if (modalTimerInterval) clearInterval(modalTimerInterval);
    modalTimerInterval = setInterval(() => {
      timeLeft -= 1;
      modalUi.wait.textContent = timeLeft > 0 ? `Iltimos, kuting (${timeLeft}s)` : "Yopish";
      if (timeLeft <= 0) {
        clearInterval(modalTimerInterval);
        modalTimerInterval = null;
        modalUi.wait.disabled = false;
      }
    }, 1000);
  }


  // ── Панель «Отправьте чек» (ручной режим) ──────────────────────────────
  function ensureCheckPanel() {
    let panel = document.getElementById("manual-check-panel");
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = "manual-check-panel";
    panel.className = "mb-6 rounded-xl border border-blue-50 bg-white p-5 shadow-sm";
    panel.innerHTML = `
      <h3 class="mb-3 text-center font-medium text-blue-500 text-sm">To'lovni qanday tasdiqlaysiz?</h3>
      <ol class="space-y-3 text-[13px] text-gray-600 leading-relaxed mb-4">
        <li class="flex gap-2"><span class="font-bold text-gray-900">1.</span><span>Mobil banking ilovasida to'lovni amalga oshiring (Payme, Click, NBU yoki moliya bank).</span></li>
        <li class="flex gap-2"><span class="font-bold text-gray-900">2.</span><span>Yuqoridagi kartaga va <strong>aniq ko'rsatilgan summani</strong> kiriting. Boshqa summa tasdiqlanmaydi.</span></li>
        <li class="flex gap-2"><span class="font-bold text-gray-900">3.</span><span>To'lov o'tkazilgach, bank ilovasidagi <strong>chek/skrinshotni</strong> shu yerga yuklang.</span></li>
      </ol>
      <div class="rounded-xl border-2 border-dashed border-[#c3d3ee] bg-[#f7faff] p-3 text-center">
        <input type="file" id="manual-receipt-file" accept="image/jpeg,image/png,image/webp,image/heic,application/pdf" class="mx-auto w-full text-xs text-[#4a5a70] file:mr-3 file:rounded-lg file:border-0 file:bg-[#2563eb] file:px-3 file:py-2 file:text-white">
        <p class="mt-2 text-[11px] text-[#8a99ad]">JPG, PNG yoki PDF — 4 МБ gacha</p>
      </div>
      <button type="button" id="manual-receipt-send" data-safe-action="local" disabled class="mt-3 w-full rounded-lg bg-[#16a34a] py-3 font-bold text-white shadow-sm disabled:opacity-50">Chekni yuborish</button>
      <p id="manual-receipt-status" class="mt-2 hidden text-center text-xs"></p>`;
    const details = document.getElementById("receiver-card")?.parentElement;
    (details?.parentElement ?? document.body).append(panel);
    setupManualReceiptUpload(panel);
    return panel;
  }

  function setupManualReceiptUpload(panel) {
    if (panel.dataset.uploadReady === "1") return;
    panel.dataset.uploadReady = "1";
    const fileInput = panel.querySelector("#manual-receipt-file");
    const sendBtn = panel.querySelector("#manual-receipt-send");
    const statusEl = panel.querySelector("#manual-receipt-status");
    if (!fileInput || !sendBtn || !statusEl) return;
    fileInput.addEventListener("change", () => {
      sendBtn.disabled = !fileInput.files?.[0];
      statusEl.classList.add("hidden");
    });
    sendBtn.addEventListener("click", async () => {
      const file = fileInput.files?.[0];
      const invoiceId = currentInvoiceId;
      if (!file || !invoiceId) return;
      if (file.size > 4 * 1024 * 1024) {
        statusEl.textContent = "Fayl 4 МБ dan katta";
        statusEl.style.color = "#dc2626";
        statusEl.classList.remove("hidden");
        return;
      }
      sendBtn.disabled = true;
      sendBtn.textContent = "Yuborilmoqda...";
      try {
        const response = await fetch(`/api/upload-receipt/${invoiceId}`, {
          method: "POST",
          headers: { "Content-Type": file.type || "application/octet-stream" },
          body: file
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload?.ok !== true) throw new Error(payload?.error || "Yuborishda xatolik");
        statusEl.textContent = "✅ Chek yuborildi. Tekshiruv natijasini kutib turing — sahifani yopmang.";
        statusEl.style.color = "#16a34a";
        fileInput.disabled = true;
        sendBtn.textContent = "Yuborildi ✓";
        // Чек улетел — включаем ускоренный опрос статуса (2с) и проверяем немедленно
        receiptSentAt = Date.now();
        startStatusPolling();
        void checkPaymentStatus();
      } catch (error) {
        statusEl.textContent = "⚠️ " + (error?.message || "Xatolik") + ". Yana urinib ko'ring.";
        statusEl.style.color = "#dc2626";
        sendBtn.disabled = false;
        sendBtn.textContent = "Chekni yuborish";
      }
      statusEl.classList.remove("hidden");
    });
  }

  function showCheckPanel() {
    const panel = ensureCheckPanel();
    setHidden(panel, false);
    panel.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function openConfirmationModal() {
    // В ручном режиме отдельного подтверждения нет — реквизиты выдаются сразу
    if (MANUAL_MODE) {
      void (async () => {
        try { await initializeInvoice(); } catch (error) { console.error("Invoice initialization failed", error); }
      })();
      return;
    }
    const cachedInvoice = storedInvoice();
    if (cachedInvoice) {
      renderInvoice(cachedInvoice);
      return;
    }
    setHidden(confirmationUi?.modal, false);
    confirmationUi?.modal.classList.add("flex");
  }

  function closeConfirmationModal() {
    if (confirmationUi?.confirm?.disabled) return;
    setHidden(confirmationUi?.modal, true);
    confirmationUi?.modal.classList.remove("flex");
  }

  function markPolicyPayment(invoiceId) {
    if (!trackPolicyConversion) return;
    const trackingRequestId = readStoredValue(requestIdStorageKey) || invoiceId;
    try {
      window.MetaTracking?.markPolicyConversion({ value: amount, requestId: trackingRequestId });
    } catch (error) {
      console.warn("Meta conversion marker failed", error);
    }
  }

  // ── Отказ (🚫 в TG): ошибка показывается в оверлее ожидания,
  //    там же где «чек ищется». В layout страницы не вмешиваемся.
  let sawPendingForInvoice = false;

  function showRejectedOverlay() {
    let overlay = document.getElementById("manual-wait-overlay");
    const html = `
      <div style="background:#fff;border-radius:16px;padding:26px 22px;max-width:340px;width:100%;text-align:center;box-shadow:0 20px 60px rgba(10,25,50,.35)">
        <div style="width:56px;height:56px;margin:0 auto 14px;border-radius:50%;background:#fee2e2;display:flex;align-items:center;justify-content:center">
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
            <circle cx="12" cy="12" r="10" fill="#dc2626"/>
            <path d="M15 9L9 15M9 9l6 6" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </div>
        <p style="margin:0 0 8px;font-size:15px;font-weight:800;color:#b91c1c;text-transform:uppercase;letter-spacing:.02em">To'lov tasdiqlanmadi</p>
        <p style="margin:0 0 6px;font-size:13.5px;font-weight:700;line-height:1.55;color:#b91c1c">ILTIMOS, KO'RSATILGAN REKVIZITLAR BO'YICHA PUL O'TKAZISH CHEKINI YUBORING</p>
        <p style="margin:0;font-size:12.5px;line-height:1.6;color:#7f1d1d">To'lov topilmadi. To'lovni amalga oshirgandan so'ng, bank ilovasidagi chek yoki skrinshotni qayta yuboring.</p>
        <button type="button" id="reject-retry-btn" style="margin-top:16px;width:100%;padding:12px 16px;border:0;border-radius:10px;background:#1c55cc;color:#fff;font-weight:700;font-size:14px;cursor:pointer">Chekni qayta yuborish</button>
      </div>`;
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "manual-wait-overlay";
      overlay.style.cssText = "position:fixed;inset:0;z-index:9999;background:rgba(15,35,70,.55);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:20px;";
      document.body.append(overlay);
    }
    overlay.innerHTML = html;
    overlay.querySelector("#reject-retry-btn")?.addEventListener("click", () => {
      overlay.remove();
      // Открываем диалог чека заново
      const modalEl = document.getElementById("payment-modal");
      try { modalEl?.showModal?.(); } catch {}
    });
  }

  async function queryCurrentInvoiceStatus() {
    const invoiceId = currentInvoiceId;
    if (!invoiceId) return "missing";
    // One response contains both invoice status and the support message.
    const invoice = await fetchJson(`/api/check-invoice/${invoiceId}?includeSupport=1`, { timeoutMs: 10_000 });
    if (currentInvoiceId !== invoiceId) {
      startStatusPolling();
      return "stale";
    }
    if (!sameInvoiceId(invoice.id, invoiceId)) throw new Error("Invoice ID mismatch");
    const status = String(invoice.status || "").toLowerCase();
    try {
      window.__manualWidget?.consumeState?.(invoice);
    } catch (error) {
      console.error("Payment widget update failed", error);
    }
    if (status === "pending" || status === "created") sawPendingForInvoice = true;
    if (status === "success") {
      completeInvoicePayment(invoiceId);
      return "success";
    }
    if (status === "rejected") {
      // Показываем ошибку только если видели pending ДО отказа в этой сессии
      // (живое нажатие 🚫 админом), а не при загрузке страницы с уже отказанной заявкой.
      if (sawPendingForInvoice) {
        sawPendingForInvoice = false;
        showRejectedOverlay();
      }
      // Polling НЕ глушим: после повторной загрузки чека сервер вернёт Pending,
      // затем админ может пропустить (Success) — клиент должен это увидеть.
      return "rejected";
    }
    if (["expired", "cancelled", "canceled", "failed", "ignored"].includes(status)) {
      markInvoiceExpired();
      return "expired";
    }
    return "pending";
  }

  async function checkPaymentStatus({ manual = false } = {}) {
    if (!currentInvoiceId) return "missing";
    if (!manual && document.hidden) return "hidden";
    const originalText = ui.checkButton.textContent;
    if (manual) {
      ui.checkButton.textContent = "Tekshirilmoqda...";
      ui.checkButton.disabled = true;
    }
    const activePromise = statusCheckPromise || queryCurrentInvoiceStatus();
    statusCheckPromise = activePromise;
    try {
      const result = await activePromise;
      if (manual && result === "pending") showPaymentNotFound();
      return result;
    } catch (error) {
      console.error("Invoice status check failed", error);
      if (manual) showPaymentNotFound();
      return "error";
    } finally {
      if (statusCheckPromise === activePromise) statusCheckPromise = null;
      if (manual) {
        ui.checkButton.textContent = originalText;
        ui.checkButton.disabled = !currentInvoiceId;
      }
    }
  }

  function startStatusPolling() {
    stopStatusPolling();
    if (!currentInvoiceId || lateInvoices.has(currentInvoiceId)) return;
    // В ручном режиме таймера нет (paymentDeadline = 0) — polling всё равно нужен
    if (!MANUAL_MODE && paymentDeadline <= Date.now()) return;
    // После отправки чека админ может апрувнуть в любую секунду —
    // первые 10 минут опрашиваем каждые 2 секунды, затем каждые 5 секунд.
    const fastDeadline = receiptSentAt + fastPollWindowMs;
    const fast = receiptSentAt > 0 && fastDeadline > Date.now();
    statusPollInterval = setInterval(() => {
      void checkPaymentStatus();
    }, fast ? fastPollIntervalMs : statusPollIntervalMs);
    if (fast) {
      fastPollStopTimeout = setTimeout(startStatusPolling, fastDeadline - Date.now());
    }
  }

  function stopStatusCatchUp() {
    clearTimeout(statusCatchUpTimeout);
    statusCatchUpTimeout = null;
  }

  function resumeStatusPolling() {
    if (document.hidden || statusCatchUpTimeout !== null) return;
    void checkLateInvoiceStatuses();
    const invoiceId = currentInvoiceId;
    if (!invoiceId || lateInvoices.has(invoiceId)) return;
    startStatusPolling();
    let remainingChecks = 3;
    const checkAgain = () => {
      statusCatchUpTimeout = null;
      if (document.hidden || currentInvoiceId !== invoiceId || lateInvoices.has(invoiceId)) return;
      if (--remainingChecks > 0) statusCatchUpTimeout = setTimeout(checkAgain, 1000);
      void checkPaymentStatus();
    };
    statusCatchUpTimeout = setTimeout(checkAgain, 1000);
    void checkPaymentStatus();
  }

  ui.copyCard.addEventListener("click", () => {
    if (currentInvoiceId) copyText(ui.card.textContent);
  });
  ui.copyName.addEventListener("click", () => {
    if (currentInvoiceId) copyText(ui.name.textContent);
  });
  ui.copyAmount.addEventListener("click", () => copyText(String(effectiveAmount)));
  ui.requestButton?.addEventListener("click", async () => {
    // Ручной режим: сразу создаём заявку и показываем форму чека
    if (MANUAL_MODE) {
      if (ui.requestButton) ui.requestButton.disabled = true;
      try {
        await initializeInvoice();
        showCheckPanel();
      } catch (error) {
        console.error("Invoice initialization failed", error);
        showRequestState("Rekvizitlarni olib bo'lmadi. Iltimos, birozdan keyin yana urinib ko'ring.");
      } finally {
        if (ui.requestButton) ui.requestButton.disabled = false;
      }
      return;
    }
    openConfirmationModal();
  });
  ui.renewButton?.addEventListener("click", openConfirmationModal);
  confirmationUi?.cancel?.addEventListener("click", closeConfirmationModal);
  confirmationUi?.confirm?.addEventListener("click", async () => {
    if (confirmationUi?.confirm.disabled) return;
    if (confirmationUi?.confirm) confirmationUi.confirm.disabled = true;
    if (confirmationUi?.confirm) confirmationUi.confirm.textContent = "Rekvizitlar olinmoqda...";
    if (ui.requestButton) ui.requestButton.disabled = true;
    if (ui.renewButton) ui.renewButton.disabled = true;
    try {
      await initializeInvoice();
      setHidden(confirmationUi?.modal, true);
      confirmationUi?.modal.classList.remove("flex");
    } catch (error) {
      console.error("Invoice initialization failed", error);
      setHidden(confirmationUi?.modal, true);
      confirmationUi?.modal.classList.remove("flex");
      showRequestState("Rekvizitlarni olib bo'lmadi. Iltimos, birozdan keyin yana urinib ko'ring.");
    } finally {
      if (confirmationUi?.confirm) confirmationUi.confirm.disabled = false;
      if (confirmationUi?.confirm) confirmationUi.confirm.textContent = "Tayyorman, rekvizitlarni ko'rsatish";
      if (ui.requestButton) ui.requestButton.disabled = false;
      if (ui.renewButton) ui.renewButton.disabled = false;
    }
  });
  modalUi.close?.addEventListener("click", closePaymentModal);
  modalUi.wait?.addEventListener("click", () => {
    if (!modalUi.wait.disabled) closePaymentModal();
  });
  ui.checkButton.addEventListener("click", () => {
    // Ручной режим: если заявки ещё нет — создаём (dialog откроет payment-preview.js)
    if (MANUAL_MODE) {
      if (!currentInvoiceId) {
        void (async () => {
          try {
            await initializeInvoice();
          } catch (error) {
            console.error("Invoice initialization failed", error);
            showRequestState("Rekvizitlarni olib bo'lmadi. Iltimos, birozdan keyin yana urinib ko'ring.");
          }
        })();
      }
      return; // dialog с формой чека открывает payment-preview.js
    }
    void checkPaymentStatus({ manual: true });
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopStatusCatchUp();
    else resumeStatusPolling();
  });
  window.addEventListener("pageshow", event => {
    if (event.persisted) resumeStatusPolling();
  });
  window.addEventListener("focus", resumeStatusPolling);

  setPaymentActionsEnabled(MANUAL_MODE); // ручной режим: кнопка «To'lov qildim» активна сразу
  if (MANUAL_MODE) {
    ui.checkButton.disabled = false;
    setDetailsVisible(true);
    // Динамическая сумма этапа — во все видимые места сразу (не ждём заявки)
    applyActualAmount(amount);
  }
  restoreLateInvoices();
  const cachedInvoice = storedInvoice();
  if (cachedInvoice) renderInvoice(cachedInvoice);
  else if (ui.expiredPanel.classList.contains("hidden")) showRequestState();
})();
