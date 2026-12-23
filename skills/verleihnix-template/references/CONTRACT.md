# The template contract, in full

Everything the engine promises a template, and everything a template must promise the engine.
This is the authoritative reference for `templates/<customer>/<template>/`.

## Source layout

```
templates/acme/guide/
  template.json                manifest source — the contract. `pack` adds the checksums.
  inventory.json               every asset in the design: the file it became, or why it was left
                               behind. Read by `template check`; never packed.
  tokens.json                  colour and type tokens (data, not code)
  fonts/                       static weight files, one per registered weight
  assets/                      brand imagery only: backdrops (JPEG <= 1200 px), portraits (pre-masked).
                               A magnet's own imagery lives in its workspace's assets/, never here.
  template/index.mjs           the entry module: exports layouts, blocks, document?
  template/layouts.mjs         one render() per page type
  template/blocks.mjs          the block registry
  template/lib.mjs             geometry, themes, atoms, page shells
  schema/content.schema.json   $defs.layouts.<id>, $defs.blocks.<type>
  labels/en.json  labels/de.json
  presets/<id>.json            complete data files that build clean
  SKILL.md                     the hand-written authoring guide
  README.md
```

The manifest is the contract, not the layout. Move files if you like and point the manifest at them.

## The entry module

```js
export const layouts = {
  section: {
    /** @param page  the validated data-file page entry
     *  @param ctx   the TemplateCtx below
     *  @returns a <Page> element from @react-pdf/renderer */
    render(page, ctx) { … },
  },
};

export const blocks = {
  p: (props, theme, ctx) => …,
};

/** Optional. The props for <Document> — PDF metadata. */
export function document(spec, ctx) {
  return { title: spec.meta.title, author: "Acme", subject: …, keywords: …, language: ctx.locale };
}
```

Missing `layouts` or `blocks` is `LM-E103`, caught at pack time, not at build time.

**A block controls its own pagination through the props on its root element**, and through
exactly these four: `wrap`, `break`, `minPresenceAhead`, `fixed`. The engine wraps every block in
a `<View>` of its own and react-pdf reads pagination props off a `<Page>`'s direct children only,
so the engine lifts those four from the element a block returns onto that wrapper — a block that
returns `e(View, { wrap: false, minPresenceAhead: 120 }, …)` will not be torn across a page and
will not be stranded with less than 120 pt of the flow after it. Only keys the element actually
sets are lifted (`wrap: undefined` would read as "do not wrap"). A block that returns `null`, an
array or a fragment has no root element and hoists nothing; put the props on a single root.

**A layout returns a `<Page>`.** The engine clones it to inject a hidden measuring probe, so the
returned element's `props.children` must be a plain array or a single node — do not freeze it, do
not memoise it, do not return a fragment or a custom component that hides the `<Page>`.

**The template imports nothing from `node:`.** During a build the engine redirects `node:fs`,
`node:net`, `node:http(s)`, `node:child_process`, `node:worker_threads`, `node:vm` and friends to
stubs that throw `LM-E104`, and replaces `fetch`. `node:path`, `node:url` and `node:crypto` stay
available, but you should not need them: paths come from `ctx`.

Bare imports (`react`, `@react-pdf/renderer`) resolve to the **engine's** copies, so there is
exactly one renderer instance and one React instance in the process. Do not bundle your own.

**Printing is your only debugger, and it is never hidden.** A template's `console.error` — and its
`console.log`, which the render child redirects to stderr so the report on stdout stays one JSON
document — is forwarded line by line to the build's stderr, prefixed with the magnet's slug
(`<slug> | …`), in both human and `--json` mode. Only `--quiet` hides it. The last 400 lines are
also kept and printed with the failure when the child crashes.

## `ctx` — what the engine hands every layout and block

