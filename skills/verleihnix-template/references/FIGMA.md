# From Figma to a `.lm` template

A Figma file is a good source for **tokens, type scale, geometry and the mark**. It is a poor
source for layouts, and a misleading one for blocks. This file says which is which and how to pull
each part across.

Everything below assumes the Figma MCP server is connected. If it is not, ask the user to export
the same information: a token list, the type scale, the frame dimensions, the logo as SVG, and one
flattened PNG per page design.

`references/ASSETS.md` is the companion to this file and it governs every export below: which tools
you may use, and the rule that you take the highest fidelity the file can give you. Read it before
the first `download_assets` call, not after.

## What translates, and what does not

| In Figma | In the template | How |
|---|---|---|
| Colour variables / styles | `tokens.json` | `get_variable_defs` — direct |
| Text styles | the type scale in `lib.mjs` | direct, but **collapse to ~9 sizes** |
| Frame size | `page.size` in the manifest | direct (convert px → pt: 1 px = 0.75 pt at 96 dpi) |
| Frame padding | `page.margin`, `bodyTop`, `bodyBottom` | direct |
| Logo / mark | vector path data in `lib.mjs` | `download_assets` as SVG, then resolve clips |
| A page design | a **layout** | by hand — read below |
| A repeated content element | a **block** | by hand — read below |
| Auto-layout stacks | flexbox in the layout | roughly; react-pdf's flexbox is a subset |
| Effects, shadows, blurs, gradients | nothing | react-pdf has no filters; redesign with hairlines |
| Images in the design | `assets/` | only if they are real content; see "raster scarcity" |
| Every image, icon, vector and logo node | an entry in `inventory.json` | `get_metadata` first — step 6 |

## The pull

**1. Tokens.** `get_variable_defs` on the page or the component set gives the variable names and
values. Flatten them into `tokens.json` with the shape the scaffold uses:

```json
{ "color": { "ink": "#0E1116", "carbon": "#171B21", "lineDark": "#2A2F37",
             "steel": "#9AA3AD", "fog": "#E4E7EB", "white": "#FFFFFF",
             "accent": "#2F5BEA",
             "paper": "#FFFFFF", "paperInk": "#0E1116", "line": "#DCE0E5", "muted": "#6B7280" },
  "font":  { "sans": "Acme Sans", "sansBold": "Acme Sans", "mono": "Acme Mono", "monoBold": "Acme Mono" } }
```

Brands usually have far more colours in Figma than a document needs. Resist carrying them all
across. The set above is the working minimum: core neutrals, a hairline, two muted greys, white,
**one** accent, and a light "paper" mirror for interior pages. If you carry twelve accents into a
template, every magnet built on it will look like twelve different documents.

**2. Type scale.** `get_design_context` on a text-heavy frame gives sizes, weights, line heights and
letter spacing. Collapse the result to about nine sizes — cover title, h1, h2, lede, body, small,
label, meta. Keep the *ratios*, not the pixel values, and convert to points.

Note the tracking on labels: small uppercase mono with `letterSpacing` around `size * 0.14` is the
"engineered label" idiom that carries a technical brand further than the logo does. If the Figma
file has it, keep the exact multiplier.

**3. Geometry.** Read the frame's width, height and padding. Convert px to pt (`pt = px * 0.75`) and
round to two decimals. A4 is `595.28 × 841.89`; Letter is `612 × 792`. If the designer worked at
`1240 × 1754` (A4 at 150 dpi) or `2480 × 3508` (300 dpi), divide accordingly rather than trusting
the raw numbers.

Then decide `bodyTop` and `bodyBottom`: the vertical space the running header and footer reserve.
The body budget the engine publishes is `h - bodyTop - bodyBottom`, and it is the number every
author will quote at you. Get it right before anyone writes a page.

**4. The mark.** `download_assets` the logo as **SVG** — never a PNG of a vector, and never a
screenshot; a bitmapped mark cannot be recovered and will not survive at 22 pt. Run it through
`svgo`, then **resolve any clip paths into explicit polygons** before turning it into
`<Path d="…">` — PDF renderers have uneven `clip-path` support and a mark that renders in a browser
can come out wrong in a PDF. Test it early: render a one-page document with nothing but the mark at
22 pt and at 60 pt and look at the result at `--dpi 200`.

