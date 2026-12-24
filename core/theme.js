// core/theme.js — light, dark, or whatever the device uses. Loaded in <head>,
// before the page is drawn, so a dark app doesn't flash white on opening.
// Only sets the "dark" class on <html>; the colors are in
// styles/tailwind.input.css. Kept per device: not a wt_state field, never
// synced.

const THEME_KEY = "wt_ui_theme";
const THEMES = [
  ["auto", "Automatic"],
  ["light", "Light"],
  ["dark", "Dark"],
];
const deviceDark =
  typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;

// Also in memory, so the choice still works while storage is full.
let themeChoice = null;

function getThemeChoice() {
  if (!themeChoice) {
    try {
      themeChoice = localStorage.getItem(THEME_KEY);
    } catch (e) {}
    if (!THEMES.some(([value]) => value === themeChoice)) themeChoice = "auto";
  }
  return themeChoice;
}

function isDarkTheme() {
  const choice = getThemeChoice();
  return choice === "dark" || (choice === "auto" && Boolean(deviceDark && deviceDark.matches));
}

function applyTheme() {
  document.documentElement.classList.toggle("dark", isDarkTheme());
}

function setTheme(choice) {
  themeChoice = choice;
  try {
    localStorage.setItem(THEME_KEY, choice);
  } catch (e) {}
  applyTheme();
}

function renderThemeSettings() {
  const box = document.getElementById("themeSettings");
  if (!box) return;
  box.innerHTML = `
    <div role="radiogroup" aria-label="${tx("Appearance")}" class="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-xl">
      ${THEMES.map(
        ([value, label]) => `
      <label class="cursor-pointer">
        <input type="radio" name="theme" value="${value}" ${value === getThemeChoice() ? "checked" : ""} onchange="setTheme(this.value)" class="sr-only peer" />
        <span class="min-h-[44px] sm:min-h-0 px-2 py-2 flex items-center justify-center text-sm font-semibold rounded-lg text-slate-600 transition peer-checked:bg-white peer-checked:text-slate-800 peer-checked:shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-primary">${tx(label)}</span>
      </label>`,
      ).join("")}
    </div>
    <p class="text-xs text-slate-500 mt-2">${tx("Automatic follows this device's setting. Invoices always stay white.")}</p>`;
}

applyTheme();
if (deviceDark && deviceDark.addEventListener) deviceDark.addEventListener("change", applyTheme);
document.addEventListener("DOMContentLoaded", renderThemeSettings);
