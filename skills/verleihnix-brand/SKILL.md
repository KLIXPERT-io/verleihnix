---
name: verleihnix-brand
description: Create, check, preview and publish a verleihnix brand package (a .brand file) — a brand's colours, themes, fonts, type scale, logos, voice, messaging, claims and proof compiled into one file that vx templates embed and websites export. Use when someone asks to put a brand into vx, turn a brand-identity kit into a brand package, preview a brand sheet, change a brand's colours, fonts, taglines or claims, use a brand in a lead-magnet template, or export a brand's tokens, fonts and logos for a website. Not for designing an identity from nothing (that is the brand-identity skill, which this one imports from) and not for building template layouts (that is verleihnix-template).
---

# Building a verleihnix brand package

A brand package is one file, `<name>-<version>.brand`, that holds everything a brand looks
and sounds like: colours with their jobs, light and dark themes, contrast pairs, fonts as static
faces, a type scale, logos as vector art for every ground, the voice, the messaging (positioning,
taglines, claims, audiences, proof) and the brand's own documents. It replaces the brand folder
that used to be copied into every project.

```
brand source (brands/acme/)  --vx store-->  acme-1.0.0.brand in the machine's shared folder
                                                       |
                  template.json "brand": "acme@^1" ----+---> embedded in the .lm at pack time
                  vx brand export acme@^1 -------------+---> tokens.css, tokens.json, fonts, logos
                  vx brand inspect acme@^1 --get … ----+---> one value, for an agent or a script
```

A template that names a brand gets it as `ctx.brand` and never hard-codes a colour again. The
packed `.lm` carries the brand inside it, so a magnet builds with no shared folder and no brand folder
anywhere — and with the version it was packed with until the template is packed again.

## Where the brand comes from

Pick the first that applies. Ask the user only if none does.

1. **A kit from the brand-identity skill** (a folder with `tokens.js`, `VOICE.md`, `logo/`,
   `fonts/`). Import it — this is the fast, lossless path:
   ```bash
   vx brand new acme --from-kit ../acme-brand
   ```
   Colours keep their groups and jobs from the comments in `tokens.js`, themes and contrast
   pairs come across, variable fonts are cut into the static weights the type scale uses, every
   logo becomes an entry with its ground, and `VOICE.md` (plus `VOICE.<code>.md` per extra
   locale) becomes `voice/<code>.json`. `BRANDBOOK.md`, `NAMING.md` and `DESIGN.md` ride along
   under `docs/`.
2. **An existing brand without a kit** (a live site, a PDF brand book, logo files). Run the
   **brand-identity** skill in its rebuild mode first to get a kit, then import it as in 1. Do not
   transcribe colours or claims by hand into a brand package: the kit is where they get checked.
3. **Nothing yet, or a quick start.** Scaffold and fill it in:
   ```bash
   vx brand new acme --locale en,de
   ```
   Every value the scaffold cannot know is a `[bracketed placeholder]`. `vx brand check`
   reports them (BR-W001) and `--strict` refuses them.

Never import a client's kit into this repository's fixtures or commit it here. A brand source
lives in the project that owns the brand (`brands/<name>/`); this repo only holds the engine.

## The loop

```bash
vx brand check brands/acme              # after every edit: sub-second
vx brand fonts brands/acme              # once per new variable font (import does it for you)
vx brand preview brands/acme            # the brand sheet — look at it
vx store brands/acme                    # the gate: packs it into the shared folder, for every project here
vx brand pack brands/acme               # the same gate, but a file: dist/acme-<v>.brand to send or commit
```

**Look at the brand sheet.** `vx brand preview` renders a landscape PDF and
`out/brands/<name>/<name>-brand-sheet.png` (every page on one image): cover, logos on their
grounds, colours by group, the themes with their contrast table, the type scale set in the brand's
own faces, the voice, the voice in practice, messaging, and claims with proof. Read the PNG. It is
the only thing that catches a logo drawn on the wrong ground, a face that falls back to a
built-in one, or a glyph a font lacks (a box or a wrong letter). A source directory previews even
while it still has errors, so preview early.

`vx brand pack` runs the same check and refuses errors. With `--strict` it also refuses
placeholders, missing glyphs and unsourced proof — pack with `--strict` before a brand goes to a
client.

## What the check holds a brand to

