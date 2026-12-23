---
name: verleihnix-template
description: Build or extend a verleihnix `.lm` template package — a brand's lead-magnet identity as layouts, blocks, tokens, fonts, labels, presets and an authoring guide. Use when someone asks to onboard a brand to verleihnix, port a brand book or a Figma file into a lead-magnet template, add a block or a layout to an existing template, add a locale, or when `vx lm template check` / `vx lm pack` is failing. Not for writing a magnet — that is the template's own emitted skill.
---

# Building a verleihnix template package

A template package is one `.lm` file that holds everything a brand's lead magnets need except the
words: page geometry, colour and type tokens, fonts, layouts (page types), blocks (the content
vocabulary), locale labels, presets, machine-readable editorial rules, and a hand-written authoring
guide. An author plus an AI agent then produce magnets against it and **never touch template code**.

Your job here is the template. If the task is "write a magnet", stop — load the template's own
emitted skill (`vx lm skill --print`) instead.

## The three layers, and why the split is absolute

| Layer | Owns | Never knows about |
|---|---|---|
| **Engine** (`vx`) | measuring, page maps, validation, overflow, PDF, reports | any brand |
| **Template** (`.lm`) | geometry, colour, type, layouts, blocks, labels, editorial rules | any particular magnet |
| **Data file** (`content/<slug>.json`) | the argument being made | points, colours, page breaks |

The rule that does the work: **nothing in a data file sets a colour, a font size, or a margin.**
If a magnet needs a new visual idea, that idea becomes a new *block* available to every magnet —
never a one-off style in one file. When an author asks for something the vocabulary cannot express,
that is a template change with a version bump, not a data-file change.

## Before you write anything

**First, look at what is already there.** `vx list` shows every template and brand on this machine
with its customer and purpose; a template that fits needs a block, not a sibling.

**Then ask whether the brand already exists as a brand package** (`vx list --kind brand`, or a kit
from the brand-identity skill that `vx brand new <name> --from-kit <kit>` imports — load the
**verleihnix-brand** skill for that). If it does, scaffold with
`vx lm template new <customer>/<name> --brand <name>@^<major>`: palette, typefaces and the mark
(facts 2–4) come from the brand as `ctx.brand`, the scaffold's `lib.mjs` already draws in them,
and the brand's next version reaches the template with a re-pack instead of a code change. A
template never copies a brand's hex values or font files into its own source when a brand package
exists.

Establish these seven facts. Ask the user; do not assume. Each one is expensive to change later.

1. **Page size** — A4 or US Letter (or explicit points). This changes every geometry constant and
   therefore what fits on a page. It is the single most disruptive thing to change later.
2. **Palette** — core neutrals, *one* accent, and a light "paper" set for interior pages. One
   accent, used with restraint, is what makes the figures read as one system.
3. **Typefaces** — a sans and a mono. The mono labels are load-bearing: uppercase, tracked, small.
   You need static weight files (`.ttf`/`.otf`), not a variable font — the renderer registers one
   file per weight.
4. **The mark** — the logo, as vector path data, pulled as **SVG**. PDF renderers have uneven
   `clip-path` support, so resolve clips into explicit polygons in code rather than relying on
   them. A mark that arrives as a bitmap is a bitmap forever: re-pull it.
5. **The anatomy** — which page types exist. Most brands land on cover / intro / contents / body /
   closing, but the engine imposes nothing: a template declares its layouts, and the *data file*
   declares the sequence. Do not bake a sequence into the template; bake it into a preset.
6. **The product artefact** — what does this product emit? A report, a diff, a dashboard row, a
   receipt? That becomes a figure block drawn in the document's own hairlines. **Never a
   screenshot**: a screenshot ages, needs a redaction pass, and looks like an ad.
7. **Locales** — which languages ship. Every string the renderer prints that a data file cannot
   reach is a localisation bug; catching those is most of the work of adding a second locale.

If the brand has a Figma file, read `references/FIGMA.md` — it is the fastest path to 1–4.
If the brand has an existing renderer to port, read `references/PORTING.md`.
Before you pull a single image out of anything, read `references/ASSETS.md`: it names the only
tools you may use and the fidelity rule that decides what you export — and write `inventory.json`
first, the list of every asset in the design that `vx lm template check` holds you to.