**5. Screenshots of the page designs.** `get_screenshot` each page frame and keep the PNGs beside
you while you build the layouts. They are the acceptance criteria. They do not go in the package,
and they are never the source of a shipped asset.

**6. Everything else that is art.** Before you pull anything, `get_metadata` the frame set and write
down *every* image, icon, vector and logo node in it — in `inventory.json`, beside `template.json`.
`source` is `figma:<fileKey>`; each node is an entry with its node id, a name, its kind and where it
is used. Pull from that list, and close every entry one of two ways: `file`, the path it became
(`assets/…`, or `template/lib.mjs` for the mark), or `omitted` and the reason you left it behind.
`vx lm template check` holds you to the list both ways — an entry with neither, or with a file that
is not on disk, is an error and `pack` refuses it (`LM-E113`, `LM-E114`); a file under `assets/`
that no entry names is a warning (`LM-W015`). The failure this prevents is the quiet one: a template
built around the three assets somebody happened to notice. `references/ASSETS.md` has the pass in
full, with the export settings per kind.

## Why a page design is not a layout

A Figma frame is a fixed arrangement of fixed content. A layout is a **function of content whose
length is unknown**. The section page you see in Figma has four paragraphs and one figure; the
layout you write must hold two paragraphs and three figures, or nine paragraphs and none, and it
must fail loudly rather than quietly when the content does not fit.

So read a page design for its *chrome* — the header band, the kicker, the title block, the rule
under the lede, the footer — and build that faithfully. Then let the body be a flowing stack of
blocks with the budget the geometry gives you. Do not reproduce the designer's specific paragraph
lengths in the layout, and do not add fixed heights: a fixed height is how you get a page that
silently clips.

## Why a design element is not always a block

A block earns its place by carrying an **argument**, not by appearing twice in a design. Before
adding one, ask: if this were deleted, would the page lose a point it was making? If not, it is
decoration.

The block that is almost always worth building is the one that draws **what the product emits** —
a report, a table row, a chart, a diff, a receipt — in the document's own hairlines and mono
labels. It reads as part of the argument, sits at the document's type scale, adds no megabytes, and
does not age. A screenshot does the opposite of all four.

## Raster scarcity

Import as little bitmap as you can. A working rule:

- **One image block** (a statement over a photographic backdrop), used at most once or
  twice per document, sourced from a JPEG no wider than 1200 px. Export it from Figma at the
  *largest* scale offered and downsample to that width once, with sharp — scarcity is about what
  ships, never about what you pull.
- **One portrait** on the closing page, **pre-masked to a disc** — the renderer cannot clip a
  raster, so a square photo will render square no matter what the design says.
- Everything else is vector or type.

That is what keeps a 16-page magnet under a megabyte. A template that carries 8 MB of backdrops
will produce magnets nobody can attach to an email.

## After the pull

Run the loop from the main skill:

```bash
vx lm template check templates/<customer>/<name>
```

and compare a built preset page against the Figma screenshot side by side:

```bash
vx lm pack templates/<customer>/<name>
vx lm init /tmp/ws --template dist/<customer>-<name>-1.0.0.lm
cd /tmp/ws && vx lm new probe --preset <id> && vx lm build probe && vx lm preview probe --sheet
```

The contact sheet is the fastest way to see that a page shell drifted. Look at it before you look
at anything else — and then look at the detail, which a thumbnail cannot show you:

```bash
vx lm preview probe --pages 1,4,16 --dpi 200
```

Hairline weights, corner radii, label tracking, icon stroke widths and the mark at its smallest
size are all decided at this zoom, and all of them are what make a document read as generated when
they are half a point off.

## What to ask the designer

Three questions save a day each:

1. **Which of these colours may an accent ever be?** (You want one answer, not five.)
2. **What does the running footer say, and in every language you ship?** (It is a label, and a
   missed label is a localisation bug.)
3. **What does the product emit that we could draw?** (This is the figure block that makes the
   document worth paying for.)
