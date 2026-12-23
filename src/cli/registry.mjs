// The command table. Nothing here imports a handler at module load: a broken module
// may only break its own command, never `vx --help` and never `vx doctor`.
import { EnvError } from "../core/errors.mjs";

/** Accepted by every command, merged into each command's own flag table. */
export const GLOBAL_FLAGS = {
  json: {
    type: "boolean",
    describe: "Print one JSON document on stdout and nothing else; human output goes to stderr.",
  },
  verbose: {
    type: "boolean",
    short: "v",
    describe: "Narrate each step, forward child-process output, and print stack traces on failure.",
  },
  quiet: {
    type: "boolean",
    short: "q",
    describe: "Print errors only.",
  },
  color: {
    type: "boolean",
    default: true,
    label: "--no-color",
    describe: "Turn off ANSI colour. NO_COLOR in the environment does the same.",
  },
  help: {
    type: "boolean",
    short: "h",
    describe: "Show this help and exit 0.",
  },
  version: {
    type: "boolean",
    describe: "Print the verleihnix version and exit 0.",
  },
  cwd: {
    type: "string",
    placeholder: "<dir>",
    describe: "Run as if vx had been started in <dir>.",
  },
};

/** Top-level namespaces. One asset family per key of vx.config.json. */
export const FAMILIES = [
  {
    name: "lm",
    summary: "Lead magnets: template packages, data files, and the PDFs they render to.",
    description:
      "A template package (.lm) holds the layouts, blocks, fonts and labels of one brand. "
      + "A data file (content/<slug>.json) holds one magnet. Build measures before it renders, "
      + "so the page map in the report is the page map in the PDF.",
  },
  {
    name: "brand",
    summary: "Brand packages: one .brand file with colours, fonts, logos, voice and messaging.",
    description:
      "A brand source directory (brands/<name>/) holds a brand's identity, tokens, fonts, logos and "
      + "voice. `vx brand pack` compiles it into one versioned .brand file that templates, workspaces "
      + "and websites read by name (\"acme@^1\"), so no brand folder is copied anywhere.",
  },
];

