(() => {
  "use strict";

  const storageKey = "crocopay:payment-amounts:v1";
  const cookieName = "crocopay_payment_amounts_v1";
  const variation = 1500;
  const variations = { pay11: 0 };
  const step = 100;
  const totalBase = 30340000;
  const stages = [
    ["policy", 103500],
    ["pay2", 646200],
    ["pay3", 692200],
    ["pay4", 765400],
    ["pay5", 930000],
    ["pay6", 1089800],
    ["pay7", 1218600],
    ["pay8", 1308400],
    ["pay9", 1576000],
    ["pay10", 1425200],
    ["pay11", 9900000]
  ];
  const baseAmounts = Object.freeze(Object.fromEntries(stages));
  const stageOrder = stages.map(([stage]) => stage);

  function readCookie() {
    try {
      const prefix = `${cookieName}=`;
      const part = String(document.cookie || "")
        .split(";")
        .map(value => value.trim())
        .find(value => value.startsWith(prefix));
      return part ? decodeURIComponent(part.slice(prefix.length)) : null;
    } catch {
      return null;
    }
  }

  function isValidAmount(stage, value) {
    const baseAmount = baseAmounts[stage];
    const stageVariation = variations[stage] ?? variation;
    return Number.isSafeInteger(value)
      && Number.isSafeInteger(baseAmount)
      && Math.abs(value - baseAmount) <= stageVariation
      && (value - baseAmount) % step === 0;
  }

  function sanitizeState(value) {
    const amounts = {};
    if (value?.version === 1 && value.amounts && typeof value.amounts === "object") {
      for (const stage of stageOrder) {
        const amount = Number(value.amounts[stage]);
        if (isValidAmount(stage, amount)) amounts[stage] = amount;
      }
    }
    return { version: 1, amounts };
  }

  function readState() {
    let raw = null;
    try { raw = localStorage.getItem(storageKey); }
    catch { /* localStorage may be unavailable in privacy mode. */ }
    if (!raw) raw = readCookie();
    try { return sanitizeState(raw ? JSON.parse(raw) : null); }
    catch { return sanitizeState(null); }
  }

  let state = readState();

  function persistState() {
    const serialized = JSON.stringify(state);
    try { localStorage.setItem(storageKey, serialized); }
    catch { /* Cookie below is the fallback. */ }
    try {
      const secure = window.location.protocol === "https:" ? "; Secure" : "";
      document.cookie = `${cookieName}=${encodeURIComponent(serialized)}; Path=/; Max-Age=2592000; SameSite=Lax${secure}`;
    } catch { /* In-memory values still remain stable for this page. */ }
  }

  function randomIndex(maxExclusive) {
    if (globalThis.crypto?.getRandomValues) {
      const values = new Uint32Array(1);
      globalThis.crypto.getRandomValues(values);
      return values[0] % maxExclusive;
    }
    return Math.floor(Math.random() * maxExclusive);
  }

  function getAmount(stage) {
    if (!Object.hasOwn(baseAmounts, stage)) return null;
    const savedAmount = Number(state.amounts[stage]);
    if (isValidAmount(stage, savedAmount)) return savedAmount;

    const stepCount = ((variations[stage] ?? variation) * 2) / step + 1;
    const amount = baseAmounts[stage] - (variations[stage] ?? variation) + randomIndex(stepCount) * step;
    state.amounts[stage] = amount;
    persistState();
    return amount;
  }

  function getPaidBefore(stage) {
    const stageIndex = stageOrder.indexOf(stage);
    if (stageIndex < 0) return null;
    return stageOrder
      .slice(0, stageIndex)
      .reduce((total, currentStage) => total + getAmount(currentStage), 0);
  }

  function getCompensation(stage) {
    const paidBefore = getPaidBefore(stage);
    return Number.isSafeInteger(paidBefore) ? totalBase + paidBefore : totalBase;
  }

  function getPayableAmount(stage) {
    const amount = getAmount(stage);
    const paidBefore = getPaidBefore(stage);
    return Number.isSafeInteger(amount) && Number.isSafeInteger(paidBefore)
      ? amount + paidBefore
      : amount;
  }

  function getCumulativeTotal(stage) {
    const stageIndex = stageOrder.indexOf(stage);
    if (stageIndex < 0) return null;
    return totalBase + stageOrder
      .slice(0, stageIndex + 1)
      .reduce((total, currentStage) => total + getAmount(currentStage), 0);
  }

  function normalizePathname(pathname = window.location.pathname) {
    let normalized = String(pathname || "/").replace(/\/+$/, "") || "/";
    normalized = normalized.replace(/\.html$/i, "");
    return normalized || "/";
  }

  const instructionStages = Object.freeze({
    "/anketa": "policy",
    "/pers": "pay2",
    "/perz": "pay2",
    "/dargiz": "pay3",
    "/digital-comp": "pay4",
    "/web-sms": "pay4",
    "/pin-loader": "pay5",
    "/pinkid": "pay5",
    "/pin-activ-loader": "pay5",
    "/pin-activ": "pay6",
    "/big-comission": "pay6",
    "/big-comission2-loader": "pay7",
    "/big-commission2-loader": "pay7",
    "/big-comission-2": "pay7",
    "/support-chat-2": "pay8",
    "/registry": "pay9",
    "/secured3": "pay10",
    "/secure3d": "pay10",
    "/slprotect": "pay11",
    "/thank-you": "pay11"
  });

  function getStageForPath(pathname) {
    const normalized = normalizePathname(pathname);
    if (normalized === "/policy") return "policy";
    const paymentMatch = normalized.match(/^\/(pay(?:2|3|4|5|6|7|8|9|10|11))$/);
    return paymentMatch?.[1] || instructionStages[normalized] || null;
  }

  function formatAmount(value, separator = " ") {
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, separator);
  }

  function replacementSpecs() {
    const replacements = new Map();
    const currentStage = getStageForPath();
    const paidBefore = currentStage ? getPaidBefore(currentStage) : 0;
    let baseTotal = 0;
    for (const [stage, baseAmount] of stages) {
      baseTotal += baseAmount;
      replacements.set(baseAmount, getAmount(stage));
      replacements.set(baseTotal + totalBase, getCumulativeTotal(stage));
    }
    if (currentStage) replacements.set(totalBase, totalBase + paidBefore);
    return [...replacements.entries()].sort((left, right) => String(right[0]).length - String(left[0]).length);
  }

  function amountPattern(value) {
    const groups = formatAmount(value).split(" ");
    return groups.join("[\\s\\u00a0,.]*");
  }

  function replaceText(text) {
    let result = String(text);
    const pendingReplacements = [];
    for (const [baseAmount, assignedAmount] of replacementSpecs()) {
      const pattern = new RegExp(`(^|[^\\d])(${amountPattern(baseAmount)})(?!\\d)`, "g");
      result = result.replace(pattern, (_match, prefix, originalAmount) => {
        const separator = originalAmount.includes(",")
          ? ","
          : originalAmount.includes("\u00a0") ? "\u00a0" : " ";
        const placeholder = `\uE000${pendingReplacements.length}\uE001`;
        pendingReplacements.push([placeholder, formatAmount(assignedAmount, separator)]);
        return `${prefix}${placeholder}`;
      });
    }
    for (const [placeholder, replacement] of pendingReplacements) {
      result = result.replaceAll(placeholder, replacement);
    }
    return result;
  }

  const ignoredTags = new Set(["SCRIPT", "STYLE", "TEXTAREA", "NOSCRIPT"]);

  function replaceTree(node) {
    if (!node) return;
    if (node.nodeType === 3) {
      const replacement = replaceText(node.nodeValue || "");
      if (replacement !== node.nodeValue) node.nodeValue = replacement;
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
    if (node.nodeType === 1 && ignoredTags.has(node.tagName)) return;
    if (node.nodeType === 1) {
      // Суммы лежат не только в тексте, но и в value="" у input
      if (node.tagName === "INPUT" && node.hasAttribute("value")) {
        const currentValue = node.getAttribute("value") || "";
        const replacedValue = replaceText(currentValue);
        if (replacedValue !== currentValue) {
          node.setAttribute("value", replacedValue);
          node.value = replacedValue;
        }
      }
      const copyValue = node.dataset?.copy;
      if (copyValue) {
        const replacedCopy = replaceText(copyValue);
        if (replacedCopy !== copyValue) node.dataset.copy = replacedCopy;
      }
    }
    for (const child of [...(node.childNodes || [])]) replaceTree(child);
  }

  window.PaymentAmounts = Object.freeze({
    baseAmounts,
    variation,
    step,
    getAmount,
    getPaidBefore,
    getPayableAmount,
    getCompensation,
    getCumulativeTotal,
    getStageForPath,
    formatAmount,
    replaceText
  });

  if (normalizePathname().startsWith("/tj")) return;

  const initializeDisplay = () => {
    replaceTree(document.body);
    if (typeof MutationObserver !== "function" || !document.documentElement) return;
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if (record.type === "characterData") replaceTree(record.target);
        for (const addedNode of record.addedNodes || []) replaceTree(addedNode);
      }
    });
    observer.observe(document.documentElement, { childList: true, characterData: true, subtree: true });
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initializeDisplay, { once: true });
  } else {
    initializeDisplay();
  }
})();
