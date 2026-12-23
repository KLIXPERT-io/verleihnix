# Porting an existing brand renderer into a `.lm` template

Most brands that need a template already have *something*: a script that makes one kind of PDF, a
Satori social kit, a set of React components. This file is about moving that across without
relearning the two mechanisms that are painful to rediscover, and without breaking parity with the
documents that already shipped.

## The split: keep, replace, decide fresh

**Keep verbatim** — these are the system, not the brand. If the source has them, port them
unchanged; if it does not, the engine already provides them:

- One `buildDocument(spec, opts)` shared by both passes. Never two builders that can drift apart.
  *(The engine owns this now.)*
- The probe/measure mechanism for contents page numbers. *(Engine.)*
- Process-per-document, with JSON over stdout. *(Engine.)*
- The block registry pattern, **including throwing on an unknown type**. A typo must fail the build
  rather than silently drop a paragraph out of a document you are about to publish. *(Engine, as
  `LM-E001`.)*
- The `labels` override table, so a translated edition can reach every string the renderer prints.
  *(Yours to declare; the engine merges locale labels with the data file's overrides.)*

**Replace** — this is the brand:

1. Tokens: the palette and typefaces. Keep the *structure* — core neutrals, one accent, a light
   paper set.
2. Fonts: static weights, registered one file per weight. Keep a sans and a mono.
3. The mark / wordmark / lockup atoms, as vector path data with clips resolved into polygons.
4. One backdrop and one portrait, and no more.
5. The domain in the running footer, and the default labels.
6. The product figures — redraw them as *your* product's output.

Inventory the renderer's art before you port any of it. `inventory.json` names the renderer as its
`source`, then lists every file it loads and every mark or icon it draws: what you ship gets its
`file` (path data names `template/lib.mjs`), what you do not — the full-size original a plate was
cut from, the social kit's backdrops, an unused colour variant of the mark — gets `omitted` and the
reason. `templates/acme/guide/inventory.json` is the worked example.

**Decide fresh:**

- **Page size.** A4 or Letter changes every geometry constant and therefore what fits on a page.
- **Page count.** Ten to sixteen works. The ceiling is "one idea per page", not a target.
- **Whether your set is a set.** If yes, fix the section skeleton across it (a preset) and number
  the covers, so one download advertises the rest.

## The two mechanisms, and why they are in the engine now

**One document per process.** Rendering two documents in one Node process corrupts the second:
`@react-pdf/renderer` accumulates font-subset state, so a later document points at glyph ids that
are not in its own embedded subset and those characters simply do not draw. It does not crash. In
English it costs the odd `fi` ligature. In German it ate **every capital K** — `in Kraft` printed as
`in raft`, `IKT-Dienste` as `IT-Dienste`.

`vx lm build` therefore spawns one child per data file, always, even for a single file. You get
this for free; do not undo it by calling the renderer yourself. `build --verify` is the regression
test: it extracts the rendered text and asserts every string in the data file survived.

**Contents page numbers are measured, not guessed.** You cannot know which page section 07 starts on
until the document is laid out. The engine renders twice: pass 1 injects a hidden probe per page
entry and collects the page map; pass 2 renders the same tree with the map resolved. Your contents
layout receives `ctx.toc` with real numbers and only draws them. A layout that computes a page
number is reintroducing the bug this design exists to prevent.

## Mapping a fixed anatomy onto layouts

The usual starting point is a renderer with a hard-coded sequence: cover → intro → contents →
sections → closing, driven by a spec object with a `sections` array.

That becomes:

- **five layouts** (`cover`, `intro`, `contents`, `section`, `closing`) with roles
  `cover`, `other`, `contents`, `body`, `closing`
- **one preset** holding the sequence, so a new magnet starts in the right shape
- **a flat `pages` list** in the data file — no `sections` array

Three consequences to handle in the port:

1. Anything that read `spec.sections.length` (the "03 / 12" index) now reads
   `ctx.index.sameLayout` — the engine counts entries per layout.
2. Anything that read `spec.intro` / `spec.closing` directly now receives the entry as the layout's
   `page` argument.
3. The contents entry, which the old spec did not have (the renderer inserted it), becomes a real
   page entry: `{ "id": "contents", "layout": "contents" }`.

`vx lm migrate <spec.mjs>` does this mechanically for one legacy shape, an `.mjs` module with cover, intro,
sections and closing, and reports what it could not convert. Read its output rather than trusting it — a silent partial migration is the
failure mode to watch for.

## Proving parity

Do this before anyone deletes the old renderer.

1. Capture the baseline from the **old** system while it still exists: for every document, the page
   map and the per-page extracted text, whitespace-normalised. Keep both
   as JSON files beside the tests.
2. Migrate the specs, pack the template, and build with `--deterministic`.
3. Compare page maps and per-page text, document by document. The gate is **all of them**, not most.
4. Only then switch the brand repo's build script and delete the old code.

Parity failures cluster in four places, in order of likelihood:

- **Font registration order.** Register weights in the same order as the source; a different order
  can change which weight a string resolves to and therefore its metrics.
- **Asset paths.** The old renderer resolved paths from its own directory; the template resolves
  them through `ctx.asset()`. A missing backdrop will not fail — it will render an empty box and
  shift everything below it.
- **The toc derivation.** Check that the entries, their order, and their numbering
  (`00`, `01`…, `→`) come out the same, including whether notes are present.
- **Margins and the body box.** If the page map drifts by one page on long documents, the body
  budget is off by a few points. Compare `bodyTop + bodyBottom` against the old constants.

## The minimum viable port

From the reference system, honestly measured:

| Piece | Effort |
|---|---|
| tokens + fonts + the mark | half a day |
| the two page shells and six blocks (`p`, `h`, `list`, `check`, `callout`, `stats`) | a day |
| the layouts | a day |
| the schema, labels, one preset, the guide | half a day |

The two-pass measurement and the child-process CLI used to be another half day. They are the
engine's now, which is the point of the engine.

The remaining figure blocks are additive. Add each one the first time a magnet actually needs it —
which is the right time to add any of them, and the only way to be sure it carries an argument.
