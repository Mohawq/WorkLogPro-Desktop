// core/language.js — the language of the app's own screens: English or
// Arabic (right to left). Loaded in <head> after theme.js, so the page is
// drawn in the right direction from the start.
//
// The English text is the key: tx("Clock In") returns the Arabic from
// APP_ARABIC (core/language-ar.js), or the English itself. The shells' own
// markup is written in English and translated once by translateMarkup().
//
// Not the same thing as an invoice's language (core/i18n.js), which is chosen
// per invoice. What the user typed is never translated, and stored values
// (an expense's category, "Normal Shift") stay English and are only shown
// translated. Kept per device: not a wt_state field, never synced.

const LANGUAGE_KEY = "wt_ui_language";
const APP_LANGUAGES = [
  ["en", "English"],
  ["ar", "العربية"],
];

// Also in memory, so the choice still works while storage is full.
let languageChoice = null;

function getAppLanguage() {
  if (!languageChoice) {
    try {
      languageChoice = localStorage.getItem(LANGUAGE_KEY);
    } catch (e) {}
    if (!APP_LANGUAGES.some(([value]) => value === languageChoice)) languageChoice = "en";
  }
  return languageChoice;
}

function isAppRtl() {
  return getAppLanguage() === "ar";
}

// A value inside an Arabic sentence. Without the isolate marks a project
// name's punctuation, the $ of an amount or the parts of 2026-12-05 would
// change places.
function isolateInArabic(value) {
  const text = String(value);
  if (!isAppRtl() || /[<\u2066-\u2069]/.test(text) || !/[A-Za-z$#]|\d-\d/.test(text)) return text;
  return `${/[\u0600-\u06ff]/.test(text) ? "\u2068" : "\u2066"}${text}\u2069`;
}

// Fills {name} from vars.
function fillText(text, vars) {
  return text.replace(/\{(\w+)\}/g, (whole, name) =>
    name in vars ? isolateInArabic(vars[name]) : whole,
  );
}

/** The text in the app's language. Escape vars yourself when it goes into HTML. */
function tx(text, vars = {}) {
  const translated = isAppRtl() ? APP_ARABIC[text] : null;
  return fillText(typeof translated === "string" ? translated : text, vars);
}

const ARABIC_PLURAL_FORMS = ["one", "two", "few", "many", "other"];

/** txCount(3, "{n} change", "{n} changes"). Arabic has five forms, listed under the plural. */
function txCount(n, one, many, vars = {}) {
  const forms = isAppRtl() ? APP_ARABIC[many] : null;
  if (!Array.isArray(forms)) return tx(n === 1 ? one : many, { n, ...vars });
  const form = ARABIC_PLURAL_FORMS.indexOf(new Intl.PluralRules("ar").select(n));
  return fillText(forms[form === -1 ? 4 : form], { n, ...vars });
}

// For dates on screen: Arabic month and day names with the digits 0-9, as on
// the invoices. Never for a date that gets stored: expenses[].date and
// logs[].date are read back in the device's own order (core/sync.js).
function appLocale() {
  return isAppRtl() ? "ar-u-nu-latn" : [];
}

// Arabic keeps the device's own choice of a 12- or 24-hour clock.
function appClockOptions() {
  if (!isAppRtl()) return {};
  return { hour12: Boolean(new Intl.DateTimeFormat([], { hour: "numeric" }).resolvedOptions().hour12) };
}

function appTime(date, options) {
  return date.toLocaleTimeString(appLocale(), { ...options, ...appClockOptions() });
}

function appDateTime(date, options) {
  return date.toLocaleString(appLocale(), { ...options, ...appClockOptions() });
}

// Every text and attribute translated in the markup, so switching the
// language back finds the English again. An entry the app has since
// overwritten itself is left alone.
const markupTexts = [];
const MARKUP_ATTRIBUTES = ["placeholder", "title", "aria-label", "alt"];

function showMarkupText(entry) {
  const now = entry.attribute ? entry.node.getAttribute(entry.attribute) : entry.node.nodeValue;
  if (now !== entry.shown) return;
  entry.shown = entry.before + tx(entry.english) + entry.after;
  if (entry.shown === now) return;
  if (entry.attribute) entry.node.setAttribute(entry.attribute, entry.shown);
  else entry.node.nodeValue = entry.shown;
}

function translateMarkup(root) {
  if (!root || typeof document.createTreeWalker !== "function") return;
  const add = (node, attribute, value) => {
    const english = value.trim().replace(/\s+/g, " ");
    if (typeof APP_ARABIC[english] !== "string") return;
    const [, before, after] = value.match(/^(\s*)[\s\S]*?(\s*)$/);
    const entry = { node, attribute, english, before, after, shown: value };
    markupTexts.push(entry);
    showMarkupText(entry);
  };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let node = root; node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      add(node, null, node.nodeValue);
    } else {
      MARKUP_ATTRIBUTES.forEach((name) => {
        if (node.hasAttribute(name)) add(node, name, node.getAttribute(name));
      });
    }
  }
}

function applyLanguageDirection() {
  document.documentElement.lang = getAppLanguage();
  document.documentElement.dir = isAppRtl() ? "rtl" : "ltr";
}

function setAppLanguage(choice) {
  languageChoice = choice;
  try {
    localStorage.setItem(LANGUAGE_KEY, choice);
  } catch (e) {}
  applyLanguageDirection();
  // Skips what has been removed from the page since.
  markupTexts.filter((entry) => entry.node.isConnected).forEach(showMarkupText);
  renderLanguageSettings();
  renderThemeSettings();
  renderReminderSettings();
  const signUpMode = document.getElementById("authPasswordFormMode");
  setPasswordFormSignUpMode(Boolean(signUpMode && signUpMode.value === "signup"));
  updateClock();
  renderUI();
  // For what a shell draws itself.
  document.dispatchEvent(new Event("applanguagechange"));
}

function renderLanguageSettings() {
  const box = document.getElementById("languageSettings");
  if (!box) return;
  box.innerHTML = `
    <div role="radiogroup" aria-label="${tx("Language")}" class="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-xl">
      ${APP_LANGUAGES.map(
        ([value, label]) => `
      <label class="cursor-pointer">
        <input type="radio" name="appLanguage" value="${value}" ${value === getAppLanguage() ? "checked" : ""} onchange="setAppLanguage(this.value)" class="sr-only peer" />
        <span lang="${value}" class="min-h-[44px] sm:min-h-0 px-2 py-2 flex items-center justify-center text-sm font-semibold rounded-lg text-slate-600 transition peer-checked:bg-white peer-checked:text-slate-800 peer-checked:shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-primary">${label}</span>
      </label>`,
      ).join("")}
    </div>
    <p class="text-xs text-slate-500 mt-2">${tx("For the app on this device. Each invoice keeps its own language.")}</p>`;
}

applyLanguageDirection();
document.addEventListener("DOMContentLoaded", () => {
  translateMarkup(document.body);
  renderLanguageSettings();
});