```js
{
  tokens,        // your tokens.json, parsed
  themes,        // whatever your own lib exports; the engine does not read it
  brand,         // the brand template.json names, or null — see ctx.brand below

  page: { w, h, margin, bodyTop, bodyBottom, contentW, bodyBudget },   // points, from the manifest
  layout: { id, role, flow, body: { top, bottom }, bodyBudget },        // the layout being rendered

  asset(rel),    // "backdrops/x.jpg"  -> absolute path under the package's assetsRoot, else under the
                 //   workspace's assets/ (a magnet's own imagery); LM-E003 if in neither or if it escapes
  font(rel),     // "fonts/Sans-400.ttf" -> absolute path under the package root

  labels,        // the locale's labels, with the data file's `labels` overrides merged over them
  locale,        // "de"
  meta,          // the data file's meta
  spec,          // the whole data file, frozen

  pages: { total, byId: { "section-07": { start: 10, end: 11 } } },     // {} during the measuring pass
  toc:   [ { id, n, seq, title, note, page, accent } ],                 // page is null during pass 1
                 // n: the role-scoped mark the page corner prints ("01" body, "00"/"0a" front, "→" closing)
                 // seq: the row's document-wide ordinal ("01".."NN") — what a contents layout numbers with
  index: { position, of, sameLayout: { position, of } },                // where this entry sits

  renderBlocks(list, theme),   // engine-owned; throws LM-E001 on an unknown block type
  e,                            // React.createElement
}
```

### The three values you must not recompute

- **`ctx.pages.total`** — the document's page count, known only after the measuring pass. Covers and
  closers print it ("Field guide · 16 pages · v1.0").
- **`ctx.toc`** — the contents entries. The engine collects every page entry that carries a `toc`
  object, in file order, and fills in the **measured** start page. A contents layout *draws* this
  list; it never derives it, and it never guesses a number. Drifting contents numbers are the single
  most obvious tell that a PDF was generated carelessly, and this is the mechanism that prevents it.
  Two ordinals ride on every row: **`n`** is scoped to the entry's role and is the same string
  `indexMark` prints in the page corner ("01" for the first body page, "00" for a foreword, "→" for
  a closing page); **`seq`** is the row's position in the listing itself, "01".."NN" across every
  role in file order. A contents layout that numbers its rows draws `seq`; it draws `n` only when
  it wants the mark the page itself carries. Neither is recomputed from `index`.
- **`ctx.index`** — `sameLayout: { position, of }` is what a section page's "03 / 12" is made of.
  There is no `sections` array any more: the data file is a flat `pages` list, and the engine counts.

### Two passes, one builder

The engine renders the document **twice** from the same element tree: pass 1 with probes and no
page map, pass 2 with the resolved map. Your layout is called in both passes with the same `page`
and a `ctx` that differs only in `pages` and `toc`. Write layouts that tolerate `ctx.pages.total`
being `undefined` and `entry.page` being `null` — during pass 1 they are. Printing a placeholder
("--") in pass 1 is correct and invisible; throwing is not.

## `ctx.brand` — the brand the template names

A template that sets `"brand": "acme@^1"` in template.json (or a `.brand` path, or a brand source
directory) gets the brand as `ctx.brand`, frozen; without one, `ctx.brand` is `null`. `vx lm pack`
resolves the reference once and embeds the brand under `_brand/` in the `.lm`, so a magnet builds
with the version the template was packed with — no shared folder, no brand folder. The brand's faces are
registered with react-pdf before the template loads, under their own family names.

