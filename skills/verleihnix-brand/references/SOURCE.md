# The brand source, in full

A brand source directory is what `vx brand pack` turns into `<name>-<version>.brand`. Every
field below is also in `schema/brand.schema.json`; point `$schema` at it for editor completion.

```
brands/acme/
  brand.json          the manifest: name, version, identity, and every file the brand carries
  tokens.json         colours, themes, contrast pairs, font roles, type scale, grid, radius, space
  voice/en.json       the voice and the messaging, one file per locale
  fonts/              static faces (TTF/OTF) and their licences
  logo/               SVG logos, one per kind and ground
  assets/             other imagery the brand owns (patterns, photos), listed in brand.json
  docs/               BRANDBOOK.md, VOICE.md and the like, carried along for people to read
  README.md           written by vx brand new; not packed unless brand.json lists it
```

Only the files brand.json names are packed. Anything else in the directory stays behind.

## brand.json

| Field | Required | What it is |
|---|---|---|
| `brand` | yes | the format, `1` |
| `name` | yes | lower-case slug, `[a-z0-9-]`; the `acme` in `acme@^1` and in the file name |
| `version` | yes | semver; removing anything a template reads needs a major bump (BR-E009) |
| `displayName` | yes | the name as written in running text |
| `description` | | one paragraph; defaults to the brand line on import |
| `purpose` | | when to pick this brand: which products, markets or channels, in one sentence. `vx list` shows it |
| `customer` | | whose brand it is, when that is not `identity.name` (a sub-brand, an agency's client) |
| `engine` | | the vx range the brand was checked with, `>=0.1.0` |
| `identity` | yes | `name`*, `line` (the brand line), `legalName`, `domain`, `domainConfirmed`, `wrongForms` (how the name is never written), `logoOwner`, `contact` {email, phone, web, address}, `social`, `legal` |
| `tokens` | | path to tokens.json (default `tokens.json`) |
| `fonts[]` | | `family`*, `weight`* (100–900), `style` (normal/italic), `file`*, `license`, `cutFrom` (the variable file a static cut came from; not packed) |
| `logos[]` | | `id`*, `kind` (mark, lockup, wordmark, icon, …), `ground` (light, dark, current, white, black, or any name), `file`*, `description`, `minWidth`, `background` (the colour behind a named ground such as `green`) |
| `assets[]` | | `id`*, `kind`, `file`*, `description`, `credit` |
| `locales[]` | yes | `code`*, `voice`* (path to the voice file), `displayName`, `default` (exactly one is true) |
| `docs[]` | | `id`*, `title`, `file`* — documents for people, carried as they are |

## tokens.json

```json
{
  "prefix": "acm",
  "color": {
    "ink":    { "value": "#141414", "group": "ground", "use": "text and mark on light" },
    "paper":  { "value": "#F5F5F4", "group": "ground", "use": "canvas on light" },
    "signal": { "value": "#2F5BEA", "group": "signal", "use": "the one accent on light" }
  },
  "theme": {
    "default": "light",
    "light": { "bg": "paper", "text": "ink", "textMuted": "stone", "accent": "signal", "accentInk": "sheet" },
    "dark":  { "bg": "night", "text": "chalk", "textMuted": "ash", "accent": "signalOnDark", "accentInk": "night" }
  },
  "contrast": [["signal", "paper", 4.5], { "text": "dark.textMuted", "ground": "dark.bg", "min": 4.5 }],
  "font": { "display": "Inter", "sans": "Inter", "mono": "IBM Plex Mono" },
  "type": {
    "display": { "font": "display", "weight": 700, "size": 30, "line": 33, "track": -0.02 },
    "body":    { "font": "sans", "weight": 400, "size": 10.5, "line": 16 },
    "label":   { "font": "mono", "weight": 500, "size": 7, "line": 10, "track": 0.08, "case": "upper" }
  },
  "grid": { "base": 4, "columns": 12, "gutter": 16 },
  "radius": { "sm": 2, "md": 4 },
  "space": { "xs": 4, "sm": 8, "md": 16, "lg": 32 }
}
```

- **`color`** — a value (`#RRGGBB`, `#RRGGBBAA`, `rgb()`, `rgba()`, `hsl()`) or `{ value, group, use }`.
  `group` sorts the brand sheet (ground, signal, status, accent, …); `use` is the colour's job.
- **`theme`** — named role sets; `default` names one. A role is a colour name or a literal value.
  Roles: `bg`, `surface`, `raised`, `border`, `borderStrong`, `text`, `textMuted`, `accent`,
  `accentInk` (text on the accent), `signal`, `focus`, `success`, `attention`, `danger`, `info`.
  A role left out falls back (`surface` → `bg`, `textMuted` → `text`, `accentInk` → `bg`, …), so a
  template may read any of them.
- **`contrast`** — `[text, ground, min]` or `{ text, ground, min }`; each side a colour name, a theme
  role (`dark.textMuted`) or a value. Every theme also implies text/bg, textMuted/bg and
  accentInk/accent at 4.5. A pair below its minimum is BR-E004.
- **`font`** — role → family. Every family must have at least one face in brand.json's `fonts`
  (BR-E006), unless it is one of the PDF built-ins (Helvetica, Times-Roman, Courier — BR-W005).
- **`type`** — named styles: `font` (a role; default `sans`), `weight`, `style`, `size` and `line` in
  **points**, `track` in em, `case` (none, upper, lower, title).
- **`grid`, `radius`, `space`, `motion`** — carried as given, for templates and the CSS export.

## voice/<code>.json

```json
{
  "voice": {
    "summary": "Plain numbers, said by someone who has closed a quarter on a quayside.",
    "model": "…writes the way a port agent's bookkeeper explains a figure to a skipper",
    "reader": "Who reads, what they have seen too often, what they trust.",
    "traits": ["says the number first", "names the document a figure comes from"],
    "examples": ["A line that already sounds right."],
    "rules": [{ "rule": "The number comes first.", "detail": "…", "do": "…", "dont": "…" }],
    "rewrites": [{ "moment": "Error", "not": "Oops! Something went wrong.", "this": "…" }],
    "say": ["voyage", "booked"],
    "avoid": ["revolutionary", "seamless"],
    "mechanics": { "case": "Sentence case everywhere.", "numbers": "Digits, ISO dates in data." }
  },
  "messaging": {
    "positioning": "For <audience> who <need>, <brand> is the <category> that <difference>.",
    "reasonToBelieve": "…",
    "enemy": "…",
    "taglines": [{ "text": "…", "role": "Brand line", "use": "Covers, footers" }],
    "ctas": ["Book a 20-minute walkthrough"],
    "claims": [{ "pain": "…", "claim": "…" }],
    "audiences": [{ "name": "…", "line": "what they say", "detail": "…" }],
    "proofPoints": [{ "claim": "…", "status": "confirmed", "wording": "what to write until confirmed", "source": "…" }],
    "boilerplate": { "short": "…", "long": "…" },
    "keywords": ["…"]
  }
}
```

Every locale's file has the same shape: the same rules, the same number of taglines, claims and
audiences (BR-W006). Locales say the same things in their own words; they do not say different
things. `proofPoints[].status` is `confirmed`, `target` or `unconfirmed`; a confirmed point needs a
`source` (BR-W007).

## How a brand-identity kit maps on import

| Kit | Brand source |
|---|---|
| `tokens.js` `brand` | `brand.json` `displayName`, `identity` (name, line, domain), `version` (semver-coerced) |
| `tokens.js` `color` (+ comments) | `tokens.json` `color` with `group` from the section comment and `use` from the line comment |
| `theme` (kebab roles) | `theme` with camelCase roles (`text-muted` → `textMuted`) |
| `contrastPairs` | `contrast` |
| `font.files` | `fonts/` copied; variable files cut into the weights `type` uses plus 400 and 700; `range` supplements skipped |
| `type` (px) | `type` in points (× 0.75); `family` → `font` |
| `grounds` | logo `ground`, and `background` for a ground that is not a theme |
| `logo/<slug>-<kind>[-<ground>].svg` | `logos[]` |
| `VOICE.md`, `VOICE.<code>.md` | `voice/<code>.json` |
| `BRANDBOOK.md`, `NAMING.md`, `DESIGN.md` | `docs/` |
