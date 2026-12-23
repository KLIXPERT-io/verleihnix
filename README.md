```text
██╗   ██╗███████╗██████╗ ██╗     ███████╗██╗██╗  ██╗███╗   ██╗██╗██╗  ██╗
██║   ██║██╔════╝██╔══██╗██║     ██╔════╝██║██║  ██║████╗  ██║██║╚██╗██╔╝
██║   ██║█████╗  ██████╔╝██║     █████╗  ██║███████║██╔██╗ ██║██║ ╚███╔╝
╚██╗ ██╔╝██╔══╝  ██╔══██╗██║     ██╔══╝  ██║██╔══██║██║╚██╗██║██║ ██╔██╗
 ╚████╔╝ ███████╗██║  ██║███████╗███████╗██║██║  ██║██║ ╚████║██║██╔╝ ██╗
  ╚═══╝  ╚══════╝╚═╝  ╚═╝╚══════╝╚══════╝╚═╝╚═╝  ╚═╝╚═╝  ╚═══╝╚═╝╚═╝  ╚═╝
                                                  Lead magnets, rendered.
```

# verleihnix

A render engine for lead magnets. A brand ships one `.lm` template package (styles, page layouts,
blocks, fonts, labels, presets, an authoring guide). An author supplies the copy. An AI agent
distributes that copy into one JSON data file per magnet, and the `vx lm` CLI validates it against
the template and renders the PDF, reporting per page what landed where.

**The engine makes no model calls and no network calls. The agent never writes copy.**

```bash
curl -fsSL https://raw.githubusercontent.com/KLIXPERT-io/verleihnix/main/install.sh | sh
```