| Code | Meaning | Usual fix |
|---|---|---|
| BR-E001 | brand.json, tokens.json or a voice file does not validate | the pointer names the field |
| BR-E002 | a file brand.json lists is missing | fix the path, or add the file |
| BR-E003 | a theme role, contrast pair or type style names something that does not exist | name a colour of tokens.json, or write the value |
| BR-E004 | a text/ground pair is below its minimum | darken the text colour; never lower the minimum to pass |
| BR-E005 | a font file is not a font | re-export it as TTF/OTF |
| BR-E006 | a type role names a family no face carries | add the face, or point the role at a family the brand has |
| BR-E007 | a logo the PDF renderer cannot draw (live text, raster, mask, filter, script) | outline text into paths; redraw rasters as vectors |
| BR-E008 | two entries share an id, or not exactly one default locale | rename; set one `default: true` |
| BR-E009 | something a template reads was removed without a major bump | bump the major, restore it, or `--allow-breaking` while nothing depends on it |
| BR-E010 | a brand reference does not resolve | `vx store` it, or widen the range |
| BR-E011 | a .brand file is unreadable or was changed after packing | pack it again |
| BR-W001 | placeholder left (strict) | write the real value |
| BR-W002 | variable font listed directly | `vx brand fonts <dir>` cuts static weights |
| BR-W003 | a face lacks characters the brand's own text uses (strict) | a face with the glyphs, or change the copy |
| BR-W004 | font without its licence file | add `license` next to the face |
| BR-W005 | a built-in PDF face (Helvetica, Times, Courier) stands in | add the brand's real fonts |
| BR-W006 | two locales' voice files differ in shape | the locales must say the same things |
| BR-W007 | proof point marked confirmed without a source (strict) | name the source, or mark it a target |
| BR-W008 | no logo for a ground the themes use | add the dark (or light) version |
| BR-W009 | the shared folder's brand was used, and a nearby one is newer or differs | `vx store` the nearby file, or delete it |

`vx lm explain br-e4` prints what triggers a code, what the engine checks, and the fix.

## Rules that are not negotiable

- **Logos are vector paths.** No `<text>`, no embedded rasters, no masks or filters: the PDF
  renderer cannot draw them and the check refuses them (BR-E007). One file per ground the brand
  uses — `light`, `dark`, `current` (drawn in `currentColor`, recoloured by the template), or any
  named ground such as `green` with its `background` colour. Name them
  `logo/<slug>-<kind>[-<ground>].svg`.
- **Fonts are static faces.** The PDF renderer draws a variable font at its default instance
  only, whatever weight is asked for. List static files in brand.json; `vx brand fonts` cuts
  them from a variable file and records `cutFrom`, so the next run can cut more weights.
- **Type sizes are points.** A kit's pixel sizes are converted on import (1 px = 0.75 pt). The
  CSS export converts back (rem = pt / 12).
- **Every colour has a job.** `group` and `use` are what the brand sheet prints and what a
  template coder reads; a colour without a job is a colour nobody uses correctly.
- **Contrast pairs are measured, not declared.** Every theme implies text/bg, textMuted/bg and
  accentInk/accent; add every other pair the brand actually prints.
- **Proof has a source.** A claim with a number is a target until it has one; the brand sheet
  prints the status and what to write until it is confirmed.
- **Say what it is for.** `description` and `purpose` in brand.json are what `vx list` shows whoever
  has to choose: which products, markets or channels this brand is for, in one sentence.
- **Versions are semver and the check enforces it.** Removing a colour, theme role, font role,
  type style, logo, asset or locale is a major change (BR-E009). Adding is minor.

## Using a brand

**In a lead-magnet template.** Scaffold with the brand, or add `"brand": "acme@^1"` to an
existing `template.json`:
```bash
vx lm template new acme/guide --brand acme@^1
```
The scaffold's `lib.mjs` already maps `ctx.brand` onto its themes, faces and mark. The full
`ctx.brand` API is in the verleihnix-template skill (`references/CONTRACT.md`, section
`ctx.brand`). `vx lm template check` resolves the brand in its own step, and `vx lm pack`
embeds it under `_brand/`; `vx lm inspect` shows which version a package carries.

**On a website.** `vx brand export acme@^1 --out site/brand` writes `tokens.css` (custom
properties `--<prefix>-color-*`, `--<prefix>-<role>` per theme, `[data-theme]` and
`prefers-color-scheme`), `tokens.json`, `brand.json` (the compiled brand), `BRAND.md`, the
fonts with their `@font-face` rules, the logos and the docs. `--only css,fonts` writes less.

**When writing copy.** Read the voice before you write a line in the brand's name:
```bash
vx brand inspect acme@^1                                   # the whole brand, readable
vx brand inspect acme@^1 --get voice.en.voice.rules        # one value, as JSON
vx brand inspect acme@^1 --get voice.de.messaging.taglines.0.text
vx brand inspect acme@^1 --json                            # everything, for a tool
```

## Where vx looks for "acme@^1"

1. The shared folder, `~/.local/share/verleihnix` (`$VX_STORE_DIR` moves it), the same one templates
   live in. Its highest version in range wins.
2. Only when it has none: `dist/` of the directory that names it and of every parent up to the
   project root (a directory with `.git` or `vx.config.json`), then the workspace's
   `brand.packagesDir` in `vx.config.json`.

So a brand you changed reaches nobody until you `vx store` it; until then vx uses the stored one and
says `BR-W009`. `vx list` shows what is stored and what each brand is for, `vx brand list` everything
a reference can reach from here. A path (`brands/acme`, `dist/acme-1.2.0.brand`) works
anywhere a reference does. `vx.config.json`'s `brand.package` sets the workspace's default, so
`vx brand preview`, `inspect` and `export` need no argument there.

## Reference

- `references/SOURCE.md` — every field of brand.json, tokens.json and the voice files, and how a
  kit maps onto them.
- `schema/brand.schema.json` — the same, as JSON Schema (editor completion via `$schema`).