```js
ctx.brand = {
  name, version, displayName, description,   // "acme", "1.4.0", "Acme", "…"
  identity,                                  // { name, line, legalName, domain, contact, social, … }

  color,          // { ink: "#141414", signal: "#2F5BEA", … } — name → hex
  colors,         // { ink: { value, group, use }, … } — with each colour's job
  themes,         // { default: "light", light: {…roles}, dark: {…roles} }
  theme(kind),    // { kind, bg, surface, raised, border, borderStrong, text, textMuted, accent,
                  //   accentInk, signal, focus, success, attention, danger, info } — every role
                  //   present (fallbacks filled); no kind → the default theme

  font,           // { display: "Inter", sans: "Inter", mono: "IBM Plex Mono" } — role → family
  faces,          // [{ family, weight, style }] — what is registered, so you never ask for a
                  //   weight that would fall back
  type,           // { display: { fontFamily, fontWeight, fontSize, lineHeight, letterSpacing,
                  //   textTransform }, … } — react-pdf styles, sizes in points
  typeScale,      // the raw styles from tokens.json
  textStyle(name, { scale }),                // one style, scaled (a cover title at 1.4×)
  grid, radius, space,                       // as tokens.json gives them

  logos,          // [{ id, kind, ground, background, width, height, description }]
  hasLogo(name, { ground }),                 // true when logo() would find one
  logo(name, { ground, height, width, color, current, style }),
                  // an <Svg> element: name is an id ("lockup-dark") or a kind ("lockup");
                  // ground picks the version for that ground ("dark", "light", "current",
                  // "green", …); height/width in points (default height 24, the other from the
                  // viewBox); color paints it in one colour; current is what currentColor
                  // becomes (default: the ground's text colour). BR-E003 if there is none.

  assets,         // [{ id, kind, file, description }]
  asset(id),      // absolute path of a brand asset, for <Image src>

  locale,         // the brand locale that matches the magnet's ("de-AT" → "de" → default)
  voice,          // that locale's voice: summary, rules, say, avoid, mechanics, …
  messaging,      // that locale's messaging: positioning, taglines, ctas, claims, proofPoints, …
  voiceFor(code), // { locale, voice, messaging } for another locale
}
```

**Read the brand, do not copy it.** A template that names a brand takes its colours from
`ctx.brand.theme()`, its families from `ctx.brand.font` and its sizes from `ctx.brand.type` — never
from a hex value or a family name typed into `lib.mjs` — so the next brand version reaches every
magnet with a re-pack and no code change. The scaffold's `lib.mjs` (`themeFor()`, `brandTheme()`,
`mark()`) shows the mapping; keep the template's own `tokens.json` for what the brand does not
decide (page furniture, figure geometry).

**Copy comes from the data file, not from `messaging`.** `ctx.brand.messaging` is there for what a
template prints on every magnet — the brand line in a footer, the call to action on a closer —
not for body copy, which the author supplies.

## The manifest

```jsonc
{
  "lm": 1,
  "name": "acme/guide",                    // <customer>/<template>
  "version": "1.0.0",
  "displayName": "Acme — framework guides",
  "customer": "Acme",                      // who it is for; `vx list` shows these four to whoever chooses
  "purpose": "…",                          // when to pick it: kind of document, length, readers — one sentence
  "description": "…",                      // what it looks like and contains
  "engine": ">=0.1.0",
  "renderer": { "name": "@react-pdf/renderer", "major": 4 },
  "entry": "template/index.mjs",
  "schema": "schema/content.schema.json",
  "guide": "SKILL.md",
  "assetsRoot": "assets",
  "brand": "acme@^1",                      // optional: a brand package, embedded at pack time

  "page": { "size": "A4", "margin": 56, "bodyTop": 90, "bodyBottom": 76 },

  "layouts": [
    { "id": "section", "role": "body", "flow": false,
      "displayName": "Section", "description": "One idea, one page.",
      "useWhen": "Any numbered part of the guide.",
      "body": { "top": 90, "bottom": 76 },
      "capabilities": { "split": true, "move": true },
      "toc": true, "blocks": true }
  ],

  "locales": [ { "code": "en", "labels": "labels/en.json", "default": true } ],
  "fonts":   [ { "family": "Acme Sans", "weight": 400, "file": "fonts/Sans-400.ttf" } ],
  "presets": [ { "id": "framework-guide", "file": "presets/framework-guide.json",
                 "displayName": "Framework guide", "description": "…" } ],
  "editorial": [ … ]
}
```

- `page.size` is `"A4"`, `"Letter"`, or `{ "w": 595.28, "h": 841.89 }` in points.
- **Body budget** is computed by the engine: `h - body.top - body.bottom`. For A4 with
  `bodyTop: 90, bodyBottom: 76` that is **675.89 pt**. This number is published in the emitted
  skill and quoted in every overflow diagnostic, because it is what an author actually needs.
- `role` ∈ `cover` · `contents` · `body` · `closing` · `other`. Roles drive `ctx.toc` numbering,
  the editorial rules' `appliesTo`, and several `check` rules — get them right.
