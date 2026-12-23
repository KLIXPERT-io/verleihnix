---
name: verleihnix
description: Drive the `vx` CLI (verleihnix) — the render engine for lead magnets. Use when working in a directory with a `vx.config.json`, a `content/*.json` data file or a `.lm` template package; when asked to build, check, preview or validate a lead magnet; when asked which templates or brands exist, or to store or share one on this machine (`vx list`, `vx store`); when asked to update `vx` itself; when a `LM-E…` / `LM-W…` diagnostic needs interpreting; or when wiring `vx` into an agent as tools. For authoring a specific brand's magnet, load that template's own installed skill as well — it carries the brand's vocabulary and editorial rules.
---

# Driving `vx`

`vx` renders lead magnets. A brand ships one `.lm` **template package**; an author supplies the
**copy**; someone distributes that copy into one **JSON data file** per magnet; `vx` validates it
against the template and renders the PDF, reporting per page what landed where.

Three rules frame everything below:

- **The engine makes no model calls and no network calls.** It runs offline. Nothing it does
  depends on a provider being up. The two commands that do go online are at the end of this file.
- **The engine never writes copy, and neither do you.** You place the author's text. The only
  fields you may author yourself are the ones the template's schema marks `derived` — kickers,
  short contents titles, contents entries. `vx lm check --source` proves it.
- **A data file is data.** It is never executed, it can never define a layout, and it can never set
  a colour, a size or a margin. If it needs a visual idea the vocabulary lacks, that is a template
  change — ask the template coder.

## Orientation: where am I?

```bash
vx list --json            # every template and brand on this machine: title, customer, purpose, and the `ref` to use
vx store <path>           # put a template or a brand in that shared folder — see "The shared folder" below
vx doctor --json          # node, renderer, poppler, workspace, template resolution, skill freshness, resolved roots (package assets/fonts, workspace content/out/assets)
vx lm list                # every data file in this workspace, and whether its PDF is current
vx lm inspect acme/guide  # a package's layouts, blocks, locales, presets, by name or by file — without unpacking it
vx lm vocab --json        # the data file's envelope, then the layouts and blocks with props, constraints and "use when"
vx lm vocab envelope      # only the envelope: template, locale, slug, meta, labels, sources[], pages[] — no workspace needed
vx lm explain LM-E003     # what triggers a code, what the engine checks, what fixes it — no workspace needed
vx skills install --check # are these skills the ones this vx carries? `vx skills install` updates them
vx update --check         # is there a newer vx? needs the network — see "Updating vx" below
```

If `vx doctor` says no workspace was found, there is no `vx.config.json` above you. Either `cd` to
the right directory, or start one where you are:

```bash
vx list                                             # 1. choose by customer and purpose
vx lm new garden-checklist --template acme/guide      # 2. creates the workspace here, then the data file
```

Choose with `vx list`, never from a file name: `customer` says whose template it is, `purpose` when to
pick it. Two that fit, or none, is a question for the user.

## The shared folder: store once, use anywhere

Templates and brands live in one folder per machine, `~/.local/share/verleihnix` (`$VX_STORE_DIR`
moves it), and it is the first place vx looks for a name like `acme/guide@^1` or `acme@^1`. Make a
package in any folder, store it, and every other folder can use it by name:

```bash
vx store templates/acme/guide          # a source directory: checked, packed, stored
vx store brands/acme                   # a brand, the same way
vx store dist/acme-guide-1.0.0.lm      # or a file that is already packed (.lm or .brand)
vx store                               # the directory you are in
vx list acme                           # confirm it is there, and how it describes itself
```

- **Store when the user asks for it, or says yes.** It changes what every workspace on this machine
  resolves to, not only this one. Storing the same version again replaces it.
- **Fill in what it reports as missing.** `vx store` names a missing `purpose` or `description`. Write
  them in `template.json` or `brand.json` and store again: they are all the next person has to choose by.
- **`LM-E105` or `BR-E009`** means the source removed something the stored version had. Raise the major
  version; `--allow-breaking` is the user's decision.
- **`LM-W020` or `BR-W009`** means a nearby package is newer than the stored one, or differs from it,
  and was not used. Offer to `vx store` it; to use it only here, name the file itself.

## The authoring loop

This is the whole job. Do not skip step 6.

```bash
# 1. scaffold from a preset, recording the source text so fidelity is checked automatically
vx lm new spring-garden-checklist --preset framework-guide --source content/garden.md
#    (--from-preset instead of --preset copies the preset verbatim — real copy, builds clean —
#     which is how you see the whole vocabulary rendered before writing a word)

# 2. distribute the source into content/spring-garden-checklist.json  (you, by editing the file)

# 3. validate — schema, structure, and that every string came from the source
vx lm check content/spring-garden-checklist.json --json

# 4. render, and read the page map
vx lm build spring-garden-checklist --json

# 5. fix any overflow, rebuild.  Repeat 3–5 until exit 0.

# 6. LOOK AT THE PAGES.  A build is not finished until you have.
vx lm preview spring-garden-checklist --sheet
```

