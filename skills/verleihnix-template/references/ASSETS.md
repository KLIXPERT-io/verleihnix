# Assets: pulling them in, and the tools you may use

Two things go wrong when an agent prepares a brand's imagery, and both went wrong on the second
end-to-end run:

1. **Assets were left behind or downgraded.** The design had more art in it than the agent noticed,
   and what it did take, it took at whatever size the first export happened to give — a mark
   rasterised to a PNG, a backdrop pulled at screen resolution. You cannot recover detail later. A
   bitmap of a logo is a bitmap forever.
2. **A different tool per operation.** ImageMagick here, Python and Pillow there, poppler for a
   third thing. Each one resamples differently and each one is another package that has to exist on
   the machine that runs this. A job that silently depends on whatever happened to be installed is
   a job that breaks on the next machine.

So: one closed list of tools, and one rule about fidelity. Both are below.

## The toolchain, and it is closed

These are the only tools you may reach for. They are the ones the compute image installs; anything
else is, at best, not there.

| The job | The tool | How |
|---|---|---|
| Pull a vector out of Figma | Figma MCP `download_assets` | ask for **SVG** |
| Pull a raster out of Figma | Figma MCP `download_assets` | ask for **PNG at the largest scale offered** (`3x`/`4x`) |
| See a frame to build against | Figma MCP `get_screenshot` | reference only — never a shipped asset |
| Clean an SVG before you read its paths | **svgo** | `npx svgo in.svg -o out.svg --pretty` |
| Resize, crop, convert, composite, mask, strip metadata | **sharp** (Node) | recipes below |
| Read an image's real dimensions and colour space | **sharp** | `sharp(f).metadata()` |
| Rasterise a PDF page | **poppler** `pdftoppm` | but for your own builds use `vx lm preview` |
| Get the images back out of a PDF | **poppler** `pdfimages -list`, `pdfimages -png` | when the brand ships a PDF, not a Figma file |
| Read a PDF's page geometry | **poppler** `pdfinfo` | converting a designer's PDF to `page.size` |
| Get the text out of a PDF | **poppler** `pdftotext` | but prefer `vx lm build --verify` |

**Do not use** ImageMagick or GraphicsMagick (`magick`, `convert`, `identify`), Python with Pillow,
Ghostscript, Inkscape, `rsvg-convert`, a headless browser, or an online converter. Not because they
are bad — because every one of them is a second way to do a job that already has a first way, and
the image this runs on installs sharp, svgo and poppler, and nothing else.

If a job is not on this list, **say so and ask**. Do not solve it by installing something.

`vx doctor` reports which of these are present on this machine. Run it before the asset pass, not
after; a missing tool is a five-second fix at the start and a rebuild at the end.

poppler and svgo are things you call from a shell; sharp is a Node module you script. None of them
is an engine dependency — the engine itself never touches an image. They are tools on the authoring
machine, the way `git` is.

## Fidelity: take the biggest thing the source will give you

The rule, and it has no exceptions:

> **Pull every asset at the highest fidelity the source can produce. Vector if a vector exists.
> Downsample once, at the end, to the size it will actually render at.**

- **Anything drawn** — the mark, icons, rules, badges, diagrams — is **SVG**. If Figma will export
  it as SVG, it is vector, and exporting it as PNG is a mistake you cannot walk back. A mark that
  arrives as a bitmap has to be re-pulled; it will not be redrawn well by hand and it will not
  survive at 22 pt.
- **Anything photographic** comes at the largest scale on offer (`4x` if the export menu has it),
  and is downsampled by you, once, with sharp. Never upscale. Never re-encode a JPEG twice — go
  from the original export to the shipping file in one step.
- **Never screenshot to obtain an asset.** `get_screenshot` is how you check your work against the
  design, not how you acquire the art. A screenshot carries the design's background, the wrong
  colour profile, and none of the alpha.

## Take all of them

The second failure mode is quieter than the first: the agent takes the three assets it noticed and
builds a template around them. Work from a list, not from memory. The list is a file,
`inventory.json`, beside `template.json`:

```json
{ "source": "figma:AbC123xyz",
  "assets": [
    { "id": "12:345", "name": "Cover photo", "kind": "raster", "usedIn": "cover",
      "file": "assets/backdrops/cover.jpg" },
    { "id": "12:301", "name": "Logo", "kind": "logo", "usedIn": "cover, running header",
      "file": "template/lib.mjs" },
    { "id": "12:377", "name": "Hero glow", "kind": "vector",
      "omitted": "a blur react-pdf cannot draw; the cover uses a hairline instead" }
  ] }
```

1. `get_metadata` the frame set first and **write an entry for every image, vector, icon and logo
   node** — node id, name, kind (`raster`, `photo`, `vector`, `logo`, `icon`, `font`, `other`),
   where it is used. `source` says where the design lives: `figma:<fileKey>`, or the path of the
   renderer you are porting. That list is the job.
2. Pull them in one pass, into `templates/<customer>/<name>/assets/`, in the directory shape the
   manifest will name (`assets/backdrops/…`, `assets/people/…`, `assets/marks/…`).
3. Tick each one off: `file` is the path it became, relative to the template directory —
   `assets/backdrops/…`, not the `backdrops/…` that `ctx.asset()` takes; `template/lib.mjs` for a
   mark or an icon redrawn as path data.