- `flow: true` lets an entry legitimately span pages; without it, spilling is `LM-E004`.
- `capabilities` tells the agent's overflow triage what it may propose: `split` (this entry can
  become two pages), `move` (a block can move to a neighbour).
- `files{}` is the checksum block. `pack` computes it; never hand-write it.
- `brand` names a brand package: `"<name>@<range>"`, a `.brand` file or a brand source
  directory, relative to the template. `pack` resolves it, embeds it under `_brand/` and records
  `{ ref, name, version, digest, root }` in the packed manifest; `template check` resolves it in
  its own `brand` step. A template that names none gets `ctx.brand === null`.

## The content schema and the `vx` keyword

Validation is **per entry**, not one giant `oneOf`, so paths and codes stay precise:

1. the envelope → `LM-E002`
2. each page entry: unknown `layout` → `LM-E012`; else against `$defs.layouts[layout]` → `LM-E002`
3. each block: unknown `type` → `LM-E001`; else against `$defs.blocks[type]` → `LM-E002`

`vx` is the engine's extension keyword. It never affects validation, and it carries everything the
tooling needs:

| key | on | meaning | read by |
|---|---|---|---|
| `text: true` | a string property | this is the author's copy | the fidelity check |
| `derived: true` | a string property | the agent may author this itself | the fidelity check |
| `useWhen` | a block or layout | one line: when to reach for it | skill, vocab |
| `constraints` | a block or layout | one line: the editorial or mechanical limit | skill, vocab, hints |
| `wrap: false` | a block | cannot split across a page | skill, the `LM-W001` rule |
| `figure: true` | a block | this is a figure | the `LM-W002` rule |
| `dense: true` | a block | honours `dense: true` in props | skill, overflow triage |

`text` and `derived` are the whole authoring model. A string marked neither is invisible to the
fidelity check — which means an agent could quietly rewrite it and nothing would notice. The
template linter warns about exactly that.

```jsonc
"callout": {
  "type": "object",
  "required": ["type", "text"],
  "description": "One tight aside the reader must not miss.",
  "properties": {
    "type":  { "const": "callout" },
    "label": { "type": "string", "vx": { "derived": true } },
    "text":  { "type": "string", "vx": { "text": true } }
  },
  "vx": { "useWhen": "A single caveat, exception or warning that would derail the paragraph it belongs to.",
          "constraints": "Never the last block on a page — it cannot split, so it either jumps to a spill page or leaves a blank one.",
          "wrap": false }
}
```

## Editorial rules

```jsonc
{ "id": "one-ask",
  "rule": "The closing page makes exactly one ask.",
  "question": "Does the closing page ask the reader for a single thing?",
  "type": "boolean",
  "appliesTo": ["closing"] }
```

`type` is `boolean` or `score`; a `score` rule needs `criteria` (a 3–5 level rubric) and a
`threshold` (default `0.6`). `appliesTo` lists layout **roles**.

The rules are answered by a text-only decision model that reads one page's copy as JSON. It does
not count, reads dates as text, and takes questions literally. So:

- **No counting, arithmetic or dates.** `pack` rejects those with `LM-E108`. "How many bullets are
  on the page?" belongs in `check`, not here.
- **No visual questions.** Whether a rendered page *looks* right is judged from the contact sheet by
  a vision-capable model, not from JSON.
- **Phrase every question so that "yes" is the good answer**, and so that a reasonable person could
  answer it from the copy alone.

Findings are advisory. They never change an exit code and never block a build.

## What `check` enforces, so your rules do not have to

| Code | Rule |
|---|---|
| `LM-E001` | unknown block type |
| `LM-E002` | schema violation — missing field, wrong type, count out of range |
| `LM-E003` | asset reference in neither the package's assets root nor the workspace's `assets/` directory (a placeholder in an asset field counts) |
| `LM-E004` | a single-page entry spans more than one physical page *(build)* |
| `LM-E005` | a label key the template requires is missing for this locale |
| `LM-E006` | a data-file string is absent from the rendered text *(`build --verify`)* |
| `LM-E008` | duplicate slug in the workspace |
| `LM-E009` | template major version mismatch |
| `LM-E010` | the contents layout lists more entries than its declared capacity |
| `LM-E011` | duplicate page id |
| `LM-E012` | unknown layout |
| `LM-E013` | `flow: true` on an entry whose layout forbids it |
| `LM-W001` | a non-splitting block is the last on a page (blank-page risk) |
| `LM-W002` | a body page has no figure |
| `LM-W003` | a number appears with no `sources[]` entry *(`--strict`: error)* |
| `LM-W005` | placeholder `TODO` text |
| `LM-W006` | copy not found in the source text *(`--source`; `--strict`: error)* |
| `LM-W007` | a source paragraph was not placed on any page *(`--source`)* |