/** @type {ReadonlyArray<object>} */
export const COMMANDS = [
  {
    name: "doctor",
    family: null,
    summary: "Check this machine: Node, renderer, poppler, workspace, template, skill.",
    description:
      "Run this first when something behaves oddly, and run it in CI. Every failing check names the "
      + "fix. Exits 3 when a check fails, 0 otherwise.",
    usage: "vx doctor [--fix-hints] [--json]",
    positionals: [],
    flags: {
      "fix-hints": {
        type: "boolean",
        describe: "Print the fix hint for every check, not only the failing ones.",
      },
    },
    examples: ["vx doctor", "vx doctor --json"],
    load: () => import("./doctor.mjs").then((m) => m.cmdDoctor),
  },

  {
    name: "skills install",
    family: null,
    summary: "Install vx's agent skills for Claude Code: verleihnix, -template and -brand.",
    description:
      "Copies the skills this vx carries into ~/.claude/skills ($CLAUDE_CONFIG_DIR/skills when that is "
      + "set), so an agent on this machine knows how to drive vx, build a template and make a brand. "
      + "Run it again after upgrading vx: a skill whose files changed is replaced whole, one that did "
      + "not is left alone. vx only replaces folders it wrote itself; a folder or symlink of the same "
      + "name that vx did not write is refused unless --force, and a symlink is replaced, never written "
      + "through. --check writes nothing and exits 1 when a skill is missing or out of date. A "
      + "template's own authoring skill is `vx lm skill --install`.",
    usage: "vx skills install [--dir <dir>] [--only <name,...>] [--check] [--force]",
    positionals: [],
    flags: {
      dir: { type: "string", placeholder: "<dir>", describe: "Install here instead (for a project: .claude/skills)." },
      only: { type: "list", placeholder: "<name,...>", describe: "Install only these skills." },
      check: { type: "boolean", describe: "Write nothing; exit 1 when a skill is missing or differs from this vx's." },
      force: { type: "boolean", describe: "Replace a folder, file or symlink of the same name that vx did not write." },
    },
    examples: [
      "vx skills install",
      "vx skills install --check",
      "vx skills install --dir .claude/skills --only verleihnix-brand",
    ],
    load: () => import("../skill/bundled.mjs").then((m) => m.cmdSkillsInstall),
  },

  {
    name: "update",
    family: null,
    summary: "Replace this vx with the newest release, and refresh its installed agent skills.",
    description:
      "For the single binary. Downloads the newest release from GitHub, checks it against the published "
      + "sha256, starts it once, and only then swaps it in; if anything fails, the vx you have stays. "
      + "Agent skills that `vx skills install` put on this machine are updated with it. vx never looks "
      + "for updates on its own: this command runs when you type it, and no other command reaches GitHub. "
      + "No login is needed. --check installs nothing and exits 1 when there is a newer release.",
    usage: "vx update [--check] [--to <version>]",
    positionals: [],
    flags: {
      check: { type: "boolean", describe: "Install nothing; exit 1 when a newer release exists." },
      to: { type: "string", placeholder: "<version>", describe: "Install this release instead of the newest; also goes back to an older one." },
    },
    examples: ["vx update", "vx update --check --json", "vx update --to 0.3.0"],
    load: () => import("./update.mjs").then((m) => m.cmdUpdate),
  },

  {
    name: "list",
    family: null,
    summary: "Show every template and brand in the shared folder, and what each is for.",
    description:
      "Start here to choose one: title, customer, purpose and description of each package, and the line "
      + "that uses it. Reads the machine's shared folder ($VX_STORE_DIR, else "
      + "$XDG_DATA_HOME/verleihnix, else ~/.local/share/verleihnix), then lists the packages in nearby "
      + "dist/ folders that are not stored yet. A search keeps the packages whose name, title, customer, "
      + "purpose or description has every word of it.",
    usage: "vx list [<search>] [--kind template|brand] [--json]",
    positionals: [{ name: "search", describe: "words to look for, for example a customer's name" }],
    flags: {
      kind: { type: "string", choices: ["template", "brand"], placeholder: "<kind>", describe: "List only templates, or only brands." },
    },
    examples: ["vx list", "vx list acme", "vx list --kind template --json"],
    load: () => import("../store/commands.mjs").then((m) => m.cmdListPackages),
  },

  {
    name: "store",
    family: null,
    summary: "Put a template or a brand in the shared folder, where every folder finds it by name.",
    description:
      "Takes a packed .lm or .brand file, or a source directory (template.json or brand.json), which it "
      + "packs first with the same checks as `vx lm pack` and `vx brand pack`. The shared folder is the "
      + "first place vx looks for a name like acme/guide@^1, so from then on any folder on this machine "
      + "can use it: `vx lm new <slug> --template acme/guide`. Storing the same version again replaces "
      + "it. A source directory whose version removes something the stored one had needs a major bump "
      + "(LM-E105, BR-E009).",
    usage: "vx store [<path>...] [--allow-breaking]",
    positionals: [{ name: "path", variadic: true, describe: ".lm or .brand files, or source directories (default: the current directory)" }],
    flags: {
      "allow-breaking": { type: "boolean", describe: "Store a source directory even when something was removed without a major bump." },
    },
    examples: ["vx store", "vx store templates/acme/guide", "vx store dist/acme-guide-1.0.0.lm dist/acme-1.0.0.brand"],
    load: () => import("../store/commands.mjs").then((m) => m.cmdStore),
  },

  {
    name: "pack",
    family: "lm",
    summary: "Pack a template source directory into a versioned .lm package.",
    description:
      "Validates the manifest, checksums every file, builds the presets as a smoke test, and "
      + "enforces the semver policy against the previous version: removing a layout, a block, a "
      + "label key or a required field needs a major bump.",
    usage: "vx lm pack <template-dir> [--out <dir>] [--store] [--deterministic]",
    positionals: [
      { name: "template-dir", required: true, describe: "the template source directory holding template.json" },
    ],
    flags: {
      out: {
        type: "string",
        placeholder: "<dir>",
        describe: "Write the package here (default: dist/ beside the template tree).",
      },
      store: { type: "boolean", describe: "Also put it in the shared folder (see `vx store`)." },
      deterministic: {
        type: "boolean",
        describe: "Fix entry order and timestamps so identical sources pack to identical bytes.",
      },
      "skip-presets": {
        type: "boolean",
        describe: "Skip the preset test build. Faster, and it lets a broken preset ship.",
      },
      "allow-breaking": {
        type: "boolean",
        describe: "Pack anyway when something was removed without a major bump (LM-E105).",
      },
    },
    examples: [
      "vx lm pack templates/acme/guide",
      "vx lm pack templates/acme/guide --deterministic --out dist",
    ],
    load: () => import("../pkg/pack.mjs").then((m) => m.cmdPack),
  },

  {
    name: "inspect",
    family: "lm",
    summary: "Show what a .lm package contains, without extracting it.",
    description:
      "Lists the manifest, page geometry, layouts, blocks, locales, presets, fonts and assets. "
      + "With --changes it diffs two packages, which is how you find out whether a version bump "
      + "will break the data files you already have.",
    usage: "vx lm inspect <file.lm|name@range> [--changes <old.lm|name@range>]",
    positionals: [{ name: "file.lm", required: true, describe: "the package to inspect: a file, or a name such as acme/guide@^1" }],
    flags: {
      changes: {
        type: "string",
        placeholder: "<old.lm>",
        describe: "Diff against an older package: what was added, removed, or changed.",
      },
    },
    examples: [
      "vx lm inspect dist/acme-guide-1.2.0.lm",
      "vx lm inspect acme/guide",
      "vx lm inspect dist/acme-guide-1.2.0.lm --changes dist/acme-guide-1.0.0.lm --json",
    ],
    load: () => import("../pkg/inspect.mjs").then((m) => m.cmdInspect),
  },

  {
    name: "unpack",
    family: "lm",
    summary: "Extract a .lm package into a directory so you can read it.",
    description:
      "Checksums are verified entry by entry before a byte is written. The result is a copy to read, "
      + "not a template source to edit: pack from the source tree, never from an unpacked package.",
    usage: "vx lm unpack <file.lm> <dir> [--force]",
    positionals: [
      { name: "file.lm", required: true, describe: "the package to extract" },
      { name: "dir", required: true, describe: "the directory to extract into" },
    ],
    flags: {
      force: { type: "boolean", describe: "Extract even though <dir> already exists, overwriting files." },
    },
    examples: ["vx lm unpack dist/acme-guide-1.2.0.lm /tmp/guide"],
    load: () => import("../pkg/unpack.mjs").then((m) => m.cmdUnpack),
  },

  {
    name: "template new",
    family: "lm",
    summary: "Scaffold a template source directory that packs and builds clean.",
    description:
      "Writes tokens, font registration, four layouts (cover, contents, section, closing), six "
      + "blocks (p, h, list, check, callout, stats), English labels, a content schema, one preset, "
      + "a guide stub and an asset inventory. Pack it and build the preset before you change a line "
      + "of it.",
    usage: "vx lm template new <customer>/<name> [--page A4|Letter] [--brand <name@range>] [--out <dir>]",
    positionals: [
      { name: "customer/name", required: true, describe: "the package name, for example acme/guide" },
    ],
    flags: {
      page: {
        type: "string",
        choices: ["A4", "Letter"],
        default: "A4",
        placeholder: "<size>",
        describe: "Page size the scaffolded geometry is built around.",
      },
      out: {
        type: "string",
        placeholder: "<dir>",
        describe: "Parent directory for the template source (default: templates/).",
      },
      brand: {
        type: "string",
        placeholder: "<name@range>",
        describe: "Draw the template in a brand: its themes, faces and mark (`vx brand list` shows what resolves). A .brand file or a brand directory works too.",
      },
      force: { type: "boolean", describe: "Write into a directory that already exists." },
    },
    examples: ["vx lm template new acme/guide --page Letter", "vx lm template new acme/guide --brand acme@^1"],
    load: () => import("../pkg/scaffold.mjs").then((m) => m.cmdTemplateNew),
  },

  {
    name: "template check",
    family: "lm",
    summary: "Lint a template source directory: manifest, exports, labels, assets, presets.",
    description:
      "The template coder's counterpart to `vx lm check`. Catches a layout declared but not "
      + "exported (LM-E109), a block in the schema with no implementation (LM-E110), a label key "
      + "no locale defines (LM-E111), a missing font or asset (LM-E112), and an asset inventory "
      + "that does not match the disk (LM-E113, LM-E114, LM-W014, LM-W015). With --stress it also "
      + "renders every block — its largest preset instance — at a sweep of offsets down the body of "
      + "each layout that takes blocks, and reports the offsets where it prints past the footer, "
      + "prints over other text, leaves a blank page or loses copy (LM-W016). The sweep is slow and "
      + "deep; run it before `vx lm pack` and after any block change. `pack` does not run it.",
    usage: "vx lm template check [<template-dir>] [--strict] [--skip-build] [--stress [--stress-step <pt>] [--jobs <n>]]",
    positionals: [
      { name: "template-dir", describe: "the template source directory (default: the current one)" },
    ],
    flags: {
      strict: { type: "boolean", describe: "Treat lint warnings (unused block, lopsided locale) as errors." },
      "skip-build": { type: "boolean", describe: "Structure only: do not build the presets." },
      stress: {
        type: "boolean",
        describe: "Also render every block at every offset down the body and report where it breaks (LM-W016).",
      },
      "stress-step": {
        type: "number",
        placeholder: "<pt>",
        describe: "Distance between two offsets of the sweep (default: 24 pt). Only with --stress.",
      },
      jobs: {
        type: "number",
        placeholder: "<n>",
        describe: "Sweep up to n blocks at once (default: one per CPU). Only with --stress.",
      },
    },
    examples: [
      "vx lm template check templates/acme/guide --strict",
      "vx lm template check templates/acme/guide --stress",
      "vx lm template check templates/acme/guide --stress --stress-step 12 --json",
    ],
    load: () => import("../pkg/lint.mjs").then((m) => m.cmdTemplateCheck),
  },

  {
    name: "init",
    family: "lm",
    summary: "Create a workspace: vx.config.json, content/, and the authoring skill.",
    description:
      "A workspace is where magnets are written. It pins one template, one content directory, one "
      + "output directory and a default locale, and installs the template's skill so an agent can "
      + "author against it without reading the template.",
    usage: "vx lm init [<dir>] [--template <file.lm|name@range>] [--locale <code>]",
    positionals: [{ name: "dir", describe: "where to create the workspace (default: here)" }],
    flags: {
      template: {
        type: "string",
        placeholder: "<file.lm|name@range>",
        describe: "The template to write against: a name such as acme/guide@^1, looked up in the shared folder first (`vx list`), or a path to a .lm. Default: the only one there is.",
      },
      locale: {
        type: "string",
        placeholder: "<code>",
        describe: "Default locale for new data files; must be one the template carries.",
      },
      force: { type: "boolean", describe: "Overwrite an existing vx.config.json." },
    },
    examples: ["vx lm init --template acme/guide", "vx lm init --template ../dist/acme-guide-1.2.0.lm --locale en"],
    load: () => import("../workspace/init.mjs").then((m) => m.cmdInit),
  },

  {
    name: "new",
    family: "lm",
    summary: "Scaffold content/<slug>.json from one of the template's presets.",
    description:
      "Two ways in. `--preset` scaffolds the preset's page sequence: every common block appears once "
      + "and the copy is TODO placeholder text, which `check` warns about (LM-W005) and `build --strict` "
      + "refuses. `--from-preset` copies the preset verbatim — presets are complete, valid data files "
      + "that build clean — rewriting only `slug` (and `locale`), so you can see the template's whole "
      + "vocabulary rendered before writing a word. With --source the data file records where its copy "
      + "comes from, and check verifies fidelity. In a folder with no workspace, --template creates one "
      + "there first, so a stored template needs no setup.",
    usage: "vx lm new <slug> [--template <name@range>] [--preset <id> | --from-preset [<id>]] [--locale <code>] [--source <file>]",
    positionals: [
      { name: "slug", required: true, describe: "the magnet's slug; it becomes content/<slug>.json" },
    ],
    flags: {
      template: {
        type: "string",
        placeholder: "<name@range|file.lm>",
        describe: "Outside a workspace: create one here on this template (`vx list` shows them). Inside one it must be the workspace's.",
      },
      preset: {
        type: "string",
        placeholder: "<id>",
        describe: "Preset whose page sequence to scaffold with placeholders (default: the template's first). `vx lm list` names them.",
      },
      "from-preset": {
        type: "string",
        optional: true,
        placeholder: "[<id>]",
        describe: "Copy the preset verbatim instead of scaffolding it: real copy, no placeholders, builds clean. Bare --from-preset takes the template's default preset.",
      },
      locale: { type: "string", placeholder: "<code>", describe: "Locale for this magnet (default: the workspace locale)." },
      source: {
        type: "string",
        placeholder: "<file>",
        describe: "The Markdown or text file this magnet's copy is taken from, recorded in the data file.",
      },
      force: { type: "boolean", describe: "Overwrite content/<slug>.json if it exists." },
    },
    examples: [
      "vx lm new spring-garden-checklist --preset framework-guide",
      "vx lm new spring-garden-checklist --template acme/guide",
      "vx lm new proof --from-preset field-guide",
      "vx lm new nisg-readiness --source drafts/nisg.md --locale de",
    ],
    load: () => import("../workspace/newmagnet.mjs").then((m) => m.cmdNew),
  },

  {
    name: "list",
    family: "lm",
    summary: "List the workspace: the resolved template, its presets and locales, every data file.",
    description:
      "The fastest way to see which package version a workspace actually resolves to, and which "
      + "magnets exist with which slug.",
    usage: "vx lm list [--json]",
    positionals: [],
    flags: {},
    examples: ["vx lm list", "vx lm list --json"],
    load: () => import("../workspace/list.mjs").then((m) => m.cmdList),
  },

  {
    name: "check",
    family: "lm",
    summary: "Validate data files against the template, without rendering anything.",
    description:
      "Everything that can be known before a render: unknown layout or block, schema violations, "
      + "missing assets, unsupported locale, version mismatch, duplicate ids, placeholder text, "
      + "unsourced figures, and copy that does not appear in the source text. Every finding carries "
      + "a code, a JSON pointer and a hint written in data-file terms.",
    usage: "vx lm check [<file>...] [--all] [--strict] [--source <file>] [--pair <a> <b>]",
    positionals: [
      { name: "file", variadic: true, describe: "data files to validate (default: --all)" },
    ],
    flags: {
      all: { type: "boolean", describe: "Check every data file in the workspace's content directory." },
      strict: { type: "boolean", describe: "Promote LM-W003, LM-W005 and LM-W006 from warning to error." },
      source: {
        type: "string",
        placeholder: "<file>",
        describe: "Verify the copy against this source text, overriding the data file's own source field.",
      },
      pair: {
        type: "list",
        arity: 2,
        placeholder: "<a> <b>",
        describe: "Verify two locale editions are a matched pair: same layouts, same blocks, same page map.",
      },
    },
    examples: [
      "vx lm check --all --json",
      "vx lm check content/spring-garden-checklist.json --strict",
      "vx lm check --pair content/nisg-en.json content/nisg-de.json",
    ],
    load: () => import("../check/index.mjs").then((m) => m.cmdCheck),
  },

  {
    name: "build",
    family: "lm",
    summary: "Render data files to PDF and write the measured page map beside each one.",
    description:
      "Each file builds in its own child process, measured first and rendered second over the same "
      + "page list, so the page map in <slug>.report.json is the page map in <slug>.pdf. An entry "
      + "whose layout is single-page but which spills onto a second one is LM-E004 and exit 1 - the "
      + "PDF is written regardless, so you can look at what spilled.",
    usage: "vx lm build [<slug>...] [--all] [--verify] [--jobs <n>]",
    positionals: [
      { name: "slug", variadic: true, describe: "magnets to build by slug (default: --all)" },
    ],
    flags: {
      all: { type: "boolean", describe: "Build every data file in the content directory." },
      strict: { type: "boolean", describe: "Promote the strict warnings to errors before rendering." },
      verify: {
        type: "boolean",
        describe: "Extract the finished PDF's text and assert every string of the data file survived the render.",
      },
      deterministic: {
        type: "boolean",
        describe: "Fix dates and the document id so two builds of the same input are byte-identical.",
      },
      "allow-overflow": {
        type: "boolean",
        describe: "Report spilled entries (LM-E004) but still exit 0.",
      },
      "dump-boxes": {
        type: "boolean",
        describe:
          "Also write <slug>.boxes.json beside the PDF: every box the renderer laid out, with page, "
          + "entry, type, x/y/w/h in points and the text it holds. The first thing to read when a page looks wrong.",
      },
      out: {
        type: "string",
        placeholder: "<dir>",
        describe: "Write PDFs and reports here (default: the workspace's outDir).",
      },
      jobs: {
        type: "number",
        default: 1,
        placeholder: "<n>",
        describe: "Render up to n files at once.",
      },
      watch: {
        type: "boolean",
        describe: "Stay resident, rebuild when a data file changes, and print the new page map.",
      },
    },
    examples: [
      "vx lm build --all --json",
      "vx lm build spring-garden-checklist --verify",
      "vx lm build --all --deterministic --jobs 4",
    ],
    load: () => import("../build/index.mjs").then((m) => m.cmdBuild),
  },

  {
    name: "preview",
    family: "lm",
    summary: "Rasterise a built PDF to PNGs, and to one contact sheet of every page.",
    description:
      "A build is not finished until someone has looked at the sheet. A blank page, a spilled "
      + "section or a figure that drifted shows up there and in no report. Uses pdftoppm when it is "
      + "on PATH, else pdfjs with @napi-rs/canvas.",
    usage: "vx lm preview <slug> [--pages <list>] [--sheet] [--dpi <n>]",
    positionals: [{ name: "slug", required: true, describe: "the magnet to rasterise; it must be built" }],
    flags: {
      pages: {
        type: "list",
        placeholder: "<list>",
        describe: "Pages to rasterise, for example 1,4,16 (default: every page).",
      },
      dpi: { type: "number", default: 110, placeholder: "<n>", describe: "Resolution of each page image." },
      sheet: {
        type: "boolean",
        describe: "Also write <slug>-sheet.png: every page as a numbered thumbnail on a grid.",
      },
      out: { type: "string", placeholder: "<dir>", describe: "Write the images here (default: <outDir>/preview)." },
      renderer: {
        type: "string",
        choices: ["pdftoppm", "pdfjs"],
        placeholder: "<name>",
        describe: "Force one rasteriser instead of taking the best available.",
      },
      columns: { type: "number", default: 4, placeholder: "<n>", describe: "Thumbnails per row on the contact sheet." },
    },
    examples: [
      "vx lm preview spring-garden-checklist --sheet",
      "vx lm preview spring-garden-checklist --pages 1,10,16 --dpi 144",
    ],
    load: () => import("../preview/index.mjs").then((m) => m.cmdPreview),
  },

  {
    name: "skill",
    family: "lm",
    summary: "Emit the template's authoring skill: its guide plus a generated reference.",
    description:
      "The reference is derived from the package, so it cannot drift: page geometry and body "
      + "budgets, every layout and block with its props and constraints, the editorial rules, the "
      + "locales, the CLI workflow, and the diagnostics an author will meet. Byte-identical for the "
      + "same package, which is what --check relies on.",
    usage: "vx lm skill [--print | --install <dir>] [--format skill|agents-md] [--check]",
    positionals: [],
    flags: {
      print: { type: "boolean", describe: "Write the skill to stdout instead of installing it." },
      install: {
        type: "string",
        placeholder: "<dir>",
        describe: "Install to <dir>/<customer>-<template>/SKILL.md (default: the workspace's skillDir).",
      },
      format: {
        type: "string",
        choices: ["skill", "agents-md"],
        default: "skill",
        placeholder: "<format>",
        describe: "Claude Code skill with front matter, or an AGENTS.md fragment.",
      },
      check: {
        type: "boolean",
        describe: "Exit 1 when the installed skill differs from what this template emits. For CI.",
      },
    },
    examples: [
      "vx lm skill --print",
      "vx lm skill --install agent/skills",
      "vx lm skill --check",
    ],
    load: () => import("../skill/generate.mjs").then((m) => m.cmdSkill),
  },

  {
    name: "vocab",
    family: "lm",
    summary: "Print the template's vocabulary: the data file's envelope, every layout and block.",
    description:
      "The same reference the skill carries, queryable one item at a time, so an agent mid-edit can "
      + "ask what a block takes without re-reading the skill. With no argument it prints the envelope "
      + "first — `template`, `locale`, `slug`, `meta`, `labels`, `sources[]`, `pages[]` — then the layouts "
      + "and blocks. `vx lm vocab envelope` prints only the envelope, and needs no workspace.",
    usage: "vx lm vocab [<block-or-layout> | envelope] [--envelope] [--json]",
    positionals: [
      {
        name: "block-or-layout",
        describe: "one id, for example callout or section, or `envelope` for the data file's top-level shape (default: everything)",
      },
    ],
    flags: {
      envelope: { type: "boolean", describe: "Print only the data file's envelope: the top-level fields, meta, labels, sources[] and the page-entry commons." },
    },
    examples: ["vx lm vocab --json", "vx lm vocab envelope", "vx lm vocab callout"],
    load: () => import("../skill/vocab.mjs").then((m) => m.cmdVocab),
  },

  {
    name: "explain",
    family: "lm",
    summary: "Explain a diagnostic code: what triggers it, what the engine checks, what fixes it.",
    description:
      "The long form of every LM-E…, LM-W… and LM-X… code, so a diagnostic never sends you to the "
      + "engine's source. With no argument it lists every code with its severity and title. Needs no "
      + "workspace. `e003`, `3` and `LM-E003` all name the same code.",
    usage: "vx lm explain [<code>] [--json]",
    positionals: [{ name: "code", describe: "a diagnostic code, for example LM-E003, e003 or 3 (default: list every code)" }],
    flags: {},
    examples: ["vx lm explain LM-E003", "vx lm explain w3 --json", "vx lm explain"],
    load: () => import("./explain.mjs").then((m) => m.cmdExplain),
  },

  {
    name: "migrate",
    family: "lm",
    summary: "Convert legacy .mjs specs (cover, intro, sections, closing) into data files.",
    description:
      "Moves the header comment into notes, parses figure-and-source lines into sources where it "
      + "can, and reports every part it could not convert rather than guessing.",
    usage: "vx lm migrate <spec.mjs...> [--out <dir>] [--dry-run]",
    positionals: [
      { name: "spec.mjs", variadic: true, required: true, describe: "legacy spec modules to convert" },
    ],
    flags: {
      out: { type: "string", placeholder: "<dir>", describe: "Write the data files here (default: content/)." },
      "dry-run": { type: "boolean", describe: "Report what would be written; write nothing." },
    },
    examples: ["vx lm migrate old-specs/garden.mjs --dry-run"],
    load: () => import("../workspace/migrate.mjs").then((m) => m.cmdMigrate),
  },

  {
    name: "review",
    family: "lm",
    summary: "Ask a model to review a magnet against the template's editorial rules. Optional.",
    description:
      "The only command that calls a model, and besides `vx update` the only one that reaches the "
      + "network. Its findings are advisory: they never change another command's exit code, and review "
      + "itself exits 0 unless --strict and a finding below threshold coincide. Needs the optional "
      + "`ai` peer.",
    usage: "vx lm review [<slug>] [--dry-run] [--strict] [--model <id>] [--rules <id,...>]",
    positionals: [{ name: "slug", describe: "the magnet to review (default: every built magnet)" }],
    flags: {
      "dry-run": {
        type: "boolean",
        describe:
          "Print every page, rule, question and stripped state that would be sent, and send nothing. "
          + "Needs no provider and no key; this is how you audit what leaves the machine.",
      },
      strict: { type: "boolean", describe: "Exit 1 when a finding falls below its rule's threshold." },
      model: { type: "string", placeholder: "<id>", describe: "Gateway model id to review with." },
      rules: {
        type: "list",
        placeholder: "<id,...>",
        describe: "Run only these editorial rule ids, as declared in the template manifest.",
      },
    },
    examples: ["vx lm review spring-garden-checklist --json"],
    load: async () => {
      try {
        const m = await import("../ai/review.mjs");
        return m.cmdReview;
      } catch (err) {
        if (err?.code === "ERR_MODULE_NOT_FOUND") {
          throw new EnvError("vx lm review needs its optional peers, which are not installed", {
            hint: "Run `npm install ai` in the verleihnix install, or leave review out: it is advisory and no other command depends on it.",
            cause: err,
          });
        }
        throw err;
      }
    },
  },

  // ------------------------------------------------------------------ brand
  {
    name: "new",
    family: "brand",
    summary: "Scaffold a brand source directory, or import a brand kit, that checks and packs.",
    description:
      "Writes brands/<name>/: brand.json (identity and files), tokens.json (colours, light and dark "
      + "themes, contrast pairs, type roles and scale), voice/<locale>.json (voice and messaging) and a "
      + "placeholder mark. Every value is a placeholder `vx brand check` lists (BR-W001). With "
      + "--from-kit it imports a kit built with the brand-identity skill instead: tokens.js, VOICE.md, "
      + "fonts, logos and the brand docs.",
    usage: "vx brand new <name> [--from-kit <kit-dir>] [--locale <code,...>] [--out <dir>]",
    positionals: [{ name: "name", required: true, describe: "the brand's name: lowercase letters, digits and hyphens" }],
    flags: {
      "from-kit": { type: "string", placeholder: "<kit-dir>", describe: "Import a brand kit folder (tokens.js, VOICE.md, fonts/, logo/) instead of writing placeholders." },
      locale: { type: "list", placeholder: "<code,...>", describe: "Voice files to create, the first one the default (default: en)." },
      out: { type: "string", placeholder: "<dir>", describe: "Parent directory for the brand source (default: brands/)." },
      force: { type: "boolean", describe: "Write into a directory that already exists." },
    },
    examples: [
      "vx brand new acme --locale en,de",
      "vx brand new acme --from-kit ../acme-brand",
    ],
    load: () => import("../brand/scaffold.mjs").then((m) => m.cmdBrandNew),
  },

  {
    name: "check",
    family: "brand",
    summary: "Check a brand source directory: schema, files, contrast, fonts, logos, voice.",
    description:
      "Validates brand.json, tokens.json and the voice files; resolves every colour and theme "
      + "reference and measures every contrast pair (BR-E004); opens every font as the renderer will "
      + "(BR-E005) and checks its glyphs against each locale (BR-W003); parses every logo into the "
      + "shapes a PDF can draw (BR-E007); and lists placeholders (BR-W001) and confirmed proof points "
      + "without a source (BR-W007). --strict makes those two and missing glyphs errors.",
    usage: "vx brand check [<brand-dir>] [--strict]",
    positionals: [{ name: "brand-dir", describe: "the brand source directory holding brand.json (default: the current one)" }],
    flags: {
      strict: { type: "boolean", describe: "Fail on placeholders, missing glyphs and unsourced proof (BR-W001, BR-W003, BR-W007)." },
    },
    examples: ["vx brand check brands/acme", "vx brand check brands/acme --strict --json"],
    load: () => import("../brand/check.mjs").then((m) => m.cmdBrandCheck),
  },

  {
    name: "fonts",
    family: "brand",
    summary: "Cut the weights a brand's type uses from its variable fonts into static files.",
    description:
      "A PDF draws a variable font at its default instance only, whatever weight a style asks for "
      + "(BR-W002). This cuts every weight the type styles use, plus 400 and 700, into static .ttf "
      + "files under fonts/ and lists them in brand.json in place of the variable face. The variable "
      + "file stays, so running it again with --weights cuts other weights.",
    usage: "vx brand fonts [<brand-dir>] [--weights <w,...>]",
    positionals: [{ name: "brand-dir", describe: "the brand source directory holding brand.json (default: the current one)" }],
    flags: {
      weights: { type: "list", placeholder: "<w,...>", describe: "Cut exactly these weights (default: the type styles' weights plus 400 and 700)." },
    },
    examples: ["vx brand fonts brands/acme", "vx brand fonts brands/acme --weights 300,400,600,800"],
    load: () => import("../brand/instance.mjs").then((m) => m.cmdBrandFonts),
  },

  {
    name: "preview",
    family: "brand",
    summary: "Render the brand sheet: logos, colour, themes, type, voice and messaging.",
    description:
      "Draws the brand with the renderer templates use, in its own faces: a cover, every logo on its "
      + "ground, the colours with their jobs, each theme with its contrast table, the type roles and "
      + "scale, the voice and the messaging. Writes the PDF, one PNG per page and a contact sheet. A "
      + "source directory gets its sheet even with errors, so a failing pair can be seen.",
    usage: "vx brand preview [<brand>] [--locale <code>] [--out <dir>] [--dpi <n>] [--no-png]",
    positionals: [{ name: "brand", describe: "a brand directory, a .brand file or <name>@<range> (default: the workspace's brand, or the current directory)" }],
    flags: {
      locale: { type: "string", placeholder: "<code>", describe: "Which voice to show (default: the brand's default locale)." },
      out: { type: "string", placeholder: "<dir>", describe: "Where to write the sheet (default: out/brands/<name>/)." },
      dpi: { type: "number", placeholder: "<n>", describe: "Resolution of the page PNGs (default: 110)." },
      png: { type: "boolean", default: true, describe: "Rasterise the pages and the contact sheet; --no-png writes the PDF only." },
    },
    examples: ["vx brand preview brands/acme", "vx brand preview acme@^1 --locale de --out /tmp/acme-sheet"],
    load: () => import("../brand/preview.mjs").then((m) => m.cmdBrandPreview),
  },

  {
    name: "pack",
    family: "brand",
    summary: "Pack a brand source directory into one versioned .brand file.",
    description:
      "Runs the check, compiles the brand (tokens resolved, voice inlined) into manifest.json, "
      + "checksums every file and writes dist/<name>-<version>.brand. Removing a colour, theme role, "
      + "type style, font role, logo, asset or locale needs a major bump (BR-E009). --store also "
      + "puts it in the shared folder, where every template and workspace finds it by name.",
    usage: "vx brand pack <brand-dir> [--out <dir>] [--store] [--deterministic] [--strict]",
    positionals: [{ name: "brand-dir", required: true, describe: "the brand source directory holding brand.json" }],
    flags: {
      out: { type: "string", placeholder: "<dir>", describe: "Write the package here (default: dist/)." },
      store: { type: "boolean", describe: "Also put it in the shared folder (see `vx store`)." },
      install: { type: "boolean", describe: "The 0.1.0 name of --store." },
      deterministic: { type: "boolean", describe: "Fix entry order and timestamps so identical sources pack to identical bytes." },
      strict: { type: "boolean", describe: "Refuse placeholders, missing glyphs and unsourced proof." },
      "allow-breaking": { type: "boolean", describe: "Pack anyway when something was removed without a major bump (BR-E009)." },
    },
    examples: ["vx brand pack brands/acme --store", "vx brand pack brands/acme --deterministic --out dist"],
    load: () => import("../brand/pack.mjs").then((m) => m.cmdBrandPack),
  },

  {
    name: "install",
    family: "brand",
    summary: "Put a .brand file in the shared folder. `vx store` does the same for both kinds.",
    description:
      "Copies the package to brands/ in the shared folder ($VX_STORE_DIR, else "
      + "$XDG_DATA_HOME/verleihnix, else ~/.local/share/verleihnix; $VX_BRAND_HOME moves the brands on "
      + "their own). From then on \"acme@^1\" resolves to it from any template, workspace or tool, with "
      + "no brand folder copied anywhere.",
    usage: "vx brand install <file.brand>...",
    positionals: [{ name: "file.brand", variadic: true, required: true, describe: "packages written by `vx brand pack`" }],
    flags: {},
    examples: ["vx brand install dist/acme-1.0.0.brand"],
    load: () => import("../brand/commands.mjs").then((m) => m.cmdBrandInstall),
  },

  {
    name: "list",
    family: "brand",
    summary: "List the brands this directory can reach: the shared folder and nearby dist/ folders.",
    description:
      "Every .brand file a reference like \"acme@^1\" could resolve to from here, newest version first, "
      + "with where it was found.",
    usage: "vx brand list [--json]",
    positionals: [],
    flags: {},
    examples: ["vx brand list", "vx brand list --json"],
    load: () => import("../brand/commands.mjs").then((m) => m.cmdBrandList),
  },

  {
    name: "inspect",
    family: "brand",
    summary: "Show a brand: identity, colour, themes, type, logos, voice, messaging.",
    description:
      "Reads a .brand file, a name@range or a source directory and prints what it holds. --get prints "
      + "one value by dot path (a string as plain text, anything else as JSON) — the way a script, a "
      + "website build or an agent reads a tagline or a colour; --json prints the whole compiled brand.",
    usage: "vx brand inspect [<brand>] [--get <path>] [--json]",
    positionals: [{ name: "brand", describe: "a .brand file, <name>@<range> or a brand directory (default: the workspace's brand, or the current directory)" }],
    flags: {
      get: { type: "string", placeholder: "<path>", describe: "Print one value, for example tokens.color.ink or voice.en.messaging.taglines." },
    },
    examples: [
      "vx brand inspect acme@^1",
      "vx brand inspect acme --get voice.en.messaging.boilerplate.short",
      "vx brand inspect dist/acme-1.0.0.brand --json",
    ],
    load: () => import("../brand/commands.mjs").then((m) => m.cmdBrandInspect),
  },

  {
    name: "export",
    family: "brand",
    summary: "Write a brand out as plain files: CSS variables, JSON tokens, fonts, logos, BRAND.md.",
    description:
      "For everything that is not a vx template — a website, an app theme, a slide master, an agent's "
      + "context. Writes tokens.css (custom properties per theme), tokens.json, brand.json (the compiled "
      + "brand), BRAND.md (identity, voice and messaging as text) and copies the fonts, logos, assets "
      + "and docs.",
    usage: "vx brand export [<brand>] [--out <dir>] [--only <part,...>] [--force]",
    positionals: [{ name: "brand", describe: "a .brand file, <name>@<range> or a brand directory (default: the workspace's brand)" }],
    flags: {
      out: { type: "string", placeholder: "<dir>", describe: "Where to write (default: brand/<name>/)." },
      only: { type: "list", placeholder: "<part,...>", choices: ["css", "json", "md", "fonts", "logos", "assets", "docs"], describe: "Write only these parts." },
      force: { type: "boolean", describe: "Overwrite files in a directory that already has some." },
    },
    examples: ["vx brand export acme@^1 --out site/src/brand", "vx brand export acme --only css,logos"],
    load: () => import("../brand/export.mjs").then((m) => m.cmdBrandExport),
  },
];

