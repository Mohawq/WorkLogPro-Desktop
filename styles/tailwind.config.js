// Tailwind config for styles/app.css (`npm run css`). Same design tokens the
// shells used to pass to the Tailwind CDN script; see docs/design-tokens.md.
const path = require("path");
const root = path.join(__dirname, "..");

// Colors that change in dark mode, as CSS variables set in tailwind.input.css.
// They're split by use because one shade has several jobs: bg-slate-800 is the
// header, which is dark in both themes, while text-slate-800 is body text.
const themed = (kind, families) =>
  Object.fromEntries(
    Object.entries(families).map(([family, shades]) => [
      family,
      shades
        ? Object.fromEntries(shades.map((s) => [s, `rgb(var(--${kind}-${family}-${s}) / <alpha-value>)`]))
        : `rgb(var(--${kind}-${family}) / <alpha-value>)`,
    ]),
  );

module.exports = {
  content: [
    `${root}/core/*.js`,
    `${root}/platform-electron/shell.html`,
    `${root}/platform-web/index.html`,
    `${root}/platform-web/*.js`,
  ],
  theme: {
    extend: {
      colors: {
        primary: "#1E3A5F",
        secondary: "#2563EB",
        accent: "#059669",
        destructive: "#DC2626",
        paper: "#FFFFFF", // white in both themes: invoice preview, signature
      },
      backgroundColor: themed("bg", {
        white: null,
        primary: null,
        slate: [50, 100, 200, 300],
        indigo: [50, 100],
        emerald: [50],
        amber: [50],
        rose: [50],
        red: [50],
        blue: [50],
      }),
      textColor: themed("text", {
        destructive: null,
        accent: null,
        slate: [500, 600, 700, 800],
        indigo: [500, 600, 700, 800],
        emerald: [600, 700],
        amber: [600, 700, 800, 900],
        rose: [500, 600, 700],
        purple: [600],
        blue: [700],
      }),
      borderColor: themed("line", {
        slate: [100, 200, 300],
        indigo: [200, 300],
        emerald: [200],
        amber: [200, 300],
        rose: [200],
        blue: [300],
      }),
      ringColor: themed("line", { primary: null }),
    },
  },
};
