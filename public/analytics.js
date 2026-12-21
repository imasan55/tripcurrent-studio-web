"use strict";

const settings = document.querySelector("#cookie-settings");
const settingsLink = document.querySelector("#cookie-link");
const allow = document.querySelector("#cookie-allow");
const decline = document.querySelector("#cookie-decline");
const detailsHeading = document.querySelector("#details-heading");
const measurementId = document.currentScript?.dataset.measurementId;
const siteOrigin = document.currentScript?.dataset.siteOrigin;
const measurementAllowed = !siteOrigin || siteOrigin === location.origin;
const choiceKey = "tripcurrent-analytics-consent-v1";

if (settings && settingsLink && allow && decline && /^G-[A-Z0-9]+$/.test(measurementId ?? "")) {
  let consent;
  try {
    consent = localStorage.getItem(choiceKey);
  } catch {
    // The decision still applies for this page if browser storage is restricted.
  }
  const disableKey = `ga-disable-${measurementId}`;
  const landingUrl = new URL(location.pathname, location.origin).href;
  let started = false;
  let openedFromFooter = false;

  function track() {
    if (started || !measurementAllowed) return;
    started = true;
    window[disableKey] = false;
    window.dataLayer = window.dataLayer || [];
    function tag() {
      window.dataLayer.push(arguments);
    }
    tag("consent", "default", {
      analytics_storage: "granted",
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    });
    tag("js", new Date());
    const safeReferrer = (() => {
      try {
        return document.referrer ? new URL(document.referrer).origin : "";
      } catch {
        return "";
      }
    })();
    tag("config", measurementId, {
      send_page_view: false,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
      page_location: landingUrl,
      page_referrer: safeReferrer,
    });
    tag("event", "page_view", { page_location: landingUrl, page_referrer: safeReferrer });
    for (const link of document.querySelectorAll('a[href^="/analyzer/"]')) {
      link.addEventListener("click", () => {
        if (consent === "granted") {
          tag("event", "open_analyzer", { page_location: landingUrl, page_referrer: safeReferrer });
        }
      });
    }
    const script = document.createElement("script");
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(measurementId)}`;
    document.head.append(script);
  }

  function choose(value) {
    consent = value;
    try {
      localStorage.setItem(choiceKey, value);
    } catch {
      // Keeping the decision in memory allows the same controls to work.
    }
    settings.hidden = true;
    const focusTarget = openedFromFooter ? settingsLink : detailsHeading ?? settingsLink;
    focusTarget.focus();
    openedFromFooter = false;
    window[disableKey] = value !== "granted";
    if (value === "granted") track();
    else {
      for (const cookie of document.cookie.split(";")) {
        const name = cookie.split("=")[0].trim();
        if (/^_ga(?:_[A-Z0-9]+)?$/.test(name)) {
          document.cookie = `${name}=; Max-Age=0; Path=/; Secure; SameSite=Lax`;
          document.cookie = `${name}=; Max-Age=0; Path=/; Domain=${location.hostname}; Secure; SameSite=Lax`;
        }
      }
    }
  }

  settingsLink.hidden = false;
  settingsLink.addEventListener("click", event => {
    event.preventDefault();
    openedFromFooter = true;
    settings.hidden = false;
    decline.focus();
  });
  allow.addEventListener("click", () => choose("granted"));
  decline.addEventListener("click", () => choose("denied"));
  if (consent === "granted") track();
  if (location.hash === "#cookie-settings") {
    settings.hidden = false;
    window.addEventListener("load", () => requestAnimationFrame(() => {
      if (!settings.hidden && document.activeElement === document.body) decline.focus();
    }), { once: true });
  } else if (!["granted", "denied"].includes(consent)) {
    settings.hidden = false;
  }
}