**Step 6 is not optional.** The contact sheet is one image of every page in reading order. It is
the only thing that catches a blank page, a figure that drifted, or a section that is technically
within budget and visually empty. If you are a vision-capable agent, open the sheet image. If you
are not, say so and hand it to a person.

## Reading the diagnostics

Every diagnostic carries `code`, `severity`, `path` (a JSON pointer into the data file), `message`
and `hint`. **The hint is the instruction.** It is written to be executed against the data file
without reading any template code. When the hint is not enough, `vx lm explain <code>` prints the
long form — what triggers it, what the engine actually checks (which command, which pass, which
field), and what fixes it — so you never need the engine's source to understand a code.

```
error  LM-E004  /pages/9   page entry 10 ("section-07", layout "section") spans 2 physical pages (body budget 675.89 pt)
                hint: Cut copy, set dense: true on a check block, or move one figure block to a neighbouring page.
```

The codes worth knowing by heart:

| Code | What happened | What to do |
|---|---|---|
| `LM-E001` | unknown block type | the hint lists the template's blocks; pick one |
| `LM-E002` | schema violation | the hint names the field and the allowed range |
| `LM-E004` | a single-page entry spilled onto two pages | move a block, split the entry, `dense: true`, or cut |
| `LM-E006` | a string in the data file is missing from the rendered PDF | a glyph the font lacks — tell the template coder |
| `LM-E009` | template major version mismatch | `vx lm inspect --changes` then update the file or pin the old package |
| `LM-E011` / `LM-E012` | duplicate page id / unknown layout | rename; pick a listed layout |
| `LM-W001` | a non-splitting block is last on the page | move it up — it will otherwise cause a blank page |
| `LM-W005` | placeholder `TODO` text | replace it before `--strict` |
| `LM-W006` | copy that is not in the source | restore the source sentence, or get the reviewer to approve the change |
| `LM-W007` | a source paragraph you never placed | place it, or record why in `notes` |
| `LM-X001` | no rasteriser for `preview` | install poppler-utils, or `--renderer pdfjs` |

## Fixing overflow

`LM-E004` is the diagnostic you will meet most. The build still writes the PDF so you can look at
it, but the exit code is 1. Four moves, in order of preference:

1. **Move** a block to a neighbouring page that has room. Cheapest, changes no words.
2. **Split** the entry into two pages with the same kicker — only where the layout's
   `capabilities.split` allows it.
3. **`dense: true`** on a block that supports it (usually a checklist).
4. **Condense the copy.** Last resort: it changes the author's words, it will trip `LM-W006`, and it
   needs the reviewer's approval. Never do it silently.

The report names the entry, its layout, and the body budget in points, so you always know how much
has to go.

## A magnet's own imagery

The package carries the brand's images (portraits, backdrops). A *magnet's* images — a case study's
photographs, a customer's logo — go in the workspace's `assets/` directory and are named by their
path under it (`"photo": "cases/plant.jpg"`). `ctx.asset()` looks in the package first, then here;
`vx doctor` prints both roots. A `TODO` left in an image field is `LM-E003`, not a placeholder
warning.

Two rules when you prepare one:

- **Take it at the highest fidelity the source will give**, vector (SVG) whenever the thing is
  drawn, then downsample **once** to about twice the width it is placed at — a 595 pt full-bleed
  backdrop ships at ≤ 1200 px, a portrait at ≤ 600 px square and pre-masked to a disc, because the
  renderer cannot clip a raster. Never upscale, never re-encode a JPEG twice.
- **Use the tools this project standardises on and no others**: `sharp` for every raster operation
  (resize, crop, convert, composite, mask, strip metadata), `svgo` for SVG, poppler (`pdfimages`,
  `pdfinfo`, `pdftoppm`) for anything PDF. Not ImageMagick, not Pillow, not Ghostscript, not a
  headless browser. The list is closed because it is the list the compute image installs; if a job
  is not covered by it, say so and ask rather than installing something.

The full version of both rules, with the sizes and the sharp recipes, is in the template skill's
`references/ASSETS.md`. Then look at the page the image landed on at full size —
`vx lm preview <slug> --pages <n> --dpi 200` — not at the thumbnail on the contact sheet.

## `--json`, exit codes, and the shapes

Every command takes `--json` and then prints **exactly one JSON document to stdout**; human logs go
to stderr. This is the contract to build tools on.

```
0  success
1  validation or build error
2  usage error (bad flag, unknown command)
3  environment error (missing tool, wrong Node)
```

```jsonc
// every --json response
{ "schemaVersion": 1, "command": "lm build", "ok": true, "exitCode": 0,
  "…command-specific keys…": null,
  "diagnostics": [ { "code": "…", "severity": "…", "path": "…", "message": "…", "hint": "…" } ] }
```