That installs `vx` on Linux (x64, arm64) into `~/.local/bin`; no Node needed. `vx update` keeps it
current. Details are under [Install](#install). There is no npm package: anything called `verleihnix`
on npm is not from us.

| Piece | Path | Role |
|---|---|---|
| **Engine** | this repo, binary `vx` | pack templates, check data files, build PDFs, emit the authoring skill |
| **Templates** | `templates/<customer>/<template>/` | a brand's identity as layouts and blocks; `acme/guide` is a made-up example |
| **Brands** | `.brand` packages, `vx brand` | a brand's colours, fonts, logos, voice and claims in one file that templates embed and websites export |
| **Skills** | `skills/` | how an agent drives the CLI, builds a template and makes a brand; `vx skills install` puts them in `~/.claude/skills` |
| **Icons** | `brand/` | vx's own wordmark and monogram, and the script that renders them |

---

## The three layers

| Layer | Owns | Never knows about |
|---|---|---|
| **Engine** (`vx`) | measuring, page maps, validation, overflow, PDF, reports | any brand |
| **Template** (`.lm`) | geometry, colour, type, layouts, blocks, labels, editorial rules | any particular magnet |
| **Data file** (`content/<slug>.json`) | the argument being made | points, colours, page breaks |

Nothing in a data file sets a colour, a font size, or a margin. A data file is data — it is never
executed and it cannot define a layout. If a magnet needs a visual idea the vocabulary lacks, that
is a template change with a version bump.

## The shared folder

Templates and brands live in one folder per machine, `~/.local/share/verleihnix`, and it is the
first place vx looks for a name. Store one once and every folder on the machine can use it.

```bash
vx store templates/acme/guide                  # a source directory: packed, checked, stored
vx store dist/acme-1.0.0.brand                 # or a packed .lm / .brand file; bare `vx store` takes this folder
vx list                                        # title, customer, purpose, and the line that uses each
vx list acme --json                            # the same for an agent, filtered
vx lm new garden-checklist --template acme/guide # a magnet in any folder, from the stored template
```

A name (`acme/guide@^1`, `acme@^1`) resolves to the shared folder's highest version in range. Only
when it has none do the workspace's `packagesDir` and nearby `dist/` directories count. When one of
those holds something newer, vx still uses the shared one and says so (`LM-W020`, `BR-W009`);
`vx store` the newer file to move everyone to it. A path to a file is always used as it is.
`VX_STORE_DIR` moves the folder, for example to a mount a team shares.

What `vx list` shows comes from `template.json` and `brand.json`: `displayName`, `customer`,
`purpose` (when to pick it, in one sentence) and `description`.

## Authoring a magnet

```bash
vx lm init --template acme/guide                 # once per workspace; installs the skill
vx lm new garden-checklist --preset framework-guide --source content/garden.md
#   … distribute the source text into content/garden-checklist.json …
#   … a magnet's own imagery goes in assets/ (the package carries the brand's) …
vx lm check content/garden-checklist.json --json          # schema, structure, source fidelity
vx lm build garden-checklist --json                       # PDF + page map + overflow
vx lm preview garden-checklist --sheet                    # every page on one image — look at it
```

A build is not finished until someone has looked at the contact sheet. That is the only thing that
catches a blank page, a drifted figure, or a page that is inside its budget and visually empty.

## Building a template

```bash
vx lm template new acme/guide --page Letter            # a complete, working skeleton
vx lm template check templates/acme/guide              # the fast loop — run it constantly
vx lm template check templates/acme/guide --stress     # the deep check: every block at every offset
vx lm pack templates/acme/guide                        # the gate: builds every preset first
vx store templates/acme/guide                          # the same gate, into the shared folder
vx lm inspect --changes old.lm new.lm                  # what a version bump actually changed
```

`vx lm pack` refuses to write a `.lm` whose presets do not build clean, so a broken template never
reaches an author. `vx lm template check` is the same discipline without the wait: it validates the
manifest, loads the entry module with the filesystem stubbed, cross-checks every declared layout
and block against its implementation and its schema, finds labels the template prints but a locale
does not define, and rejects an editorial rule that would need counting or dates.

It also holds the template to its asset inventory. `inventory.json`, beside `template.json`, lists
every image, icon, vector and logo in the design, each with the file it became or the reason it was
left behind. An entry with neither, or whose file is missing, fails the check and the pack; a file
under `assets/` that the list does not name is a warning. The inventory records the port and is
never packed.

A preset only proves a block works where the preset puts it. `--stress` renders every block — its
largest preset instance — at every 24 pt down the body of each layout that takes blocks, plus the
offsets where it meets the bottom edge, and reports where it prints past the footer, prints over
other text, leaves a blank page or loses copy (`LM-W016`, with the offset ranges). It takes a
render per offset per block — a few seconds for `acme/guide` — so run it after a block change
and before `pack`; `pack` does not run it.

Load the **`verleihnix-template`** skill before doing this work. It covers Figma, porting an
existing renderer, and the full contract.

## Brands

A brand package is one file, `<name>-<version>.brand`, holding everything a brand looks and
sounds like: colours with their jobs, light and dark themes with measured contrast, fonts as static
faces, a type scale in points, logos as vector art for every ground, the voice, the messaging
(positioning, taglines, calls to action, claims, audiences, proof) and the brand's own documents.
It replaces the brand folder copied into every project.

```bash
vx brand new acme --from-kit ../acme-brand   # import a brand-identity kit (or: vx brand new acme)
vx brand check brands/acme                   # contrast, fonts, glyphs, logos, voice parity, placeholders
vx brand preview brands/acme                 # the brand sheet: a PDF and every page on one PNG
vx store brands/acme                         # pack it into the shared folder
vx lm template new acme/guide --brand acme@^1   # a template that draws in it: ctx.brand
vx brand export acme@^1 --out site/brand     # tokens.css, tokens.json, fonts, logos for a website
vx brand inspect acme@^1 --get voice.en.messaging.taglines
```

`vx lm pack` embeds the brand a template names, so a `.lm` builds anywhere with the brand version
it was packed with. Variable fonts are cut into static weights for the PDF renderer
(`vx brand fonts`), and `pack` holds a brand to semver: removing a colour, a theme role or a logo
a template reads needs a major bump. Load the **`verleihnix-brand`** skill to create or change one.

## Commands

```
vx doctor                     environment, workspace, template resolution, skill freshness
vx list [search]              every template and brand in the shared folder: title, customer, purpose
vx store [path…]              put a .lm, a .brand or a source directory in the shared folder
vx skills install             copy vx's agent skills into ~/.claude/skills (--check, --dir, --only)
vx update                     replace the single binary with the newest release (--check, --to <version>)

vx lm init                    create a workspace and install the template's authoring skill
vx lm new <slug>              scaffold a data file from a preset (--preset: placeholders; --from-preset: verbatim copy;
                              --template: start a workspace here first)
vx lm list                    what exists, and whether each PDF is current
vx lm explain <code>          what triggers a diagnostic, what the engine checks, what fixes it
vx lm check [files…]          validate: schema, structure, source fidelity, matched pairs
vx lm build [slugs…]          render; writes <slug>.pdf and <slug>.report.json
vx lm preview <slug>          rasterise pages, and the contact sheet
vx lm migrate <spec.mjs…>     convert an old JavaScript spec into a data file

vx lm pack <dir>              template source  ->  dist/<customer>-<template>-<version>.lm (--store)
vx lm unpack <file.lm> <dir>  the reverse; re-packs byte-identically with --deterministic
vx lm inspect <file|name>     layouts, blocks, locales, presets, size — without unpacking
vx lm template new <name>     scaffold a template source directory
vx lm template check [dir]    validate a template source; --stress sweeps every block down the body
vx lm skill                   emit the authoring skill (hand-written guide + generated reference)
vx lm vocab [name|envelope]   the data file's envelope, the layouts and blocks, as JSON or as a table

vx lm review [slug]           OPTIONAL, opt-in: editorial findings from a decision model

vx brand new <name>           scaffold a brand source; --from-kit imports a brand-identity kit
vx brand check [dir]          validate a brand source: tokens, contrast, fonts, logos, voice
vx brand fonts [dir]          cut static weights from the brand's variable fonts
vx brand preview [brand]      the brand sheet: PDF, page PNGs, contact sheet
vx brand pack <dir>           brand source  ->  dist/<name>-<version>.brand (--store)
vx brand install <file…>      the older name of `vx store`, for .brand files
vx brand list                 every brand vx can see, and where
vx brand inspect [brand]      the compiled brand; --get <path> prints one value
vx brand export [brand]       tokens.css, tokens.json, fonts, logos and docs for a website
```

Every command takes `--json` and then prints exactly one JSON document to stdout; human logs go to
stderr. Exit codes: **0** success · **1** validation or build error · **2** usage error · **3**
environment error.

## Diagnostics

Each one carries `code`, `severity`, `path` (a JSON pointer), `message` and `hint`. The hint states
the corrective action in **data-file** terms — cut, split, move, add a field, pick a listed layout —
never in template-code terms.

```
error  LM-E004  /pages/9   page entry 10 ("section-07", layout "section") spans 2 physical pages (body budget 675.89 pt)
                hint: Cut copy, set dense: true on a check block, or move one figure block to a neighbouring page.
```

`vx lm explain` lists every code. `LM-E0xx` and `LM-W0xx` are addressed to the author,
`LM-E1xx` to the template coder, `LM-X0xx` to whoever set up the machine, and `BR-…` to whoever
maintains a brand package (`vx lm explain br-e4` works for those too).

## What the engine will not do

No website, CMS or email integration. No web UI or hosted service. No model calls — Jev and any
language model live in the agent that calls `vx`, never in `vx`. No sealed magnets: a `.lm` carries a brand, never
content or outputs. No output format but PDF. No automated translation (`check --pair` checks a
translation, it does not produce one).

Two commands are deliberate exceptions, and no other command calls either of them:

- `vx lm review` calls a model. It is opt-in, needs an optional dependency and a key, and cannot
  change another command's exit code.
- `vx update` asks GitHub for a release. It runs only when you type it. vx never looks for a newer
  version on its own, because a vx that changed between two builds could change the PDF.

## Install

`vx` is one executable with Node 24 and every production dependency inside. The install script gets
the newest release, compares its published sha256, starts it once, and puts it in `~/.local/bin`.
Where Claude Code is set up (`~/.claude` exists) it also runs `vx skills install`.

```bash
curl -fsSL https://raw.githubusercontent.com/KLIXPERT-io/verleihnix/main/install.sh | sh
curl -fsSL https://raw.githubusercontent.com/KLIXPERT-io/verleihnix/main/install.sh | VX_VERSION=0.3.1 VX_INSTALL_DIR=/opt/bin sh
```

For a sandbox, download one release from the [releases page](https://github.com/KLIXPERT-io/verleihnix/releases)
and pin its sha256:

```bash
sha256sum -c vx-0.3.1-linux-x64.sha256          # vx-0.3.1-linux-x64: OK
install -m 755 vx-0.3.1-linux-x64 /usr/local/bin/vx
vx --version                                    # the first run unpacks the engine (~0.2 s)
vx skills install                               # the agent skills, into ~/.claude/skills
```

- **Size.** About 125 MB, nearly all of it the Node runtime. The engine is a 4 MB payload that
  unpacks to 23 MB.
- **Cache.** The first run of a version unpacks the engine into `$VX_CACHE_DIR`, else
  `$XDG_CACHE_HOME/verleihnix`, else `~/.cache/verleihnix`, else `$TMPDIR/verleihnix-<uid>`: one
  directory per version (`0.3.1-<sha12>`), mode 0700, never one another user owns. After that a
  start costs what `node bin/vx.mjs` costs. `vx doctor` prints the path. Delete an old version's
  directory while no `vx` runs. To pre-warm an image, run `vx --version` once as the user who will
  run it.
- **Previews need poppler.** The binary leaves out the optional `@napi-rs/canvas`, so
  `vx lm preview` needs `pdftoppm` (`apt install poppler-utils`) and `--renderer pdfjs` is not
  available.
- **Platforms.** `linux-x64` and `linux-arm64`, glibc 2.28 or newer. Not Alpine or other musl
  systems unless `gcompat` is installed. No macOS build: a macOS binary has to be re-signed after
  injection, so it must be built on a Mac.

**Updating.** `vx update` replaces the binary with the newest release:

```bash
vx update --check        # is there a newer one? exit 1 when there is; installs nothing
vx update                # download, check, swap in, refresh the installed agent skills
vx update --to 0.3.1     # one exact release, also an older one
```

It downloads beside the running file, compares the release's sha256, starts the new binary once, and
only then renames it into place, so a failed or interrupted update leaves the vx you had. No login is
needed. GitHub limits anonymous requests per address; past that limit it uses `$GH_TOKEN`,
`$GITHUB_TOKEN` or the login of `gh` when there is one, and sends the token to `api.github.com` only.
vx 0.2.0 and older have no `vx update`; run the install script once instead. Where a sandbox pins vx
by its sha256, change the pin instead of running `vx update` there.

`npm run build:binary` writes `dist/bin/vx-<version>-linux-x64` and its `.sha256`;
`-- --target linux-arm64` cross-builds from the official Node of the same version, checked against
nodejs.org's `SHASUMS256.txt`. The same commit built with the same Node gives the same bytes.

## Development

```bash
npm install
npm test                       # unit + integration
npm run build:binary           # dist/bin/vx-<version>-linux-x64, and its .sha256
npm run test:binary            # build it, then the authoring loop against it with no node on PATH
node bin/vx.mjs --help
```

Node 24, plain ESM, no build step, no bundler, no TypeScript. Tests are `node:test`. `FR-…` numbers in comments and test
names point to our internal requirements list.