## The build order

Each step ends with a validation run. Do not batch them; a template that has drifted three steps
from the last green check is much harder to fix than one that drifted none.

```bash
vx lm template new <customer>/<name> --page A4                  # 1. scaffold
vx lm template check templates/<customer>/<name> --skip-build   # after every edit: sub-second
vx lm template check templates/<customer>/<name>                # after every step: builds the presets
vx lm template check templates/<customer>/<name> --stress       # after any block change, and before pack
vx lm pack templates/<customer>/<name>                          # 8. the gate
vx store templates/<customer>/<name>                            # 9. the same gate, into the shared folder
```

Before you store it, write `purpose` in `template.json`: one sentence on when to pick this template —
the kind of document, its length, its readers. `vx list` shows it with `customer` and `description`,
and it is all the next person or agent has to choose by. Once stored, any folder on the machine can
run `vx lm new <slug> --template <customer>/<name>`.

**1 — Scaffold.** `vx lm template new acme/guide --page Letter` writes a complete, working template:
four layouts, six blocks, one locale, one preset, a schema, a guide stub, and an `inventory.json`
that lists the scaffold's own placeholder art. It packs and builds clean before you have touched
it. Start here even when porting — it gives you a green baseline to break.

To study an existing template as a worked example (`acme/guide` is the reference one), do
not read its source. Init a scratch workspace on it (`vx lm init --template <name>`) and run `vx lm vocab --json` and
`vx lm skill --print` there: that is the template exactly as an author sees it — every layout and
block with props, constraints and `use when`, the envelope, the presets, the editorial rules —
and it is what your own template has to produce. `vx lm new proof --from-preset` in that
workspace, then `vx lm build proof` and `vx lm preview proof --sheet`, shows every block rendered.

**2 — Tokens and fonts.** Replace `tokens.json` with the brand's palette and type scale, drop the
static weight files into `fonts/`, and list each one in the manifest's `fonts[]` with its family and
numeric weight. Keep the type scale small — nine sizes is plenty, and more is how a document starts
looking generated. Turn hyphenation off; ragged right is an editorial choice, hyphenated
justification looks like a word processor.

**3 — The mark and the page shells.** Draw the logo as path data, from the SVG export
(`references/ASSETS.md`). Build the two shells: an interior page with a fixed running header and
footer (they must be `fixed` so they repeat when a page flows), and a full-bleed page for covers
and closers. The bleed page must keep `wrap` enabled — a
non-wrapping page shrinks to its content instead of holding the trim.

**4 — Blocks.** Each is `(props, theme, ctx) => element`, registered in the `blocks` export. Start
with the six the scaffold gives you and add figures one at a time, each the first time a magnet
actually needs one. For each block decide, deliberately, whether it may split across a page:

- Figure blocks and atomic prose (`callout`, `stat`, `quote`) are `wrap: false` **as a whole** —
  half a chart across a page break is worse than a short page.
- Row-based blocks (`check`, `steps`, `table`, `fields`) set `wrap: false` on each **row**, so the
  block flows but no single row tears.
- Only `p` and `list` wrap freely.

Getting this wrong is the most common way a generated PDF looks generated. Record the decision in
the schema as `vx.wrap` so the linter and the emitted skill both know it.

Then run `--stress`. A block that is fine wherever a preset puts it can break near the bottom edge,
and only for the copy lengths that put it there: react-pdf squeezes a block whose first row cannot
split and prints it past the footer, a bottom margin that no longer fits becomes a blank page, an
absolute child lands on the next block. The sweep renders every block at every offset down the
body and names the ranges where it breaks (`LM-W016`); `vx lm explain LM-W016` gives the fix per
cause.

**5 — Layouts.** Each is `{ render(page, ctx) }` returning a `<Page>`. Read the ctx surface in
`references/CONTRACT.md`. Three things the engine gives you that you must not recompute:
`ctx.pages.total`, `ctx.toc` (the contents entries with **measured** page numbers), and
`ctx.index` (where this entry sits among its siblings). A layout that computes its own page numbers
is the bug this engine exists to prevent.