Each build also writes `out/<slug>.report.json` (`reportVersion: 1`) next to the PDF:

```jsonc
{ "reportVersion": 1, "slug": "…", "template": { "name": "…", "version": "…" },
  "page": { "size": "A4", "w": 595.28, "h": 841.89 },
  "total": 16,
  "entries":  [ { "id": "section-07", "layout": "section", "start": 10, "end": 11 } ],
  "toc":      [ { "id": "section-01", "title": "…", "page": 4 } ],
  "overflow": [ { "id": "section-07", "layout": "section", "pages": [10, 11], "budgetPt": 675.89 } ],
  "diagnostics": [], "pdf": { "file": "…", "bytes": 594815, "sha256": "…" },
  "timings": { "measureMs": 900, "renderMs": 1100 }, "builtAt": "…" }
```

## Flags that matter

| Flag | On | Effect |
|---|---|---|
| `--strict` | `check`, `build` | promotes `LM-W003`, `LM-W005`, `LM-W006` to errors. Use before sign-off. |
| `--source <file>` | `check` | proves every string came from the author's text (also automatic when the data file has a `source` field) |
| `--verify` | `build` | extracts the rendered text and asserts every string survived. Catches silent glyph loss. |
| `--deterministic` | `build` | fixes dates and the document id, so two builds are byte-identical. For golden tests. |
| `--allow-overflow` | `build` | writes the PDF and exits 0 despite a spill. Expect to justify it. |
| `--jobs N` | `build --all` | N children at once |
| `--sheet` | `preview` | the contact sheet — the thing you must look at |
| `--pair <a> <b>` | `check` | two locale editions must match page for page |

## Working on the template instead of a magnet

```bash
vx lm template new <customer>/<name> --page A4      # scaffold a working template
vx lm template check templates/<customer>/<name>    # the fast validation loop
vx lm pack templates/<customer>/<name>              # the gate: builds every preset first
vx store templates/<customer>/<name>                # the same gate, into the shared folder
vx lm inspect --changes old.lm new.lm               # what a version bump actually changed
```

That is a different job with its own skill: load **`verleihnix-template`** before touching anything
under `templates/`.

## The brand behind the template

A template may name a **brand package** (`.brand`): the brand's colours, fonts, logos, voice and
messaging in one file. `vx lm inspect <file.lm>` shows which brand and version a package carries.
The voice is useful context before you place an author's copy — never a licence to rewrite it:

```bash
vx brand inspect acme@^1 --get voice.en.voice.rules   # how the brand writes
vx brand inspect acme@^1 --get voice.en.voice.avoid   # the words it never uses
vx list --kind brand                                  # every brand in the shared folder, and what it is for
```

Creating or changing a brand is its own job: load **`verleihnix-brand`**.

## Wiring `vx` into an agent

One typed tool per `--json` command, executed in a sandbox. The shapes are stable within a major
version, so the tool's output schema mirrors the `schemaVersion: 1` envelope directly.

- `lm_new`, `lm_check`, `lm_build`, `lm_preview` → run the matching command, parse the single JSON
  document, return it typed. Exit codes 0 and 1 are **results**, not failures; 2 and 3 throw.
- `lm_build` should lead its model-facing output with `overflow[]` and the diagnostics — that is
  what the next turn has to act on.
- `lm_preview --sheet` should return the contact sheet **as an image part**, so the "look at the
  sheet" rule is enforced by the tool result rather than by an instruction the model can skip.
- Nothing about the engine needs network access. Deny egress in the sandbox after bootstrap; if a
  template or a data file could exfiltrate, the sandbox is misconfigured, not the engine.

## Updating vx

`vx update` replaces the single binary with the newest GitHub release and refreshes the agent skills
vx installed. It checks the download before it swaps it in, so a failure leaves the old vx in place.

- **Run it when the user asks for it, or says yes.** It changes vx for every workspace on this
  machine, and a new version may render a page differently. Never run it in the middle of a magnet.
- `vx update --check --json` installs nothing: `status` is `current`, `available` (exit 1) or `ahead`.
  Offer the update when a command or flag from these skills is missing in the installed vx.
- Afterwards, rebuild and look at the pages of whatever is about to ship. `vx update --to <version>`
  goes back.
- Exit 3 says what is missing: the network, a directory this user may write to, or a vx that is not
  the single binary (a checkout is updated with `git pull`).
- No vx on the machine, or 0.2.0 and older, which have no `vx update`: with the user's yes, run
  `curl -fsSL https://raw.githubusercontent.com/KLIXPERT-io/verleihnix/main/install.sh | sh`. There is
  no npm package: never install anything called `verleihnix` from npm.

## The one command that calls a model

`vx lm review` scores each page against the template's editorial rules using a decision model. It
needs the network, an optional dependency and an API key, its findings are **advisory**, and it
cannot change another command's exit code. `check`, `build` and
`pack` never call it. If it is unavailable, say so and continue — it is not a gate.
