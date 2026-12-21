"use strict";

const DriveLogLocale = (() => {
  const dictionaries = new Map([
    ["en", DriveLogEnglish], ["nb", DriveLogNorwegian], ["sv", DriveLogSwedish],
  ]);
  const nordicLocales = new Map([["nb", "nb-NO"], ["sv", "sv-SE"]]);
  function languageCode(value) {
    const code = value?.toLowerCase().split("-")[0];
    return code === "no" ? "nb" : dictionaries.has(code) ? code : "ja";
  }
  const preferredLanguage = new URLSearchParams(window.location.search).get("lang");
  const listeners = new Set();
  const picker = document.querySelector("#viewer-language");
  const localText = Array.from(document.querySelectorAll("[data-localize]"), node => [node, node.textContent]);
  const localLabels = Array.from(document.querySelectorAll("[data-localize-label]"), node => [node, node.getAttribute("aria-label")]);
  const title = document.title;
  let language = languageCode(preferredLanguage);

  const placeholder = /\{(\d+)\}/gu;
  const escapeRegex = value => value.replace(/[.*+?^\x24{}()|[\]\\]/gu, "\\$&");
  const patterns = DriveLogSourcePatterns.map(source => {
    const parts = source.split(placeholder);
    const order = [];
    const expression = parts.map((value, index) => {
      if (index % 2 === 0) return escapeRegex(value);
      order.push(Number(value));
      return "([\\s\\S]+?)";
    }).join("");
    return { pattern: new RegExp(`^${expression}$`, "u"), order, source };
  });

  function lookup(phrase) {
    const dictionary = dictionaries.get(language);
    return dictionary && Object.hasOwn(dictionary, phrase) ? dictionary[phrase] : phrase;
  }

  function text(phrase, ...values) {
    if (!Array.isArray(phrase)) return typeof phrase === "string" ? lookup(phrase) : phrase;
    const key = phrase.map((part, index) => (index ? `{${index - 1}}` : "") + part).join("");
    return lookup(key).replace(placeholder, (_, index) => String(values[Number(index)]));
  }

  // Import libraries expose local error messages to callers outside the viewer too.
  function libraryText(message) {
    if (language === "ja" || typeof message !== "string") return message;
    const translated = lookup(message);
    if (translated !== message) return translated;
    for (const { pattern, order, source } of patterns) {
      const match = pattern.exec(message);
      if (!match) continue;
      return lookup(source).replace(placeholder, (_, index) => match[1 + order.indexOf(Number(index))]);
    }
    return message;
  }

  function updateDocument() {
    document.documentElement.lang = language;
    document.title = text(title);
    for (const [node, value] of localText) node.textContent = text(value);
    for (const [node, value] of localLabels) node.setAttribute("aria-label", text(value));
    picker.value = language;
  }

  picker.addEventListener("change", () => {
    language = languageCode(picker.value);
    const url = new URL(window.location.href);
    url.searchParams.set("lang", language);
    // Some browsers block URL changes for the standalone file:// viewer.
    try { window.history.replaceState(window.history.state, "", url); } catch (_) { /* Still update the viewer. */ }
    updateDocument();
    for (const refresh of listeners) refresh();
  });
  updateDocument();

  return {
    text, libraryText,
    defaultUnitPreset: () => nordicLocales.has(language) ? "metric" : "jp",
    numberLocale: () => language === "en"
      ? navigator.languages.find(item => /^en(?:-|$)/iu.test(item)) ?? "en"
      : nordicLocales.get(language) ?? "ja-JP",
    onChange: refresh => listeners.add(refresh),
  };
})();