## What the engine checks after rendering

The final pass hands the engine the tree the renderer laid out — every drawn box with its
measured geometry — and three checks read it. They are warnings; the PDF is written regardless.

| Code | Rule |
|---|---|
| `LM-W010` | a non-fixed text box ends below the layout's body bottom (`page.h - body.bottom`) by more than 0.5 pt — the renderer painted it past the footer instead of breaking *(`--strict`: error)* |
| `LM-W011` | two non-fixed text boxes on one page overlap by more than 1 pt in both axes — one was boxed from a stale line count and the next was painted over it *(`--strict`: error)* |
| `LM-W012` | a `fixed` element mixes children that carry `render` with children that do not — react-pdf resolves the dynamic ones per page and has been seen to drop the static siblings *(template coder)* |

Block content — everything `renderBlocks` placed — is always checked. Text a layout draws itself
is checked on `role: "body"` pages only, and fixed subtrees, zero-area boxes, texts without glyphs
and absolutely positioned chrome outside a block are skipped: a running footer, a cover's footer
row or a closer's sign-off at the trim never fires. A body layout's own text past the body box does.

`vx lm build <slug> --dump-boxes` writes the same tree beside the PDF as `<slug>.boxes.json`:
`{ schemaVersion: 1, slug, page: { w, h }, boxes: [ { page, id, type, x, y, w, h, fixed, text?,
block?, absolute? } ] }`, page 1-based, coordinates in points from the top-left, `id` the page
entry the box belongs to, `block` the block type when the box sits inside one. **When a page looks
wrong, this file is the first thing to reach for**: it turns "stare at the PNG" into "diff two
numbers". The report's page map carries the same reading per entry as `usedPt` / `remainingPt`,
printed as `used / budget pt`. A first page with nothing in the flow whose text your layout
positions absolutely — a cover set at the trim — has no reading: its entry carries
`absolute: true` and the page map prints `—`, not `0 / 842 pt`.

## What `template check --stress` checks

A preset only proves a block where the preset puts it. `--stress` renders every block, at its
largest instance in a preset, at a sweep of offsets down the body of each layout a preset fills
with `blocks`: from the end of the layout's head to the bottom edge every `--stress-step` pt (24 by
default), plus either side of where the block's box and its ink meet the edge. Each offset is one
page entry — the layout's own preset entry, its blocks replaced by an engine spacer, the block, and
an engine witness line standing in for the next block. Moving whole to the next page, or splitting
cleanly across it, is correct. `LM-W016`, one per block and failure, names the offset ranges where
the block:

| Failure | Rule |
|---|---|
| overflow | has ink below the body's bottom edge by more than 0.5 pt — measured where its lines print, so a text squeezed into a 0 pt box still counts |
| overlap | prints text over other text — its own, the witness's, the layout's — by more than 1 pt in both axes |
| blank | leaves a page of its entry that shows nothing but running chrome (the witness alone, after a block that fit, does not count) |
| missing | was handed copy from its props that no laid-out line carries |

Two causes account for most findings. React-pdf keeps a block whose first row cannot split
(`wrap: false` rows in a root that wraps) on a page it does not fit and squeezes it into the space
left: it prints past the footer and over itself, and the build reports only a spill (`LM-E004`).
`wrap: false` on the block's root — hoisted onto the engine's wrapper — moves it whole instead. And
a bottom margin or padding that no longer fits is carried onto a page of its own, blank when the
block is the last on its entry: space blocks with `marginTop`. `pack` does not run the sweep.
