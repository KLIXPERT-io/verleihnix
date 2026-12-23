// Design tokens. The single source of truth for name, colour, type, grid and
// motion. A test fixture in the brand-identity skill's format: a fictional brand.

export const brand = {
  placeholder: false,
  name: "Harbor Ledger", // as written in running text
  slug: "harbor", // file prefix: logo/<slug>-mark.svg
  prefix: "hl", // CSS variable prefix
  line: "Books that close on the day the ship sails.", // brand line
  domain: "harborledger.example",
  domainConfirmed: false,
  logoOwner: "",
  version: "1.2",
  date: "2026-12-23",
};

// ── Colour ──────────────────────────────────────────────────────────────────
export const color = {
  // ground · light
  paper: "#F6F4EF", // canvas
  sheet: "#FFFFFF", // cards, the page of a document
  rule: "#DCD8CF", // hairlines and borders
  stone: "#5A6463", // secondary text on light
  ink: "#16201F", // text and mark on light

  // ground · dark
  night: "#0E1716", // dark canvas
  hull: "#17211F", // dark cards
  deck: "#24302E", // hairlines on night
  ash: "#9DAAA8", // secondary text on dark
  chalk: "#EEF2F1", // text and mark on dark

  // signal
  tide: "#0F5C63", // the accent on light
  tideOnDark: "#6FC7C9", // the accent on dark
  tideTint: "#E3F0F0", // selection, info backgrounds

  // status: text colour + tint, every pair ≥ 4.5:1
  success: "#1F6B3A", successTint: "#E3F1E7",
  danger: "#B42318", dangerTint: "#FDECEA",
};

export const theme = {
  default: "light",
  light: {
    bg: color.paper, surface: color.sheet, raised: "#EFECE5",
    border: color.rule, "border-strong": "#B9B4A9",
    text: color.ink, "text-muted": color.stone,
    accent: color.tide, "accent-ink": color.sheet,
    signal: color.tide, focus: color.tide,
    success: color.success, danger: color.danger,
  },
  dark: {
    bg: color.night, surface: color.hull, raised: color.deck,
    border: color.deck, "border-strong": "#3A4845",
    text: color.chalk, "text-muted": color.ash,
    accent: color.tideOnDark, "accent-ink": color.night,
    signal: color.tideOnDark, focus: color.tideOnDark,
    success: "#5CC983", danger: "#FF6B5E",
  },
};

export const contrastPairs = [
  ["ink", "paper", 4.5], ["stone", "paper", 4.5], ["tide", "paper", 4.5],
  ["chalk", "night", 4.5], ["ash", "night", 4.5], ["tideOnDark", "night", 4.5],
  ["success", "successTint", 4.5], ["danger", "dangerTint", 4.5],
];

// ── Type ────────────────────────────────────────────────────────────────────
export const font = {
  display: "Inter",
  sans: "Inter",
  stacks: { display: "Inter, system-ui, sans-serif", sans: "Inter, system-ui, sans-serif" },
  files: [
    { family: "Inter", file: "InterVariable-subset.ttf", weight: "100 900" },
  ],
  wordmark: { file: "InterVariable-subset.ttf", axes: { wght: 640 }, text: "Harbor Ledger", tracking: -0.01, kern: {} },
};

export const type = {
  hero: { family: "display", weight: 700, size: 64, line: 68, track: -0.03 },
  display: { family: "display", weight: 600, size: 40, line: 46, track: -0.02 },
  title: { family: "sans", weight: 600, size: 24, line: 30, track: -0.01 },
  lead: { family: "sans", weight: 400, size: 18, line: 28, track: 0 },
  body: { family: "sans", weight: 400, size: 15, line: 24, track: 0 },
  caption: { family: "sans", weight: 400, size: 13, line: 20, track: 0 },
  label: { family: "sans", weight: 600, size: 11, line: 16, track: 0.08, case: "upper" },
};

export const grid = { base: 8, columns: 12, gutter: 24, max: 1200 };
export const radius = { none: "0", sm: "4px", md: "8px", icon: "22.37%" };
export const motion = { ui: { duration: "180ms", easing: "cubic-bezier(.2, 0, 0, 1)" } };

export const grounds = {
  light: { bg: color.paper, mark: color.ink, signal: color.tide, word: color.ink, muted: color.stone },
  dark: { bg: color.night, mark: color.chalk, signal: color.tideOnDark, word: color.chalk, muted: color.ash },
  tide: { bg: color.tide, mark: color.sheet, signal: color.tideTint, word: color.sheet, muted: color.tideTint },
  current: { bg: "transparent", mark: "currentColor", signal: "currentColor", word: "currentColor", muted: "currentColor" },
};
