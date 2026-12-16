(() => {
  "use strict";

  const script = document.currentScript
    || document.querySelector('script[src*="meta-pixel.js"][data-pixel-id]');
  const fallbackPixelId = String(script?.dataset.pixelId || "").trim();
  if (!/^\d{5,30}$/.test(fallbackPixelId)) return;

  const attributionStorageKey = "meta:attribution:v1";
  const pendingPolicyConversionKey = "meta:pending-policy-conversion:v1";
  const eventStoragePrefix = "meta:event:v1:";
  const pendingConversionTtlMs = 30 * 60 * 1000;
  const policyBaseAmount = 103500;
  const policyAmountVariation = 3000;
  const paymentAmountStep = 100;
  const allowedAttributionKeys = [
    "fbclid", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"
  ];

  function cleanValue(value, maxLength = 250) {
    if (typeof value !== "string") return null;
    const cleaned = value.trim().slice(0, maxLength);
    return cleaned || null;
  }

  function validPolicyAmount(value) {
    const amount = Number(value);
    return Number.isSafeInteger(amount)
      && Math.abs(amount - policyBaseAmount) <= policyAmountVariation
      && (amount - policyBaseAmount) % paymentAmountStep === 0;
  }

  function readJson(key) {
    try { return JSON.parse(localStorage.getItem(key) || "null"); }
    catch { return null; }
  }

  function writeValue(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }

  function removeValue(key) {
    try { localStorage.removeItem(key); }
    catch {}
  }

  const savedAttribution = readJson(attributionStorageKey);
  const attribution = savedAttribution && typeof savedAttribution === "object"
    ? savedAttribution
    : {};
  const searchParams = new URLSearchParams(window.location.search);
  for (const key of allowedAttributionKeys) {
    const value = cleanValue(searchParams.get(key));
    if (value) attribution[key] = value;
  }
  const subid = cleanValue(script?.dataset.subid, 100);
  if (subid) attribution.subid = subid;
  writeValue(attributionStorageKey, JSON.stringify(attribution));

  function normalizedPathname() {
    let pathname = String(window.location.pathname || "/").replace(/\/+$/, "") || "/";
    if (/\/index\.html$/i.test(pathname)) pathname = pathname.slice(0, -"index.html".length) || "/";
    else if (/\.html$/i.test(pathname)) pathname = pathname.slice(0, -".html".length) || "/";
    return pathname.replace(/\/+$/, "") || "/";
  }

  function validPendingPolicyConversion(value) {
    if (!value || typeof value !== "object") return false;
    if (value.stage !== "policy" || !validPolicyAmount(value.value)) return false;
    if (!cleanValue(value.requestId, 100)) return false;
    const createdAt = Number(value.createdAt);
    return Number.isFinite(createdAt)
      && createdAt <= Date.now()
      && Date.now() - createdAt <= pendingConversionTtlMs;
  }

  window.MetaTracking = window.MetaTracking || { pixelId: fallbackPixelId };
  if (!window.MetaTracking.markPolicyConversion) {
    window.MetaTracking.markPolicyConversion = function markPolicyConversion({ value, requestId } = {}) {
      const normalizedRequestId = cleanValue(requestId, 100);
      if (!validPolicyAmount(value) || !normalizedRequestId) return false;
      return writeValue(pendingPolicyConversionKey, JSON.stringify({
        value: Number(value),
        currency: "UZS",
        stage: "policy",
        requestId: normalizedRequestId,
        createdAt: Date.now()
      }));
    };
  }
  try { window.MetaTracking = Object.freeze(window.MetaTracking); } catch {}

  const pathname = normalizedPathname();
  const pendingPolicyConversion = pathname === "/pers"
    ? readJson(pendingPolicyConversionKey)
    : null;
  const shouldTrackLandingPage = pathname === "/";
  const shouldTrackPolicyConversion = pathname === "/pers"
    && validPendingPolicyConversion(pendingPolicyConversion);
  if (!shouldTrackLandingPage && !shouldTrackPolicyConversion) return;

  function bootPixel(pixelIds) {
    const ids = [...new Set((Array.isArray(pixelIds) ? pixelIds : [pixelIds])
      .map(id => String(id || "").trim())
      .filter(id => /^\d{5,30}$/.test(id)))];
    if (ids.length === 0) return;

  !function(f, b, e, v, n, t, s) {
    if (f.fbq) return;
    n = f.fbq = function() {
      n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments);
    };
    if (!f._fbq) f._fbq = n;
    n.push = n;
    n.loaded = true;
    n.version = "2.0";
    n.queue = [];
    t = b.createElement(e);
    t.async = true;
    t.src = v;
    s = b.getElementsByTagName(e)[0];
    s.parentNode.insertBefore(t, s);
  }(window, document, "script", "https://connect.facebook.net/en_US/fbevents.js");

  window.fbq("init", ids[0]);
  for (const extraId of ids.slice(1)) window.fbq("init", extraId);

  function track(eventName, details = {}, eventId = null) {
    const payload = { ...attribution, ...details };
    if (eventId) {
      window.fbq("track", eventName, payload, { eventID: String(eventId).slice(0, 100) });
    } else {
      window.fbq("track", eventName, payload);
    }
    return true;
  }

  function trackOnce(key, eventName, details, eventId) {
    const storageKey = `${eventStoragePrefix}${key}`;
    try {
      if (localStorage.getItem(storageKey) === "1") return false;
    } catch {}
    track(eventName, details, eventId);
    writeValue(storageKey, "1");
    return true;
  }

  if (shouldTrackLandingPage) {
    track("PageView");
    return;
  }

  const requestId = cleanValue(pendingPolicyConversion.requestId, 100);
  const conversionDetails = {
    value: Number(pendingPolicyConversion.value),
    currency: "UZS",
    content_name: "policy"
  };
  trackOnce(`lead:${requestId}`, "Lead", conversionDetails, `${requestId}:lead`);
  trackOnce(`purchase:${requestId}`, "Purchase", conversionDetails, `${requestId}:purchase`);
  removeValue(pendingPolicyConversionKey);
  }

  // Актуальные ID пикселей — с сервера (env META_PIXEL_ID + META_PIXEL_EXTRA); при ошибке — data-атрибут
  fetch("/meta-pixel-id", { cache: "no-store" })
    .then(r => (r.ok ? r.text() : Promise.reject(new Error("bad status"))))
    .then(text => {
      const ids = [];
      const primaryMatch = text.match(/window\.__META_PIXEL_ID__\s*=\s*"(\d{5,30})"/);
      if (primaryMatch) ids.push(primaryMatch[1]);
      const allMatch = text.match(/window\.__META_PIXEL_IDS__\s*=\s*(\[[^\]]*\])/);
      if (allMatch) {
        try {
          for (const id of JSON.parse(allMatch[1])) {
            if (/^\d{5,30}$/.test(String(id)) && !ids.includes(id)) ids.push(id);
          }
        } catch {}
      }
      if (ids.length === 0) ids.push(fallbackPixelId);
      if (!ids.includes(fallbackPixelId)) ids.push(fallbackPixelId);
      try { window.MetaTracking = Object.freeze({ ...window.MetaTracking, pixelId: ids[0], pixelIds: [...ids] }); } catch {}
      bootPixel(ids);
    })
    .catch(() => bootPixel([fallbackPixelId]));
})();
