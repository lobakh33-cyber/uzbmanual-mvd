/*
 * Local-only behavior for the editable evidence copy.
 * No value entered on a page is stored or transmitted.
 */

(() => {
  "use strict";

  const params = new URLSearchParams(window.location.search);
  const requestedScale = Number(params.get("safe-speed"));
  const timeScale = Number.isFinite(requestedScale) && requestedScale > 0
    ? Math.max(0.01, requestedScale)
    : 1;
  const after = (milliseconds, callback) =>
    window.setTimeout(callback, Math.max(1, milliseconds * timeScale));
  const jitter = (milliseconds, rate = 0.15) => {
    const low = milliseconds * (1 - rate);
    const high = milliseconds * (1 + rate);
    return low + Math.random() * (high - low);
  };
  const typingDelay = (text) => Math.min(Math.max(500 + 30 * text.length, 1200), 10000);
  const isTajik = document.documentElement.dataset.geo === "tj"
    || document.documentElement.lang === "tg"
    || /(?:^|\/)tj(?:\/|$)/.test(window.location.pathname);
  const livePaymentEnabled = Boolean(
    document.querySelector('script[src*="payment-check.js"][data-page-key]')
  );

  const denyNetwork = () => Promise.reject(new TypeError("Network access is disabled"));
  if (!livePaymentEnabled) {
    try {
      Object.defineProperty(window, "fetch", { configurable: false, value: denyNetwork });
    } catch {}
    try {
      window.XMLHttpRequest = class DisabledXMLHttpRequest {
        open() {
          throw new TypeError("Network access is disabled");
        }
      };
    } catch {}
    try {
      navigator.sendBeacon = () => false;
    } catch {}
  }

  document.addEventListener("submit", (event) => event.preventDefault(), true);
  document.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button || button.dataset.safeAction === "local") return;
    event.preventDefault();
  });

  function initializeLocalInputs() {
    document.querySelectorAll("input, textarea, select").forEach((field) => {
      field.autocomplete = "off";
      field.dataset.localOnly = "true";
    });

    document.querySelectorAll('input[type="tel"]').forEach((input) => {
      const hint = `${input.placeholder || ""} ${input.getAttribute("aria-label") || ""}`;
      if (!/(?:\d{4}\D*){4}|PAN|karta|корт/i.test(hint)) return;

      input.addEventListener("input", () => {
        const digits = input.value.replace(/\D/g, "").slice(0, 16);
        input.value = digits.replace(/(.{4})/g, "$1 ").trim();
      });
    });
  }

  function initializeCountdowns() {
    if (livePaymentEnabled) return;
    const pattern = /^(QOLGAN VAQT:|ВАҚТИ БОҚИМОНДА:)\s*(\d{1,2}):(\d{2})$/i;
    document.querySelectorAll("p, span").forEach((element) => {
      const match = element.textContent.trim().match(pattern);
      if (!match) return;

      const label = match[1];
      let remaining = Number(match[2]) * 60 + Number(match[3]);
      const render = () => {
        const minutes = Math.floor(remaining / 60).toString().padStart(2, "0");
        const seconds = (remaining % 60).toString().padStart(2, "0");
        element.textContent = `${label} ${minutes}:${seconds}`;
      };

      render();
      window.setInterval(() => {
        if (remaining > 0) remaining -= 1;
        render();
      }, Math.max(10, 1000 * timeScale));
    });
  }

  function initializeNotification() {
    const notification = document.querySelector("[data-safe-notification]");
    if (!notification) return;

    // Tailwind's translate utilities use the individual `translate` property.
    // Combining them with inline `transform` doubled both axes and left the
    // popup clipped above the viewport. Use one transform system only.
    notification.classList.remove("-translate-x-1/2", "-translate-y-full");
    notification.style.left = "50%";
    notification.style.top = "1rem";
    notification.style.width = "min(22rem, calc(100vw - 2rem))";
    notification.style.zIndex = "200";
    notification.style.pointerEvents = "none";
    notification.firstElementChild?.style.setProperty("width", "100%");
    notification.firstElementChild?.style.setProperty("max-width", "100%");

    let displayToken = 0;

    const show = () => {
      const token = ++displayToken;
      notification.style.visibility = "visible";
      window.requestAnimationFrame(() => {
        notification.style.opacity = "1";
        notification.style.transform = "translate(-50%, 0)";
      });
      after(7000, () => {
        if (token !== displayToken) return;
        notification.style.opacity = "0";
        notification.style.transform = "translate(-50%, -140%)";
        after(550, () => {
          if (token === displayToken) notification.style.visibility = "hidden";
        });
      });
    };

    notification.style.opacity = "0";
    notification.style.transform = "translate(-50%, -140%)";
    notification.style.visibility = "hidden";
    after(5000, show);
    window.setInterval(show, Math.max(100, (25000 + Math.random() * 15000) * timeScale));
  }

  function clockText() {
    const now = new Date();
    return `${now.getHours().toString().padStart(2, "0")}:${now
      .getMinutes()
      .toString()
      .padStart(2, "0")}`;
  }

  function typingIndicator(className = "flex w-fit items-center gap-1 p-2") {
    const wrapper = document.createElement("div");
    wrapper.className = className;
    wrapper.dataset.safeTyping = "true";
    ["0ms", "150ms", "300ms"].forEach((delay) => {
      const dot = document.createElement("div");
      dot.className = "h-2.5 w-2.5 animate-bounce rounded-full bg-gray-400";
      dot.style.animationDelay = delay;
      wrapper.append(dot);
    });
    return wrapper;
  }

  function chatBubble(text) {
    const bubble = document.createElement("div");
    bubble.className =
      "slide-in-from-left-4 fade-in relative max-w-[95%] animate-in rounded-2xl "
      + "rounded-tl-sm bg-[#E4F2FA] p-4 shadow-sm duration-300";
    bubble.dataset.safeChatMessage = "true";

    const paragraph = document.createElement("p");
    paragraph.className = "font-medium text-[#333333] text-[15px] leading-snug";
    paragraph.textContent = text;

    const time = document.createElement("div");
    time.className = "mt-1 pr-1 text-right text-[#0E6AAE] text-[13px]";
    time.textContent = clockText();
    bubble.append(paragraph, time);
    return bubble;
  }

  function initializeAutomaticChat() {
    const container = document.querySelector('[data-safe-chat="support-chat-2"]');
    if (!container) return;

    const copy = isTajik
      ? {
          msg1:
            "Салом! Номи ман Маҳмудҷон Юсуфов. Ман мутахассиси пешбари пардохтҳои "
            + "интернетӣ ҳастам. Ба ҳисоби транзитии бонки мо ҳамагӣ 2 интиқоли пулӣ ба "
            + "маблағи 30 340 000 сӯм ворид шуд. Ҳозир мо омодаем ин маблағро ба корти "
            + "шумо интиқол диҳем.",
          msg2:
            "Мутобиқи қоидаҳои бонкӣ, мо бояд тасдиқ кунем, ки шумо ҳақиқатан соҳиби "
            + "корт ҳастед. Барои қабули пул санҷиши шахсиятии шумо зарур аст.",
          msg3:
            "Пас аз ин тугмаи зеринро пахш кунед ва пардохти тасдиқи шахсиятро иҷро кунед "
            + "— маблағи серверӣ дар ин нусха хомӯш карда шудааст. Пас аз пардохт, санҷиши "
            + "шахсият фавран иҷро мешавад ва маблағи 30 340 000 сӯм ба корти шумо ворид "
            + "мегардад.",
          cta: "Аз санҷиши шахсиятӣ гузаред ва пардохтро гиред"
        }
      : {
          msg1:
            "Salom! Mening ismim Mahmud Yusupov. Men internet to'lovlari bo'yicha yetakchi "
            + "mutaxassisman. Bizning bankning tranzit hisob raqamiga jami 2 ta pul "
            + "o'tkazmasi kelib tushdi 30 340 000 so'm. Hozir ushbu mablag'ni kartangizga "
            + "o'tkazishga tayyormiz.",
          msg2:
            "Bank qoidalariga ko'ra, sizni haqiqatan ham kartaning egasi ekanligingizni "
            + "tasdiqlashimiz kerak. Pulni qabul qilish uchun shaxsiyingizni tekshirish zarur.",
          msg3:
            "Bundan so'ng, quyidagi tugmani bosing va shaxsni tasdiqlash to'lovini amalga "
            + "oshiring 1 300 000 so'm. To'lovdan so'ng, shaxsni "
            + "tekshirish darhol amalga oshiriladi va 30 340 000 so'm sizning kartangizga "
            + "tushiriladi.",
          cta: "Shaxsiy tekshiruvdan o'ting va to'lovni oling"
        };

    const pay8Value = window.PaymentAmounts?.getAmount?.("pay8");
    const pay8Amount = Number.isSafeInteger(pay8Value)
      ? window.PaymentAmounts.formatAmount(pay8Value)
      : "1 300 000";
    copy.msg3 = copy.msg3.replace("1 300 000", pay8Amount);

    let typing = typingIndicator();
    container.replaceChildren(typing);
    const replaceTypingWith = (text, keepTyping) => {
      typing.remove();
      container.append(chatBubble(text));
      if (keepTyping) {
        typing = typingIndicator();
        container.append(typing);
      }
    };

    after(9000, () => replaceTypingWith(copy.msg1, false));
    after(13500, () => {
      typing = typingIndicator();
      container.append(typing);
    });
    after(22500, () => replaceTypingWith(copy.msg2, false));
    after(27000, () => {
      typing = typingIndicator();
      container.append(typing);
    });
    after(39000, () => {
      replaceTypingWith(copy.msg3, false);
      const action = document.createElement("div");
      action.className = "slide-in-from-bottom-4 animate-in bg-white p-4 duration-500";
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.safeAction = "local";
      button.className =
        "w-full bg-[#DE3535] px-4 py-4 text-center font-bold text-[18px] text-white "
        + "shadow-md transition-colors hover:bg-[#c22020] sm:text-[20px]";
      button.textContent = copy.cta;
      button.addEventListener("click", () => window.location.assign("pay8.html"));
      action.append(button);
      container.insertAdjacentElement("afterend", action);
    });
  }

  function suppBubble(text, sender = "lawyer", withLink = false) {
    const row = document.createElement("div");
    row.className = sender === "user" ? "flex justify-end" : "flex justify-start";
    const bubble = document.createElement("div");
    bubble.className =
      `max-w-[80%] rounded-lg px-4 py-2.5 ${sender === "user"
        ? "bg-green-100 text-gray-900"
        : "bg-gray-100 text-gray-900"}`;
    bubble.dataset.safeChatMessage = "true";
    const paragraph = document.createElement("p");
    paragraph.className = "text-sm leading-relaxed";
    paragraph.textContent = text;
    bubble.append(paragraph);

    if (withLink) {
      const link = document.createElement("a");
      link.href = "anketa.html";
      link.className =
        "mt-2 inline-block rounded-lg bg-btn-green px-6 py-2 text-center font-bold "
        + "text-sm text-white shadow-md transition-colors hover:bg-btn-green-hover";
      link.textContent = isTajik ? "📝 Анкетаро пур кунед" : "📝 Anketani to'ldiring";
      bubble.append(link);
    }

    const time = document.createElement("p");
    time.className = `mt-1 text-right text-xs ${sender === "user"
      ? "text-green-600"
      : "text-blue-500"}`;
    time.textContent = clockText();
    bubble.append(time);
    row.append(bubble);
    return row;
  }

  function initializeLawyerChat() {
    const loader = document.querySelector("[data-safe-supp-loader]");
    if (!loader) return;

    const progress = loader.querySelector("[data-safe-progress]");
    if (progress) {
      progress.style.transition = `width ${7000 * timeScale}ms linear`;
      window.requestAnimationFrame(() => {
        progress.style.width = "100%";
      });
    }

    const copy = isTajik
      ? {
          name: "FARZONA KARIMOVA",
          alt: "Farzona Karimova",
          role: "Мутахассиси пешбари ҳуқуқшиносии Кумитаи пардохтҳо",
          avatar: "../images/avatar-2.webp",
          msg1:
            "Ассалому алайкум! Номи ман FARZONA KARIMOVA. Ман ҳуқуқшиноси Маркази "
            + "ҷубронҳои назди Вазорати меҳнат ҳастам. Як савол ба шумо: оё пеш аз ин шумо "
            + "тавассути сайти расмии мо ҷуброн гирифтаед ё бори аввал аз ин ҳуқуқ истифода "
            + "мебаред?",
          msg2: "Ҷавоби шуморо интизорам. Лутфан, ба таври мухтасар нависед.",
          msg3:
            "Дар асоси маълумоти воридкардаатон дар низом ҷустуҷӯ оғоз шуд. Санҷиш аз рӯи "
            + "дархост идома дорад. Раванд чанд дақиқа вақт мегирад. Лутфан, саҳифаро тарк "
            + "накунед.",
          msg4:
            "Санҷиш ба анҷом расид. Ҷуброни шумо тасдиқ шуд! Барои гирифтани пардохт "
            + "лутфан анкетаи зеринро пур кунед. Ин раванд 2-3 дақиқа вақт мегирад.",
          msg5: "Барои пур кардани анкета ба пайванди зерин клик кунед:",
          placeholder: "Ҷавобро ворид кунед",
          waitingPlaceholder: "Аввал саволи мутахассисро интизор шавед…",
          submit: "Фиристодан",
          limit: "Дарозӣ набояд аз 60 ҳарф зиёд бошад",
          loading: "Пардохт тасдиқ карда мешавад…",
          loadingHint: "Лутфан, саҳифаро напӯшед. Ин раванд 2-3 дақиқа вақт мегирад."
        }
      : {
          name: "NOZIMA ISROILOVA",
          alt: "Nozima Isroilova",
          role: "To'lovlar qo'mitasining yetakchi yuridik mutaxassisi",
          avatar: "images/lawyer-avatar.webp",
          msg1:
            "Assalomu alaykum! Mening ismim NOZIMA ISROILOVA. Men Mehnat vazirligi "
            + "huzuridagi Kompensatsiya markazi yuristiman. Sizga bir savol: ilgari rasmiy "
            + "veb-saytimiz orqali kompensatsiya olganmisiz yoki bu huquqdan birinchi bor "
            + "foydalanmoqchimisiz?",
          msg2: "Javobingizni kutmoqdaman. Iltimos, qisqacha yozing.",
          msg3:
            "Kiritgan ma'lumotlaringiz asosida tizimda qidiruv boshlandi. So'rovnoma bo'yicha "
            + "tekshiruv davom etmoqda. Jarayon bir necha daqiqa vaqt oladi. Iltimos, "
            + "sahifani tark etmang.",
          msg4:
            "Tekshiruv yakunlandi. Sizning kompensatsiyangiz tasdiqlandi! To'lovni olish "
            + "uchun quyidagi anketa shaklini to'ldiring. Bu jarayon 2-3 daqiqa vaqt oladi.",
          msg5: "Anketani to'ldirish uchun quyidagi havolaga bosing:",
          placeholder: "Javobni kiriting",
          waitingPlaceholder: "Avval mutaxassis savolini kuting…",
          submit: "Yuborish",
          limit: "Uzunligi 60 belgidan oshmasligi kerak",
          loading: "To'lov tasdiqlanmoqda…",
          loadingHint: "Iltimos, sahifani yopmang. Bu jarayon 2-3 daqiqa vaqt oladi."
        };

    after(7700, () => {
      loader.outerHTML = `
        <section class="mx-auto mt-6 max-w-[700px] px-4" data-safe-lawyer-chat>
          <div class="overflow-hidden rounded-xl border-2 border-green-500 bg-white shadow-sm">
            <div class="flex items-center gap-3 bg-linear-to-r from-blue-500 to-blue-600 px-4 py-3">
              <div class="relative">
                <span class="block h-14 w-14 overflow-hidden rounded-full border-2 border-white">
                  <img alt="${copy.alt}" width="56" height="56" class="h-full w-full object-cover" src="${copy.avatar}">
                </span>
                <span class="absolute bottom-0 left-0 flex h-5 w-5 items-center justify-center rounded-full bg-green-500 text-[10px] text-white">●</span>
                <span class="absolute -bottom-1 left-0 font-bold text-[9px] text-green-300">Online</span>
              </div>
              <div>
                <p class="font-bold text-base text-white">${copy.name}</p>
                <p class="text-blue-100 text-xs italic">${copy.role}</p>
              </div>
            </div>
            <div class="flex h-[400px] flex-col gap-3 overflow-y-auto p-4" data-safe-lawyer-messages></div>
            <div class="border-gray-200 border-t p-3" data-safe-lawyer-composer>
              <div class="flex gap-2" role="form" data-safe-form>
                <input type="text" maxlength="60" placeholder="${copy.placeholder}" aria-label="${copy.placeholder}" autocomplete="off" data-local-only="true" class="flex-1 rounded-lg border border-gray-300 px-4 py-2.5 text-sm outline-none transition-colors focus:border-green-500">
                <button type="button" data-safe-action="local" class="rounded-lg bg-btn-green px-6 py-2.5 font-bold text-sm text-white transition-colors hover:bg-btn-green-hover">${copy.submit}</button>
              </div>
              <p class="mt-1 text-gray-400 text-xs">${copy.limit}</p>
            </div>
          </div>
        </section>`;

      const chat = document.querySelector("[data-safe-lawyer-chat]");
      const messages = chat.querySelector("[data-safe-lawyer-messages]");
      const composer = chat.querySelector("[data-safe-lawyer-composer]");
      const input = composer.querySelector("input");
      const send = composer.querySelector("button");
      let typing = typingIndicator("flex gap-1 rounded-lg bg-gray-100 px-4 py-3");
      let hasReplied = false;
      let reminderTimer = null;
      let reminderTypingTimer = null;
      messages.append(typing);

      const setComposerEnabled = (enabled) => {
        input.disabled = !enabled;
        send.disabled = !enabled;
        input.placeholder = enabled ? copy.placeholder : copy.waitingPlaceholder;
        composer.dataset.safeChatReady = enabled ? "true" : "false";
        composer.style.opacity = enabled ? "1" : "0.65";
        input.style.cursor = enabled ? "text" : "not-allowed";
        send.style.cursor = enabled ? "pointer" : "not-allowed";
      };
      setComposerEnabled(false);

      const scroll = () => {
        messages.scrollTop = messages.scrollHeight;
      };
      const showTyping = () => {
        typing = typingIndicator("flex gap-1 rounded-lg bg-gray-100 px-4 py-3");
        messages.append(typing);
        scroll();
      };
      const showMessage = (text, sender = "lawyer", withLink = false) => {
        typing?.remove();
        messages.append(suppBubble(text, sender, withLink));
        scroll();
      };

      after(jitter(typingDelay(copy.msg1)), () => {
        showMessage(copy.msg1);
        setComposerEnabled(true);
        input.focus({ preventScroll: true });
        reminderTimer = after(jitter(21000), () => {
          if (hasReplied) return;
          showTyping();
          reminderTypingTimer = after(jitter(typingDelay(copy.msg2)), () => {
            if (hasReplied) {
              typing?.remove();
              return;
            }
            showMessage(copy.msg2);
          });
        });
      });

      const submitReply = () => {
        const localText = input.value.trim();
        if (input.disabled || !localText || hasReplied) return;
        hasReplied = true;
        window.clearTimeout(reminderTimer);
        window.clearTimeout(reminderTypingTimer);
        send.dataset.used = "true";
        showMessage(localText, "user");
        input.value = "";
        composer.remove();

        after(jitter(4500), () => {
          showTyping();
          after(jitter(typingDelay(copy.msg3)), () => {
            showMessage(copy.msg3);
            const clock = document.createElement("div");
            clock.className = "flex justify-start";
            clock.innerHTML = '<div class="animate-spin text-3xl">🕐</div>';
            messages.append(clock);
            scroll();

            after(jitter(17000, 0.1), () => {
              clock.remove();
              showTyping();
              after(jitter(typingDelay(copy.msg4)), () => {
                showMessage(copy.msg4);
                const loading = document.createElement("div");
                loading.className = "flex w-full justify-start";
                loading.innerHTML = `
                  <div class="w-full max-w-[80%] rounded-lg bg-gray-100 px-4 py-3">
                    <div class="mb-1.5 flex items-center gap-2 text-gray-700 text-sm">
                      <span class="inline-block h-3 w-3 animate-spin rounded-full border-2 border-blue-500 border-t-transparent"></span>
                      <span class="font-medium">${copy.loading}</span>
                    </div>
                    <div class="h-2 w-full overflow-hidden rounded-full bg-white">
                      <div class="h-full rounded-full bg-linear-to-r from-blue-500 to-green-500" data-safe-progress></div>
                    </div>
                    <p class="mt-1.5 text-gray-500 text-xs">${copy.loadingHint}</p>
                  </div>`;
                messages.append(loading);
                const bar = loading.querySelector("[data-safe-progress]");
                bar.style.transition = `width ${90000 * timeScale}ms linear`;
                window.requestAnimationFrame(() => {
                  bar.style.width = "100%";
                });
                scroll();

                after(jitter(90000), () => {
                  loading.remove();
                  showTyping();
                  after(jitter(typingDelay(copy.msg5)), () => showMessage(copy.msg5, "lawyer", true));
                });
              });
            });
          });
        });
      };

      send.addEventListener("click", submitReply);
      input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.shiftKey) return;
        event.preventDefault();
        submitReply();
      });
    });
  }

  const currentPageName = () => {
    const parts = window.location.pathname.split("/").filter(Boolean);
    const name = parts.at(-1) || "index.html";
    // The local server supports both /pers and /pers.html. Normalize clean
    // routes so every page receives the same handlers and timers.
    return name.includes(".") ? name : `${name}.html`;
  };

  const safeLocalUrl = (target) => {
    const url = new URL(target, window.location.href);
    const speed = params.get("safe-speed");
    if (speed) url.searchParams.set("safe-speed", speed);
    return url.href;
  };

  const navigateLocal = (target, delay = 0) => {
    const go = () => window.location.assign(safeLocalUrl(target));
    if (delay > 0) after(delay, go);
    else go();
  };

  const normalizedText = (element) => element.textContent.replace(/\s+/g, " ").trim();
  const isCommentButton = (button) => /^(YUBORISH|ФИРИСТОДАН)$/i.test(
    normalizedText(button)
  );

  function bindLocalButton(button, handler) {
    if (!button || button.dataset.safeBound === "true") return;
    button.dataset.safeAction = "local";
    button.dataset.safeBound = "true";
    button.disabled = false;
    button.removeAttribute("aria-disabled");
    button.addEventListener("click", handler);
  }

  function showLocalNotice(message) {
    document.querySelector("[data-safe-local-notice]")?.remove();
    const notice = document.createElement("div");
    notice.dataset.safeLocalNotice = "true";
    notice.setAttribute("role", "status");
    notice.className =
      "fixed right-4 bottom-4 z-[200] max-w-[min(90vw,360px)] rounded-xl bg-[#0f2e54] "
      + "px-4 py-3 font-semibold text-sm text-white shadow-xl";
    notice.textContent = message;
    document.body.append(notice);
    after(3500, () => notice.remove());
  }

  function bindCommentButtons() {
    document.querySelectorAll("button").forEach((button) => {
      if (!isCommentButton(button)) return;
      bindLocalButton(button, () => {
        showLocalNotice(
          "Lokal nusxa: matn hech qayerga yuborilmadi. / Локальная копия: данные никуда не отправлены."
        );
      });
    });
  }

  function bindIndexActions() {
    const page = currentPageName();
    if (page !== "index.html" && page !== "tj.html") return;

    document.querySelectorAll("button").forEach((button) => {
      if (isCommentButton(button)) return;
      const text = normalizedText(button).toUpperCase();

      if (text.includes("HUQUQINGIZNI")) {
        bindLocalButton(button, () => {
          const phone = document.querySelector("#phone-input");
          phone?.scrollIntoView({ behavior: "smooth", block: "center" });
          after(450, () => phone?.focus());
        });
        return;
      }

      if (text.includes("KOMPENSATSIYANGIZNI TEKSHIRING")) {
        bindLocalButton(button, () => {
          button.disabled = true;
          button.textContent = "MA'LUMOTLAR TEKSHIRILMOQDA…";
          navigateLocal("base.html", 650);
        });
      }
    });
  }

  const paymentPages = new Set([
    "policy.html",
    "pay2.html",
    "pay3.html",
    "pay4.html",
    "pay5.html",
    "pay6.html",
    "pay7.html",
    "pay8.html",
    "pay9.html",
    "pay10.html",
    "pay11.html"
  ]);

  function initializePaymentSummary() {
    if (livePaymentEnabled || !paymentPages.has(currentPageName())) return;

    const heading = Array.from(document.querySelectorAll("h2")).find((element) =>
      /Qabul qiluvchi/i.test(element.textContent)
    );
    const recipientShell = heading?.nextElementSibling;
    const amountShell = recipientShell?.nextElementSibling;
    if (!recipientShell || !amountShell) return;

    recipientShell.innerHTML = `
      <div data-safe-payment-row class="flex min-h-[64px] overflow-hidden rounded-xl border border-gray-300 bg-white shadow-md">
        <span class="flex flex-1 items-center px-4 py-4 font-bold text-[#1f2937] text-xl">НОМЕР КАРТЫ</span>
        <button type="button" data-safe-copy-placeholder="НОМЕР КАРТЫ" aria-label="Скопировать номер карты" class="flex shrink-0 items-center justify-center text-white transition-colors" style="width:64px;min-width:64px;background-color:#2f7df6;color:#fff">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="11" height="11" rx="2"></rect>
            <path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3"></path>
          </svg>
        </button>
      </div>`;
    amountShell.innerHTML = `
      <div data-safe-payment-row class="flex min-h-[64px] overflow-hidden rounded-xl border border-gray-300 bg-white shadow-md">
        <span class="flex flex-1 items-center px-4 py-4 font-bold text-[#1f2937] text-xl">СУММА</span>
        <button type="button" data-safe-copy-placeholder="СУММА" aria-label="Скопировать сумму" class="flex shrink-0 items-center justify-center text-white transition-colors" style="width:64px;min-width:64px;background-color:#2f7df6;color:#fff">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="11" height="11" rx="2"></rect>
            <path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3"></path>
          </svg>
        </button>
      </div>`;

    const warning = document.createElement("div");
    warning.dataset.safePaymentWarning = "true";
    warning.className =
      "mb-6 flex items-start gap-3 rounded-xl px-4 py-4 text-[15px] text-[#a94700] leading-relaxed";
    warning.style.backgroundColor = "#fff9e8";
    warning.style.borderLeft = "6px solid #f5b400";
    warning.innerHTML = `
      <span class="shrink-0 text-2xl" aria-hidden="true">⚠️</span>
      <p>Diqqat: yuqorida ko'rsatilgan summani AYNAN o'sha holda o'tkazing. Boshqa summa (yaxlitlangan yoki kam) yuborilsa, to'lov avtomatik tasdiqlanmaydi.</p>`;
    amountShell.after(warning);

    document.querySelectorAll("[data-safe-copy-placeholder]").forEach((button) => {
      bindLocalButton(button, () => {
        const value = button.dataset.safeCopyPlaceholder;
        navigator.clipboard?.writeText(value).catch(() => {});
        showLocalNotice(`${value} — mahalliy nusxada ko'chirildi.`);
      });
    });
  }

  const primaryTargets = {
    "policy.html": "pers.html",
    "perz.html": "pay2.html",
    "pay2.html": "dargiz.html",
    "dargiz.html": "pay3.html",
    "pay3.html": "digital-comp.html",
    "web-sms.html": "pay4.html",
    "pay4.html": "pin-loader.html",
    "pinkid.html": "pay5.html",
    "pay5.html": "pin-activ-loader.html",
    "pin-activ.html": "big-comission.html",
    "big-comission.html": "pay6.html",
    "pay6.html": "big-comission2-loader.html",
    "pay7.html": "support-chat-2.html",
    "pay8.html": "registry.html",
    "registry.html": "pay9.html",
    "pay9.html": "secure3d.html",
    "secure3d.html": "pay10.html",
    "pay10.html": "slprotect.html",
    "slprotect.html": "pay11.html"
  };

  function bindPrimaryRoute() {
    if (livePaymentEnabled) return;
    const target = primaryTargets[currentPageName()];
    if (!target) return;

    document.querySelectorAll("button").forEach((button) => {
      if (isCommentButton(button)) return;
      bindLocalButton(button, () => {
        button.disabled = true;
        button.textContent = "DAVOM ETILMOQDA…";
        navigateLocal(target, 650);
      });
    });
  }

  function initializeAnketaButtonState() {
    if (currentPageName() !== "anketa.html") return;
    const input = document.querySelector("#card-input");
    const button = Array.from(document.querySelectorAll("button")).find(
      (candidate) => !isCommentButton(candidate)
    );
    if (!input || !button) return;

    const render = () => {
      const complete = input.value.replace(/\D/g, "").length === 16;
      button.disabled = !complete;
      button.setAttribute("aria-disabled", complete ? "false" : "true");
      button.classList.toggle("cursor-not-allowed", !complete);
      button.classList.toggle("cursor-pointer", complete);
      button.classList.toggle("opacity-70", !complete);
      button.classList.toggle("opacity-100", complete);
      button.classList.toggle("bg-blue-400", !complete);
      button.classList.toggle("bg-blue-600", complete);
      button.style.backgroundColor = complete ? "#2563eb" : "#60a5fa";
      button.style.opacity = complete ? "1" : "0.7";
      button.style.cursor = complete ? "pointer" : "not-allowed";
    };

    input.addEventListener("input", render);
    bindLocalButton(button, () => {
      if (input.value.replace(/\D/g, "").length !== 16) return;
      showAnketaLawyerChat(button.closest("section"));
    });
    render();
  }

  function formatLocalAmount(value) {
    if (window.PaymentAmounts?.formatAmount) {
      return window.PaymentAmounts.formatAmount(value);
    }
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  }

  function anketaPaymentAmount() {
    return Number(window.PaymentAmounts?.getAmount("policy") ?? 30340000);
  }

  function showAnketaLawyerChat(section) {
    if (!section || section.dataset.safeAnketaChatStarted === "true") return;
    section.dataset.safeAnketaChatStarted = "true";
    const paymentAmount = anketaPaymentAmount();
    const formattedAmount = formatLocalAmount(paymentAmount);

    section.outerHTML = `
      <section class="mx-auto mt-6 max-w-[700px] px-4" data-safe-anketa-chat-loader>
        <div class="rounded-xl border-2 border-green-500 bg-white p-8 shadow-sm">
          <h2 class="mb-6 text-center font-bold text-gray-900 text-lg">
            Advokat bilan chat yuklanmoqda, kutib turing
          </h2>
          <div class="mb-6 flex items-center justify-center gap-4 text-5xl">
            <span>🎓</span><span>🎓</span><span>🎓</span>
          </div>
          <div class="mx-auto h-3 max-w-[400px] overflow-hidden rounded-full bg-gray-200">
            <div class="h-full rounded-full bg-gray-400 ease-linear" style="width:0%" data-safe-progress></div>
          </div>
        </div>
      </section>`;

    const loader = document.querySelector("[data-safe-anketa-chat-loader]");
    const progress = loader?.querySelector("[data-safe-progress]");
    if (progress) {
      progress.style.transition = `width ${7000 * timeScale}ms linear`;
      window.requestAnimationFrame(() => {
        progress.style.width = "100%";
      });
    }

    after(7700, () => {
      if (!loader?.isConnected) return;
      loader.outerHTML = `
        <section class="mx-auto mt-6 max-w-[700px] px-4" data-safe-anketa-lawyer-chat>
          <div class="overflow-hidden rounded-xl border-2 border-green-500 bg-white shadow-sm">
            <div class="flex items-center gap-3 bg-linear-to-r from-blue-500 to-blue-600 px-4 py-3">
              <div class="relative">
                <span class="block h-14 w-14 overflow-hidden rounded-full border-2 border-white">
                  <img alt="Nozima Isroilova" width="56" height="56" class="h-full w-full object-cover" src="images/lawyer-avatar.webp">
                </span>
                <span class="absolute bottom-0 left-0 flex h-5 w-5 items-center justify-center rounded-full bg-green-500 text-[10px] text-white">●</span>
                <span class="absolute -bottom-1 left-0 font-bold text-[9px] text-green-300">Online</span>
              </div>
              <div>
                <p class="font-bold text-base text-white">NOZIMA ISROILOVA</p>
                <p class="text-blue-100 text-xs italic">To'lovlar qo'mitasining yetakchi yuridik mutaxassisi</p>
              </div>
            </div>
            <div class="flex min-h-[400px] flex-col gap-3 overflow-y-auto p-4" data-safe-anketa-lawyer-messages></div>
          </div>
        </section>`;

      const chat = document.querySelector("[data-safe-anketa-lawyer-chat]");
      const messages = chat?.querySelector("[data-safe-anketa-lawyer-messages]");
      if (!chat || !messages) return;
      let typing = null;
      const scroll = () => {
        messages.scrollTop = messages.scrollHeight;
      };
      const showTyping = () => {
        typing = typingIndicator("flex gap-1 rounded-lg bg-gray-100 px-4 py-3");
        messages.append(typing);
        scroll();
      };
      const showMessage = (html) => {
        typing?.remove();
        const row = document.createElement("div");
        row.className = "flex justify-start";
        const bubble = document.createElement("div");
        bubble.className = "max-w-[88%] rounded-lg bg-gray-100 px-4 py-2.5 text-gray-900";
        bubble.dataset.safeChatMessage = "true";
        const content = document.createElement("div");
        content.className = "text-sm leading-relaxed";
        content.innerHTML = html;
        const time = document.createElement("p");
        time.className = "mt-1 text-right text-xs text-blue-500";
        time.textContent = clockText();
        bubble.append(content, time);
        row.append(bubble);
        messages.append(row);
        scroll();
      };

      showTyping();
      after(jitter(1800), () => {
        showMessage("So‘rovnomangiz qabul qilindi. Rahmat!");
        showTyping();
        after(jitter(27000, 0.04), () => {
            showMessage(
              "Arizangizni qayta ishlashni boshlash uchun uni Moliya vazirligining milliy "
              + "tizimida rasmiy ro‘yxatdan o‘tkazishimiz kerak. Ro‘yxatdan o‘tish jarayoni "
              + "1–3 daqiqa davom etadi va tasdiqlangach, mablag‘lar avtomatik ravishda "
              + "kartangizga o‘tkaziladi."
            );
            after(1200, () => {
              const processing = document.createElement("div");
              processing.className = "flex justify-start";
              processing.innerHTML = `
                <div class="w-full max-w-[88%] rounded-lg bg-gray-100 px-4 py-3 text-gray-900">
                  <div class="mb-2 flex items-center gap-2 text-sm">
                    <span class="inline-block h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-blue-500 border-t-transparent"></span>
                    <span class="font-medium">Ariza reyestrda ro‘yxatdan o‘tkazilmoqda…</span>
                  </div>
                  <div class="h-2 w-full overflow-hidden rounded-full bg-white">
                    <div class="h-full rounded-full bg-linear-to-r from-blue-500 to-green-500" style="width:0%" data-safe-anketa-processing-progress></div>
                  </div>
                  <p class="mt-2 text-gray-500 text-xs">Iltimos, kuting. Jarayon taxminan 45 soniya davom etadi.</p>
                </div>`;
              messages.append(processing);
              const processingBar = processing.querySelector("[data-safe-anketa-processing-progress]");
              processingBar.style.transition = `width ${45000 * timeScale}ms linear`;
              window.requestAnimationFrame(() => {
                processingBar.style.width = "100%";
              });
              scroll();

              after(45000, () => {
                processing.remove();
                showMessage(
                  "Keyingi qadam Moliya vazirligining reyestriga ariza topshirish uchun "
                  + "majburiy davlat yig‘imini to‘lashdir. Ushbu yig‘im arizada keltirilgan "
                  + "shaxsiy ma’lumotlarni tasdiqlash uchun ishlatiladi.<br><br>"
                  + `Majburiy davlat yig‘imi: <strong>${formattedAmount} UZS</strong>.<br>`
                  + "To‘lov tasdiqlangach, <strong>30 340 000 so‘m</strong> miqdoridagi summa "
                  + "avtomatik ravishda kartangizga o‘tkaziladi."
                );

                const action = document.createElement("div");
                action.className = "mt-1 flex justify-start";
                action.innerHTML = `
                  <a href="policy.html" data-safe-anketa-payment-next
                    class="inline-flex max-w-[88%] items-center justify-center rounded-lg bg-btn-green px-6 py-3 text-center font-bold text-sm text-white shadow-md transition-colors hover:bg-btn-green-hover">
                    Davlat yig‘imini to‘lash — ${formattedAmount} UZS
                  </a>`;
                messages.append(action);
                action.querySelector("[data-safe-anketa-payment-next]")?.addEventListener("click", (event) => {
                  event.preventDefault();
                  navigateLocal("policy.html");
                });
                scroll();
              });
            });
        });
      });
    });
  }

  function reviewsSection() {
    const heading = Array.from(document.querySelectorAll("h2, h3")).find((element) =>
      /Fuqarolarning kompensatsiya/i.test(element.textContent)
    );
    return heading?.closest("section") || null;
  }

  function initializeSearchFlow() {
    if (currentPageName() !== "base.html") return;
    const streamed = document.getElementById("S:0");
    const search = streamed?.querySelector("section");
    if (!search) {
      navigateLocal("supp.html", 1200);
      return;
    }

    const reviews = reviewsSection();
    if (reviews) reviews.before(search);
    else document.querySelector("footer")?.before(search);
    streamed.remove();

    const bars = search.querySelectorAll('[style*="width: 0%"]');
    bars.forEach((bar, index) => {
      bar.style.transition = `width ${2400 * timeScale}ms ease`;
      after(1200 + index * 2400, () => {
        bar.style.width = "100%";
        const status = bar.parentElement?.nextElementSibling;
        if (status) status.textContent = "✓";
      });
    });

    after(9300, () => {
      const card = search.firstElementChild;
      if (!card) return;
      card.innerHTML = `
        <div class="text-center">
          <div class="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-green-100 text-3xl text-green-600">✓</div>
          <h3 class="mb-2 font-bold text-green-800 text-xl">Sizning kompensatsiyangiz topildi</h3>
          <p class="mb-1 text-gray-600">Kompensatsiya miqdori:</p>
          <p class="mb-5 font-extrabold text-2xl text-[#0f2e54]">30 340 000 so'm</p>
          <button type="button" data-safe-action="local" class="w-full rounded-xl bg-btn-green px-5 py-3.5 font-bold text-white shadow-md hover:bg-btn-green-hover" data-safe-search-next>
            To'lovni olish uchun advokat bilan bog'laning
          </button>
        </div>`;
      bindLocalButton(card.querySelector("[data-safe-search-next]"), () => navigateLocal("supp.html"));
    });
  }

  function initializePersFlow() {
    if (currentPageName() !== "pers.html") return;

    const heading = Array.from(document.querySelectorAll("h1")).find((element) =>
      /Sizning anketangiz ro'yxatga olish kitobiga yuklanmoqda/i.test(element.textContent)
    );
    const loading = heading?.parentElement;
    if (!loading) return;
    loading.dataset.safePersPhase = "loading";

    const policyFeeValue = Number(window.PaymentAmounts?.getAmount?.("policy") ?? 103500);
    const policyFee = Number.isSafeInteger(policyFeeValue) && policyFeeValue > 0
      ? (window.PaymentAmounts?.formatAmount?.(policyFeeValue) ?? String(policyFeeValue))
      : "103 500";

    after(2000, () => {
      const shield = loading.querySelector('svg[fill="#3b82f6"]')?.parentElement;
      const lockHolder = shield?.querySelector("div.absolute");
      if (!lockHolder) return;
      lockHolder.innerHTML = `
        <div class="zoom-in absolute top-2 left-6 flex h-14 w-14 animate-in items-center justify-center rounded-full border-4 border-white bg-green-500 shadow-md duration-300" data-safe-pers-check>
          <svg class="h-8 w-8 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="20 6 9 17 4 12"></polyline>
          </svg>
        </div>`;
    });

    after(6500, () => {
      const chat = document.createElement("div");
      chat.dataset.safePersPhase = "chat";
      chat.className = "flex w-full items-center justify-center bg-[#f0f2f5] px-4 py-8 sm:py-12";
      chat.innerHTML = `
        <div class="flex w-full max-w-[600px] flex-col overflow-hidden border border-gray-200 bg-[#f0f2f5] shadow-lg sm:rounded-2xl" style="height:650px;max-height:90vh">
          <div class="flex items-center gap-3 bg-[#44b0ff] px-4 pt-6 pb-4">
            <div class="relative">
              <span class="block h-14 w-14 overflow-hidden rounded-full border-2 border-white">
                <img src="images/lawyer-avatar.webp" alt="Nozima Isroilova" width="56" height="56" class="h-full w-full object-cover">
              </span>
              <span class="absolute bottom-0 left-0 flex h-4 w-4 items-center justify-center rounded-full bg-green-500 text-[8px] text-white outline-2 outline-[#44b0ff]">●</span>
              <span class="absolute -bottom-4 left-1/2 -translate-x-1/2 rounded-full bg-black/50 px-2 py-0.5 font-bold text-[9px] text-white backdrop-blur-sm">Online</span>
            </div>
            <div>
              <p class="font-bold text-lg text-white uppercase italic">NOZIMA ISROILOVA</p>
              <p class="mt-0.5 font-medium text-blue-50 text-xs italic leading-tight">To'lovlar qo'mitasining yetakchi yuridik mutaxassisi</p>
            </div>
          </div>
          <div class="flex flex-1 flex-col gap-3 overflow-y-auto scroll-smooth p-4" data-safe-pers-messages></div>
          <div class="border-gray-200 border-t bg-white p-3">
            <div class="flex gap-2">
              <div class="flex-1 rounded-full border border-gray-300 bg-gray-50 px-4 py-2.5 text-gray-400 text-sm">Xabar...</div>
            </div>
          </div>
        </div>`;
      loading.replaceWith(chat);

      const messages = chat.querySelector("[data-safe-pers-messages]");
      let typing = typingIndicator(
        "flex w-fit gap-1 rounded-2xl rounded-tl-sm border border-gray-100 bg-white px-4 py-4 shadow-sm"
      );
      messages.append(typing);

      const scroll = () => {
        messages.scrollTop = messages.scrollHeight;
      };
      const showTyping = () => {
        typing = typingIndicator(
          "flex w-fit gap-1 rounded-2xl rounded-tl-sm border border-gray-100 bg-white px-4 py-4 shadow-sm"
        );
        messages.append(typing);
        scroll();
      };
      const showMessage = (html) => {
        typing?.remove();
        const row = document.createElement("div");
        row.className = "flex justify-start";
        const bubble = document.createElement("div");
        bubble.className =
          "max-w-[90%] rounded-2xl rounded-tl-sm border border-gray-100 bg-white "
          + "px-4 py-3 text-gray-900 shadow-sm";
        bubble.dataset.safeChatMessage = "true";
        const content = document.createElement("div");
        content.className = "text-[15px] leading-relaxed";
        content.innerHTML = html;
        const time = document.createElement("p");
        time.className = "mt-1 text-right text-[11px] text-gray-400";
        time.textContent = clockText();
        bubble.append(content, time);
        row.append(bubble);
        messages.append(row);
        scroll();
        return bubble;
      };

      after(jitter(3000), () => {
        showMessage(`
          <div class="flex flex-col gap-3">
            <p class="flex items-start gap-2"><span class="mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-green-500 text-[10px] text-white">✓</span><span>Sizning <strong>${policyFee} so'm</strong> miqdoridagi to'lovingiz <strong>my.gov.uz</strong> tizimi tomonidan qabul qilindi.</span></p>
            <p>Arizangiz kompensatsiya oluvchilar yagona davlat reestriga muvaffaqiyatli kiritildi. Hozirda <strong>30 340 000 so'm</strong> miqdoridagi mablag'ni ajratish jarayoni boshlanmoqda. Ushbu operatsiya bir necha soniya vaqt oladi. Iltimos, kutib turing.</p>
          </div>`);

        after(jitter(6000), () => {
          showTyping();
          after(jitter(5000), () => {
            const bubble = showMessage(`
              <div class="flex flex-col gap-4">
                <p><strong>30 340 000 so'm</strong> miqdoridagi mablag' ajratildi va zaxiraga qo'yildi. Mablag'ni kartangizga o'tkazishdan oldin, arizani rasmiy ro'yxatdan o'tkazish tartibiga muvofiq shaxsiy arizani to'ldirish va uni tasdiqlash talab etiladi.</p>
                <p class="flex items-center gap-2 font-medium text-green-600"><span class="flex h-3 w-3 rounded-full bg-green-500"></span> Ariza tasdiqlangach, mablag' darhol ko'rsatilgan hisob raqamiga o'tkaziladi.</p>
                <a href="perz.html" class="font-bold text-[#2563eb] text-base hover:underline" data-safe-pers-next>👉 <span class="underline">Shaxsiy arizani rasmiylashtirish</span></a>
              </div>`);
            bubble.querySelector("[data-safe-pers-next]")?.addEventListener("click", (event) => {
              event.preventDefault();
              navigateLocal("perz.html");
            });
          });
        });
      });
    });
  }

  function initializeDigitalCompFlow() {
    if (currentPageName() !== "digital-comp.html") return;

    const stepTexts = [
      "1. Raqamli imzo yaratilmoqda",
      "2. Arizangiz raqamli imzo bilan tasdiqlanmoqda",
      "3. Himoyalangan to‘lov kanali ishga tushirilmoqda",
      "4. Kompensatsiya uchun internet-bankomat yuklanmoqda"
    ];
    const firstHeading = Array.from(document.querySelectorAll("h2")).find(
      (heading) => heading.textContent.trim() === stepTexts[0]
    );
    const stepsContainer = firstHeading?.parentElement?.parentElement;
    const firstStep = firstHeading?.parentElement;
    if (!stepsContainer || !firstStep) return;

    const transitionDuration = Math.max(1, 4450 * timeScale);

    const animateStep = (step, index) => {
      const progress = step.querySelector(".bg-\\[\\#2563eb\\]");
      step.dataset.safeDigitalStage = String(index + 1);
      if (!progress) return;

      progress.dataset.safeDigitalProgress = String(index + 1);
      progress.style.width = "0%";
      progress.style.transitionDuration = `${transitionDuration}ms`;
      after(50, () => {
        progress.style.width = "100%";
      });
    };

    const createStep = (text) => {
      const step = document.createElement("div");
      step.className = "fade-in zoom-in-95 w-full animate-in duration-300";
      step.innerHTML = `
        <h2 class="mb-4 font-bold text-[#222] text-xl sm:text-2xl"></h2>
        <div class="h-5 w-full border border-gray-300 bg-white shadow-xs">
          <div class="h-full bg-[#2563eb] transition-all ease-linear" style="width:0%"></div>
        </div>`;
      step.querySelector("h2").textContent = text;
      return step;
    };

    stepsContainer.replaceChildren(firstStep);
    animateStep(firstStep, 0);

    stepTexts.slice(1).forEach((text, offset) => {
      after(4500 * (offset + 1), () => {
        const step = createStep(text);
        stepsContainer.append(step);
        animateStep(step, offset + 1);
      });
    });

    after(4500 * stepTexts.length, () => {
      stepsContainer
        .querySelectorAll("[data-safe-digital-progress]")
        .forEach((progress) => {
          progress.style.transitionDuration = "0ms";
          progress.style.width = "100%";
        });
      after(700, () => navigateLocal("web-sms.html"));
    });
  }

  const automaticTargets = {
    "pin-loader.html": ["pinkid.html", 3000],
    "pin-activ-loader.html": ["pin-activ.html", 3500],
    "big-comission2-loader.html": ["big-comission-2.html", 3500]
  };

  function initializeAutomaticRoutes() {
    const route = automaticTargets[currentPageName()];
    if (!route) return;
    navigateLocal(route[0], route[1]);
  }

  function initializeBigCommissionContinue() {
    if (currentPageName() !== "big-comission-2.html") return;
    bindLocalButton(document.querySelector("[data-safe-big-commission-next]"), () => {
      navigateLocal("pay7.html");
    });
  }

  // Делит компенсацию на два перевода; второй считается от текущей суммы
  function initializeTransferSplit() {
    const parts = document.querySelectorAll("[data-pin-part]");
    if (!parts.length) return;
    const stage = window.PaymentAmounts?.getStageForPath?.();
    if (!stage) return;
    const total = Number(window.PaymentAmounts?.getCompensation?.(stage) ?? 0);
    if (!Number.isSafeInteger(total) || total <= 0) return;
    const first = Math.min(15_000_000, total - 1);
    const formatPart = (value) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0");
    parts.forEach((element) => {
      element.textContent = formatPart(element.dataset.pinPart === "1" ? first : total - first);
    });
  }

  function showCompletionScreen() {
    if (livePaymentEnabled || currentPageName() !== "pay11.html") return;
    const primary = Array.from(document.querySelectorAll("button")).find(
      (button) => !isCommentButton(button)
    );
    bindLocalButton(primary, () => {
      document.querySelector("[data-safe-completion]")?.remove();
      const overlay = document.createElement("div");
      overlay.dataset.safeCompletion = "true";
      overlay.className =
        "fixed inset-0 z-[250] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm";
      overlay.innerHTML = `
        <div class="w-full max-w-md rounded-2xl bg-white p-7 text-center shadow-2xl">
          <div class="mx-auto mb-3 flex h-16 w-16 items-center justify-center rounded-full bg-green-100 text-4xl text-green-600">✓</div>
          <h2 class="mb-2 font-bold text-2xl text-[#0f2e54]">Mahalliy namoyish yakunlandi</h2>
          <p class="mb-5 text-gray-600">Hech qanday to'lov tekshirilmadi va hech qanday ma'lumot yuborilmadi.</p>
          <button type="button" data-safe-action="local" class="w-full rounded-xl bg-blue-600 px-5 py-3 font-bold text-white" data-safe-completion-home>
            Bosh sahifaga qaytish
          </button>
        </div>`;
      document.body.append(overlay);
      bindLocalButton(overlay.querySelector("[data-safe-completion-home]"), () => {
        navigateLocal("index.html");
      });
    });
  }

  // slprotect: суммы в тексте считаются от уже оплаченного
  function initializeSlprotectSummary() {
    if (currentPageName() !== "slprotect.html") return;
    const format = (value) => window.PaymentAmounts?.formatAmount?.(value) ?? String(value);
    const compensation = Number(window.PaymentAmounts?.getCompensation?.("pay11") ?? 0);
    const paid = Number(window.PaymentAmounts?.getPaidBefore?.("pay11") ?? 0);
    const compensationEl = document.querySelector("[data-slp-comp]");
    const paidEl = document.querySelector("[data-slp-paid]");
    if (compensationEl && Number.isSafeInteger(compensation) && compensation > 0) {
      compensationEl.textContent = format(compensation);
    }
    if (paidEl && Number.isSafeInteger(paid) && paid > 0) paidEl.textContent = format(paid);
  }

  // thank-you: сумма компенсации и номер аризы
  function initializeThankYouSummary() {
    if (currentPageName() !== "thank-you.html") return;
    const format = (value) => window.PaymentAmounts?.formatAmount?.(value) ?? String(value);
    const compensation = Number(window.PaymentAmounts?.getCompensation?.("pay11") ?? 0);
    const compensationEl = document.querySelector("[data-ty-comp]");
    if (compensationEl && Number.isSafeInteger(compensation) && compensation > 0) {
      compensationEl.textContent = format(compensation);
    }
    const applicationEl = document.querySelector("[data-ty-app-id]");
    if (!applicationEl) return;
    const storageKey = "crocopay:thankyou:application-id";
    let applicationId = null;
    try { applicationId = localStorage.getItem(storageKey); } catch {}
    if (!applicationId) {
      applicationId = `MG-${String(Math.floor(100000 + Math.random() * 900000))}`;
      try { localStorage.setItem(storageKey, applicationId); } catch {}
    }
    applicationEl.textContent = applicationId;
  }

  initializeLocalInputs();
  initializeCountdowns();
  initializeNotification();
  initializeAutomaticChat();
  initializeLawyerChat();
  bindCommentButtons();
  bindIndexActions();
  initializePaymentSummary();
  bindPrimaryRoute();
  initializeAnketaButtonState();
  initializeSearchFlow();
  initializePersFlow();
  initializeDigitalCompFlow();
  initializeSlprotectSummary();
  initializeThankYouSummary();
  initializeAutomaticRoutes();
  initializeBigCommissionContinue();
  initializeTransferSplit();
  showCompletionScreen();
})();