**6 — Schema.** `schema/content.schema.json` is the contract the data file is validated against, and
it is also the documentation an AI agent reads. Two markings carry the whole authoring model:

- `vx.text: true` on every string that carries the author's **copy**. The fidelity check walks
  exactly these to prove the agent placed the author's words rather than rewriting them.
- `vx.derived: true` on every string the agent is allowed to **author itself** — kickers, short
  contents titles, contents entries.

Plus `vx.useWhen` (one line: when to reach for this) and `vx.constraints` (one line: the limit) on
every block. Those two lines are what an agent uses to pick a block, and they end up verbatim in
the emitted skill. Write them as instructions, not descriptions.

**7 — Labels, presets, guide, editorial rules.**

- **Labels**: every string the renderer prints that the data file cannot reach — "Contents",
  "pages", the contact-row labels, the domain in the footer. Audit for these aggressively; each one
  you miss is a German edition with an English word in it.
- **Presets**: complete, valid data files that build clean. They are the shape of a product line.
  `vx lm new --from-preset` copies one verbatim — the only way an author sees the whole vocabulary
  rendered before writing a word — and `vx lm new --preset` scaffolds its page sequence with
  placeholders. Every block you declare should appear in at least one preset — the linter reports an
  unexercised block, because an unexercised block is an untested block.
- **Guide** (`SKILL.md`): the *taste* half. Do not write a block reference — the engine generates
  that and merges it at the `<!-- vx:reference -->` marker. Write what a generator cannot: what this
  brand's magnets are for, how a page earns its place, when to reach for which figure, and the
  editorial rules with their reasoning.
- **Editorial rules** (`editorial[]` in the manifest): the same rules, machine-readably, so the
  skill, the review tool and the evals derive from one list. Each is a question a text-only decision
  model answers about one page. **A rule must never require counting, arithmetic, or comparing
  dates** — those belong in `check`, and the packer rejects them with `LM-E108`. Phrase them as
  explicit yes/no or as a scored rubric:

```json
{ "id": "figure-carries", "rule": "Figures carry content.",
  "question": "Would deleting the figure lose an argument the page is making?",
  "type": "score", "criteria": ["decorative", "supportive", "load-bearing"],
  "threshold": 0.6, "appliesTo": ["body"] }
```

**8 — Pack.** `vx lm pack` is the gate: it validates the manifest, checks the contract, builds
*every* preset, enforces the semver policy against the previous version, and refuses to write a
`.lm` if anything fails. A broken template never reaches an author. It does not run the stress
sweep — run `vx lm template check <dir> --stress` before it.

## The validation loop

Three speeds. The **inner loop** is `vx lm template check <dir> --skip-build`: sub-second, offline,
deterministic, and it catches every wiring mistake — manifest, exports, schema, labels, presets —
without rendering. Run it after every edit. The **gate** before `vx lm pack` is the full
`vx lm template check <dir>`: the same checks plus a build of every preset (~4 s), which is the
only thing that proves a page fits. The **deep check** is `vx lm template check <dir> --stress`:
every block, at its largest preset instance, rendered at every 24 pt down the body of each layout
that takes blocks (`--stress-step` to sample finer), one block per CPU (a few seconds for
`acme/guide`). Run it after any block change and before `pack`. Use `--json` and read the
diagnostics; every one carries a path and a hint, and `vx lm explain <code>` says what the engine
actually checked.