4. What you deliberately did *not* take — decoration, an effect react-pdf cannot draw, a screenshot
   of the product, the 4x original you downsampled — gets `omitted` and the reason, in a sentence a
   reviewer can check. "Not taken" is a decision you record, not an omission you leave for someone
   to find.

`vx lm template check` holds the template to the list in both directions, and `pack` runs the same
check:

| What | Code |
|---|---|
| no `inventory.json` | `LM-W014` |
| an entry with neither `file` nor `omitted`, with both, or with an empty reason | `LM-E113` |
| an entry whose `file` is not a file inside the template directory | `LM-E114` |
| a file under the assets root that no entry names (README.md, notes, dotfiles aside) | `LM-W015` |

The errors stop `pack`; the warnings are errors under `template check --strict`. Fonts may be listed
(`"kind": "font"`) but are not required: only the assets root is scanned, and the manifest's
`fonts[]` already accounts for the font files. The inventory is never packed — it records the port,
and an author never needs it. `templates/acme/guide/inventory.json` is a worked example.

A brand's imagery lives in the **package's** `assets/`; a particular magnet's imagery (a case
study's photographs, a customer's logo) lives in the **workspace's** `assets/`. Never put a magnet's
picture in the package.

## Sizes, and the arithmetic

The document is measured in points. An image placed `W` pt wide needs about `W × 2` px to look
sharp on a screen and in print; more than that is bytes nobody sees.

| What | Ships as | Long edge | Because |
|---|---|---|---|
| The mark, icons, any drawn figure | SVG → path data in `lib.mjs` | — | resolution-free, no megabytes, no ageing |
| A full-bleed backdrop (A4 is 595 pt) | JPEG, quality ~82 | **≤ 1200 px** | ~145 dpi over the trim; beyond it the file grows and the page does not improve |
| A portrait on the closing page | PNG, **pre-masked to a disc** | **≤ 600 px** | the renderer cannot clip a raster — a square photo renders square |
| An inline figure that must be a raster | PNG | 2 × its placed width in pt | anything more is dead weight |

A 16-page magnet stays under a megabyte if you hold these. A template that carries 8 MB of
backdrops produces magnets nobody can attach to an email.

## The sharp recipes

Four operations cover essentially all of it. Keep them as scripts you run, not as one-liners you
improvise:

```js
// scripts/asset.mjs — run with `node scripts/asset.mjs`
import sharp from "sharp";

// 1. what have I actually got?  (before anything else)
console.log(await sharp("export@4x.png").metadata());   // width, height, format, space, hasAlpha

// 2. backdrop: one downsample, one encode
await sharp("export@4x.png")
  .resize({ width: 1200, withoutEnlargement: true })     // never upscale
  .jpeg({ quality: 82, mozjpeg: true })
  .toFile("assets/backdrops/cover.jpg");

// 3. portrait, pre-masked to a disc (the renderer cannot do this)
const size = 600;
const disc = Buffer.from(
  `<svg width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}"/></svg>`,
);
await sharp("portrait@4x.jpg")
  .resize(size, size, { fit: "cover" })
  .composite([{ input: disc, blend: "dest-in" }])        // dest-in keeps what the circle covers
  .png()
  .toFile("assets/people/name-circle.png");

// 4. a photograph straight off a camera: apply its EXIF orientation, then re-encode.
//    sharp drops metadata unless you ask to keep it, so this also strips EXIF.
await sharp("in.jpg").rotate().jpeg({ quality: 82, mozjpeg: true }).toFile("out.jpg");
```

`sharp` reads SVG too, which is how you check that a mark renders the way you think it does before
you convert it to `<Path d="…">`.

## The mark, specifically

`download_assets` it as SVG, run it through `svgo`, then read the path data out by hand. Two things
bite:

- **Resolve clip paths into explicit polygons.** PDF renderers have uneven `clip-path` support; a
  mark that is right in a browser can come out wrong in a PDF.
- **Test it at both ends of its range.** Render a one-page document with nothing but the mark at
  22 pt and at 60 pt and look at the result at `--dpi 200`. Hairlines that vanish and corners that
  fill in only show up at the small size.

## Look at the detail, not at the thumbnail

The contact sheet catches a page that drifted. It will not catch a 0.25 pt hairline that rendered at
1 pt, a corner radius that is off by half a point, a mono label whose tracking is wrong, or an icon
whose strokes thickened when someone scaled it. Those are exactly the things that make a document
read as "generated".

So after the sheet, look at pages at full size:

```bash
vx lm preview <slug> --pages 1,4,16 --dpi 200
```

and compare each against the Figma frame at 1:1 — the header band, the rule under the lede, the
footer, the label tracking, the mark. Check **each asset** once at full size: the right file, the
right crop, alpha where there should be alpha, no halo from a bad mask, no JPEG mush in a flat
area. If you are not vision-capable, say so and hand the images to a person; do not sign off on
a page you have not seen.

## Before `vx lm pack`

- `vx lm template check` raises nothing about the inventory: every entry is a file on disk or a
  recorded reason, and every file under `assets/` is on the list.
- Nothing drawn ships as a bitmap.
- Nothing was upscaled, and nothing is bigger than the table above allows.
- The portrait is pre-masked; the backdrop is one encode from its original.
- `du -sh assets/` is a number you would defend.
- You have looked at every asset rendered at `--dpi 200`.
