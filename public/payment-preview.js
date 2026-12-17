(() => {
  "use strict";

  const modal = document.getElementById("payment-modal");
  const openButton = document.getElementById("check-payment-btn");
  const closeButton = document.getElementById("close-modal-btn");
  const form = document.getElementById("receipt-form");
  const input = document.getElementById("receipt-file");
  const zone = document.getElementById("receipt-dropzone");
  const label = document.getElementById("file-label");
  const help = document.getElementById("file-help");
  const status = document.getElementById("receipt-status");
  const submit = document.getElementById("receipt-send-btn");
  const preview = document.getElementById("receipt-preview");
  let previewUrl = null;
  let selectedFile = null;
  let selectionVersion = 0;
  let confirmed = false;
  let previousOverflow = "";

  // The educational preview keeps files in memory and makes no network requests.
  openButton.addEventListener("click", () => {
    previousOverflow = document.body.style.overflow;
    modal.showModal();
    modal.scrollTop = 0;
    closeButton.focus({ preventScroll: true });
    document.body.style.overflow = "hidden";
  });
  closeButton.addEventListener("click", () => modal.close());
  modal.addEventListener("close", () => {
    document.body.style.overflow = previousOverflow;
    openButton.focus();
  });
  modal.addEventListener("click", event => {
    if (event.target !== modal) return;
    const bounds = modal.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right
      || event.clientY < bounds.top || event.clientY > bounds.bottom) modal.close();
  });

  function showStatus(message, success = false) {
    status.textContent = message;
    status.classList.toggle("success", success);
    status.hidden = !message;
  }

  async function selectFile(file) {
    const version = ++selectionVersion;
    selectedFile = null;
    confirmed = false;
    submit.disabled = true;
    submit.textContent = "Tasdiqlash";
    zone.classList.remove("selected");
    label.textContent = "PDF yoki skrinshotni tanlash";
    help.textContent = "PDF, JPG, PNG, WebP · 4 MB gacha";
    preview.hidden = true;
    preview.removeAttribute("src");
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    showStatus("");
    if (!file) return;
    const fail = message => {
      input.value = "";
      showStatus(message);
    };
    const extension = file.name.split(".").pop().toLowerCase();
    const formats = {
      pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg",
      png: "image/png", webp: "image/webp"
    };
    const mime = Object.hasOwn(formats, extension) ? formats[extension] : null;
    if (!mime || (file.type && file.type !== mime && file.type !== "application/octet-stream")) {
      fail("PDF yoki JPG, PNG, WebP formatidagi chek skrinshotini tanlang.");
      return;
    }
    if (file.size > 4 * 1024 * 1024) {
      fail("Fayl hajmi 4 MB dan oshmasligi kerak. Kichikroq PDF yoki skrinshotni tanlang.");
      return;
    }
    try {
      const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
      if (version !== selectionVersion) return;
      const matches = bytes => bytes.every((byte, index) => header[index] === byte);
      const validHeader = mime === "application/pdf" ? matches([37, 80, 68, 70, 45])
        : mime === "image/png" ? matches([137, 80, 78, 71, 13, 10, 26, 10])
        : mime === "image/jpeg" ? matches([255, 216, 255])
        : String.fromCharCode(...header.slice(0, 4)) === "RIFF"
          && String.fromCharCode(...header.slice(8, 12)) === "WEBP";
      if (!validHeader) {
        fail("Fayl formati mos emas. Bank ilovasidan PDF-chekni qayta saqlang yoki yangi skrinshot oling.");
        return;
      }
    } catch {
      if (version !== selectionVersion) return;
      fail("Faylni o‘qib bo‘lmadi. Uni qayta tanlang.");
      return;
    }
    selectedFile = file;
    label.textContent = file.name;
    help.textContent = `${Math.max(1, Math.ceil(file.size / 1024))} KB · Boshqa faylni tanlash`;
    zone.classList.add("selected");
    if (mime.startsWith("image/")) {
      previewUrl = URL.createObjectURL(file);
      preview.src = previewUrl;
      preview.hidden = false;
    }
    submit.disabled = false;
    showStatus("Chek tanlandi. Yuborilmoqda…", true);
    // Автоотправка в Telegram сразу после выбора файла
    void submitReceipt();
  }

  input.addEventListener("change", () => { void selectFile(input.files?.[0]); });
  for (const eventName of ["dragenter", "dragover"]) {
    zone.addEventListener(eventName, event => {
      event.preventDefault();
      zone.classList.add("dragging");
    });
  }
  zone.addEventListener("dragleave", event => {
    if (!zone.contains(event.relatedTarget)) zone.classList.remove("dragging");
  });
  zone.addEventListener("drop", event => {
    event.preventDefault();
    zone.classList.remove("dragging");
    input.value = "";
    const files = event.dataTransfer?.files;
    if (files?.length > 1) {
      void selectFile(null);
      showStatus("Bitta PDF yoki chek skrinshotini tanlang.");
      return;
    }
    void selectFile(files?.[0]);
  });

  function watchWaitingOverlay(overlay, spin, invoiceId) {
    const waitingContent = overlay.firstElementChild;
    let checking = false;
    let stopped = false;

    function stopWatching() {
      stopped = true;
      clearInterval(pollInterval);
      document.removeEventListener("visibilitychange", checkStatus);
      document.removeEventListener("payment-status-success", onSuccess);
      window.removeEventListener("pageshow", onPageShow);
      spin.remove();
    }

    function finishWaiting(nextPage) {
      if (stopped) return;
      stopWatching();
      overlay.remove();
      const waitingUrl = window.location.href;
      const redirectTimeout = setTimeout(() => {
        window.removeEventListener("pagehide", cancelRedirect);
        if (window.location.href !== waitingUrl) return;
        try {
          window.location.assign(nextPage);
        } catch (error) {
          console.error("Payment redirect retry failed", error);
        }
      }, 3000);
      function cancelRedirect() {
        clearTimeout(redirectTimeout);
      }
      window.addEventListener("pagehide", cancelRedirect, { once: true });
    }

    function onSuccess(event) {
      if (event.detail.invoiceId === invoiceId) finishWaiting(event.detail.nextPage);
    }

    async function checkStatus() {
      if (stopped) return;
      if (!overlay.isConnected || overlay.firstElementChild !== waitingContent) {
        stopWatching();
        return;
      }
      if (checking || document.hidden) return;
      checking = true;
      try {
        const result = await window.__paymentCheck?.getStatusOnce?.(invoiceId);
        if (stopped || !result) return;
        if (result.status === "success") {
          finishWaiting(result.nextPage);
        } else if (result.status === "rejected") {
          stopWatching();
        } else if (result.status === "expired" || result.status === "missing") {
          stopWatching();
          overlay.remove();
        }
      } catch (error) {
        console.error("Waiting overlay status check failed", error);
      } finally {
        checking = false;
      }
    }

    function onPageShow(event) {
      if (event.persisted) void checkStatus();
    }

    const pollInterval = setInterval(checkStatus, 2000);
    document.addEventListener("visibilitychange", checkStatus);
    document.addEventListener("payment-status-success", onSuccess);
    window.addEventListener("pageshow", onPageShow);
    void checkStatus();
  }

  async function submitReceipt() {
    if (!selectedFile || confirmed) return;
    confirmed = true;
    submit.disabled = true;
    submit.textContent = "Yuborilmoqda...";
    try {
      let invoiceId = window.__paymentCheck?.currentInvoiceId?.();
      if (!invoiceId) {
        // Заявка могла ещё создаваться — ждём до 10 сек
        for (let i = 0; i < 20 && !invoiceId; i++) {
          await new Promise(r => setTimeout(r, 500));
          invoiceId = window.__paymentCheck?.currentInvoiceId?.();
        }
      }
      if (!invoiceId) throw new Error("no-invoice");
      const response = await fetch(`/api/upload-receipt/${encodeURIComponent(invoiceId)}`, {
        method: "POST",
        headers: { "Content-Type": selectedFile.type || "application/octet-stream" },
        body: selectedFile
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload?.ok !== true) throw new Error(payload?.error || "send-failed");
      submit.textContent = "Chek biriktirildi ✓";
      showStatus("Chek yuborildi. Tekshiruv natijasini kutib turing — sahifani yopmang.", true);
      // Оверлей ожидания: спиннер + текст (поверх всего, включая dialog)
      modal.close();
      document.getElementById("manual-wait-overlay")?.remove();
      const overlay = document.createElement("div");
      overlay.id = "manual-wait-overlay";
      overlay.style.cssText = "position:fixed;inset:0;z-index:9999;background:rgba(15,35,70,.55);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:20px;";
      overlay.innerHTML = `
        <div style="background:#fff;border-radius:16px;padding:28px 22px;max-width:340px;width:100%;text-align:center;box-shadow:0 20px 60px rgba(10,25,50,.35)">
          <div style="width:44px;height:44px;margin:0 auto 14px;border:4px solid #dbe7f5;border-top-color:#2563eb;border-radius:50%;animation:mw-spin 1s linear infinite"></div>
          <p style="margin:0 0 6px;font-size:15px;font-weight:700;color:#12306b">Iltimos, bir necha daqiqa kuting</p>
          <p style="margin:0;font-size:13px;line-height:1.6;color:#5b6b81">To'lov tekshiruvdan o'tmoqda. Sahifani yopmang — natija avtomatik ko'rsatiladi.</p>
        </div>`;
      const spin = document.createElement("style");
      spin.textContent = "@keyframes mw-spin{to{transform:rotate(360deg)}}";
      document.head.append(spin);
      document.body.append(overlay);
      // Чек отправлен. Создаём оверлей до первой проверки статуса.
      window.__paymentCheck?.markAwaitingDecision?.(invoiceId);
      watchWaitingOverlay(overlay, spin, invoiceId);
    } catch (error) {
      confirmed = false;
      submit.disabled = false;
      submit.textContent = "Tasdiqlash";
      showStatus("Yuborishda xatolik. Qayta urinib ko'ring.");
    }
  }

  form.addEventListener("submit", event => {
    event.preventDefault();
    void submitReceipt();
  });

  async function writeClipboard(value) {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value);
        return;
      } catch { /* Use a local fallback when clipboard permission is unavailable. */ }
    }
    const field = document.createElement("textarea");
    field.value = value;
    field.className = "screen-reader-only";
    field.setAttribute("readonly", "");
    document.body.append(field);
    field.select();
    try {
      if (!document.execCommand("copy")) throw new Error("Clipboard unavailable");
    } finally { field.remove(); }
  }

  document.querySelectorAll("[data-copy]").forEach(button => {
    let timer;
    button.addEventListener("click", async () => {
      const originalLabel = button.getAttribute("aria-label");
      try {
        await writeClipboard(button.dataset.copy);
        clearTimeout(timer);
        button.classList.add("copied");
        document.getElementById("copy-status").textContent = "Nusxa olindi";
        timer = setTimeout(() => button.classList.remove("copied"), 1600);
      } catch {
        document.getElementById("copy-status").textContent = "Nusxa olib bo‘lmadi. Matnni belgilab nusxa oling.";
      }
      button.setAttribute("aria-label", originalLabel);
      button.focus({ preventScroll: true });
    });
  });
})();