const BY_KEY = new Map(COMMANDS.map((command) => [`${command.family ?? ""} ${command.name}`, command]));
const MAX_WORDS = Math.max(...COMMANDS.map((command) => command.name.split(" ").length));

export function findFamily(name) {
  return FAMILIES.find((family) => family.name === name) ?? null;
}

export function findCommand(family, name) {
  return BY_KEY.get(`${family ?? ""} ${name}`) ?? null;
}

/** Commands of one family, in table order. `null` gives the top-level commands. */
export function familyCommands(family) {
  return COMMANDS.filter((command) => command.family === (family ?? null));
}

/** "lm build", "doctor" - what help and the error envelope call a command. */
export function commandPath(command) {
  return command.family ? `${command.family} ${command.name}` : command.name;
}

function globalTakesValue(token) {
  if (token.startsWith("--")) {
    const flag = GLOBAL_FLAGS[token.slice(2)];
    return Boolean(flag) && flag.type !== "boolean";
  }
  if (token.length === 2) {
    const flag = Object.values(GLOBAL_FLAGS).find((entry) => entry.short === token[1]);
    return Boolean(flag) && flag.type !== "boolean";
  }
  return false;
}

/**
 * Split an argv into the command it names and the arguments that belong to it. Flags may sit
 * anywhere; the command words are the first non-flag tokens, matched longest name first so that
 * `lm template new` wins over a shorter name with the same head.
 *
 * @returns {{ kind: "root"|"family"|"command"|"unknown-family"|"unknown-command",
 *             family: string|null, command?: object, name?: string, argv: string[] }}
 */
export function resolveCommand(argv) {
  const words = [];
  const at = [];
  for (let i = 0; i < argv.length && words.length <= MAX_WORDS; i += 1) {
    const token = argv[i];
    if (token === "--") break;
    if (token.startsWith("-") && token !== "-") {
      if (!token.includes("=") && globalTakesValue(token)) i += 1;
      continue;
    }
    words.push(token);
    at.push(i);
  }

  const without = (count) => {
    const used = new Set(at.slice(0, count));
    return argv.filter((_, index) => !used.has(index));
  };

  const family = findFamily(words[0]);
  const offset = family ? 1 : 0;
  const tail = words.slice(offset);

  for (let take = Math.min(MAX_WORDS, tail.length); take >= 1; take -= 1) {
    const command = findCommand(family ? family.name : null, tail.slice(0, take).join(" "));
    if (command) {
      return { kind: "command", family: command.family, command, argv: without(offset + take) };
    }
  }

  if (family) {
    if (tail.length === 0) return { kind: "family", family: family.name, argv: without(1) };
    return { kind: "unknown-command", family: family.name, name: tail[0], argv: without(1) };
  }
  if (words.length === 0) return { kind: "root", family: null, argv };
  return { kind: "unknown-family", family: null, name: words[0], argv };
}