| What it catches | Code |
|---|---|
| manifest missing a required field, bad geometry | `LM-E002` |
| entry module missing `layouts` or `blocks` | `LM-E103` |
| the template touched the filesystem or network | `LM-E104` |
| a layout declared in the manifest but not exported | `LM-E109` |
| a block in the schema with no implementation, or the reverse | `LM-E110` |
| a label the template prints that a locale does not define | `LM-E111` |
| a font or asset the manifest names but that is not on disk | `LM-E112` |
| an inventory entry with neither a `file` nor an `omitted` reason, or both | `LM-E113` |
| an inventory entry whose `file` is not in the template directory | `LM-E114` |
| an editorial rule that needs counting or dates | `LM-E108` |
| the brand template.json names does not resolve, or does not check | `BR-E010` |
| the authoring guide missing | `LM-E107` |
| a block no preset exercises | `LM-W008` |
| a locale with keys the others lack | `LM-W009` |
| no layout with role `cover`, or more than one | `LM-W013` |
| no `inventory.json` | `LM-W014` |
| a file under `assets/` the inventory does not list | `LM-W015` |
| `--stress`: a block that prints past the footer, over other text, leaves a blank page or loses copy at some offset | `LM-W016` |
| an authoring guide under 400 words, or without its `<!-- vx:reference -->` marker | `LM-W017` |
| a block without a description, `vx.useWhen` or required `type`; a layout without required props or a use-when line; a preset without a `displayName` | `LM-W018` |
| a property that carries copy but is not marked `vx.text` | `LM-W019` |

When a preset overflows, the report names the entry, its layout, and the body budget in points. Fix
it in the **preset**, not by growing the budget — if the preset does not fit, neither will a real
magnet.

## Versioning

The packer enforces this against the previous `.lm` in `dist/`:

- **major** — removing or renaming a layout, a block, a label key, or a schema-required field
- **minor** — adding any of those
- **patch** — assets and copy

`vx lm inspect --changes old.lm new.lm` lists what moved. A major bump is not a failure, it is a
promise to the workspaces that pin `^1`: it tells them their data files may need editing.

## Rules that are not negotiable

- The template **never** reads the filesystem or the network. It receives resolved paths through
  `ctx.asset()` and `ctx.font()`. The engine stubs `node:fs` and friends during the render and
  fails the build with `LM-E104` if the template reaches for them.
- The package carries a **brand**, never a magnet. No content, no outputs, no other customer's
  portrait. Packages are per customer and are never published to a public registry.
  Brand imagery (backdrops, the team's portraits, logos) ships in the package's `assets/`;
  a magnet's own imagery (a case study's photographs, a customer's logo) lives in the
  workspace's `assets/` directory, and `ctx.asset(rel)` resolves the package first, then the
  workspace. Say so in your content schema: describe an image property as "a path under the
  package's assets root or the workspace's assets/" and mark it `"vx": { "asset": true }`.
- The engine makes no model calls and no network calls. Nothing you add to a template may change
  that.
- A hint in a diagnostic tells an **author** what to change in the **data file**. Hints that say
  "edit the template" are only for the `LM-E1xx` codes, which are addressed to you.
- **Assets come in at the highest fidelity the source can give**, vector wherever a vector exists,
  and are downsampled once at the end to the size they render at. You take *all* of them, from a
  written inventory, not the ones you happened to notice.
- **The inventory is `inventory.json`, and it is checked.** One entry per image, icon, vector and
  logo in the design, each closed with the `file` it became or the reason it was `omitted`.
  `template check` fails an entry that is neither or whose file is missing, and `pack` refuses to
  write the package (`LM-E113`, `LM-E114`); a file under `assets/` the list does not name is
  `LM-W015`. It is never packed.
- **The asset toolchain is a closed list**: the Figma MCP for exports, `sharp` for rasters, `svgo`
  for SVG, poppler for PDFs. No ImageMagick, no Pillow, no Ghostscript, no headless browser — the
  compute image installs these and nothing else, so a job that reaches for another tool is a job
  that breaks on the next machine. `vx doctor` says what is present. `references/ASSETS.md` has
  the table, the sizes and the recipes.

## Reference files

- `references/CONTRACT.md` — the entry-module contract, the full `ctx` surface, the manifest fields,
  and the `vx` schema keyword in detail. Read before writing a layout.
- `references/FIGMA.md` — pulling tokens, geometry, type scale and the mark out of a Figma file,
  and what does *not* translate.
- `references/ASSETS.md` — the asset toolchain (the closed list), the fidelity rule, the inventory
  pass and the `inventory.json` it ends in, sizes and sharp recipes, and how to check an asset at
  full size. Read before the first export.
- `references/PORTING.md` — porting an existing brand renderer, the two hard-won mechanisms
  (one document per process; measured contents numbers), and the minimum viable port checklist.
