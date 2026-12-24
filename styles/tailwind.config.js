// Tailwind config for styles/app.css (`npm run css`). Same design tokens the
// shells used to pass to the Tailwind CDN script; see docs/design-tokens.md.
const path = require("path");
const root = path.join(__dirname, "..");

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
      },
    },
  },
};
