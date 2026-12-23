// The long form of every catalogued diagnostic: what trips it, what the engine actually
// checks (which command, which pass, which file or field), and what fixes it. `vx lm explain`
// prints these so an agent never needs the source to understand a code. Derived by reading the
// code that raises each one — keep this in step with src/check, src/build and src/pkg.

import { BRAND_STRICT_PROMOTES, CATALOGUE, STRICT_PROMOTES } from "./diagnostics.mjs";

/** @typedef {{ triggers: string, checks: string, fix: string }} Explanation */

/** @type {Record<string, Explanation>} */
export const EXPLANATIONS = {
  // --- data file -----------------------------------------------------------
  "LM-E001": {
    triggers:
      "A block in a page entry's `blocks` array is not an object, has no `type`, or names a type the "
      + "template does not declare. Block types are vocabulary the template owns; a data file never "
      + "invents one.",
    checks:
      "`vx lm check`, rule `unknown-block` (src/check/rules.mjs): every `pages[i].blocks[j].type` is "
      + "looked up in the keys of the content schema's `$defs.blocks`. `vx lm build` raises the same code "
      + "from `ctx.renderBlocks()` when the entry module's `blocks` export has no function under that "
      + "name. The pointer is `/pages/<i>/blocks/<j>/type`; the hint lists the declared types.",
    fix:
      "Change `type` to one the template declares — `vx lm vocab` lists them, `vx lm vocab <type>` "
      + "prints the props with an example. A visual idea the vocabulary lacks is a template change: ask "
      + "the template coder rather than approximating it in the data file.",
  },
  "LM-E002": {
    triggers:
      "A field violates the JSON Schema that describes it. Three schemas apply: the engine's envelope "
      + "(schema/envelope.schema.json — `template`, `locale`, `slug`, `pages` are required, no unknown "
      + "top-level keys, `sources[]` items take only `claim`, `source`, `checked`, `kind`, `pages`), the "
      + "layout's `$defs.layouts.<layout>` for a page entry, and the block's `$defs.blocks.<type>`. The same "
      + "code covers a data file that is not valid JSON, a `source` file that does not exist, a difference "
      + "found by `check --pair`, and — for the template coder — a manifest, label file or content schema "
      + "that fails `vx lm template check`.",
    checks:
      "`vx lm check`, rule `schema` (src/check/rules.mjs) validates with ajv in three passes: the whole "
      + "file against the envelope, then each page entry against its layout schema (errors inside "
      + "`blocks` are deferred), then each block against its type schema. Every ajv error becomes one "
      + "diagnostic whose path is the JSON pointer of the offending field and whose message names the "
      + "keyword that failed (required, type, enum, maxItems, additionalProperties, pattern …).",
    fix:
      "Correct the named field so it matches the allowed type, range or item count; for an unknown key "
      + "rename or remove it. `vx lm vocab envelope` prints the top-level shape, `vx lm vocab <block>` "
      + "and `vx lm vocab <layout>` print the props of the thing the pointer lands in.",
  },
  "LM-E003": {
    triggers:
      "A string that is an asset reference — the schema marks the property `vx.asset: true` (or "
      + "`format: \"vx-asset\"`), or the property is named like a file (`image`, `photo`, `logo`, `src`, "
      + "`…Icon` …), or the value sits under the package's assets root or ends in an image or font "
      + "extension — names a file that exists neither under the package's assets root nor under the "
      + "workspace's `assets/` directory.",
    checks:
      "`vx lm check`, rule `missing-asset` (src/check/rules.mjs) walks pages, blocks and `meta` with the "
      + "schema's verdict on each property and matches the value against the `assets/` entries of the "
      + ".lm (both `assets/x.png` and `x.png` spellings) and against the files under the workspace's "
      + "`assets/` directory, by path relative to it. `vx lm build` resolves `ctx.asset(rel)` the same way "
      + "(src/build/render.mjs) and throws this code when the file is absent or the path escapes both "
      + "roots. A placeholder in an asset field is a hard error here, not LM-W005: the field is a path, "
      + "not copy.",
    fix:
      "`vx lm inspect <file.lm>` lists the assets the package carries; point the field at one of them, "
      + "or put the magnet's own imagery under the workspace's `assets/` and name it by its path relative "
      + "to that directory, or drop the field. The package carries the brand's imagery, the workspace the "
      + "magnet's.",
  },
  "LM-E004": {
    triggers:
      "During a build, a page entry whose layout declares `flow: false` — and which does not itself set "
      + "`flow: true` — measured to more than one physical page. The body budget (page height minus the "
      + "layout's body top and bottom) was exceeded.",
    checks:
      "`vx lm build`, pass 1 (src/build/render.mjs `collectOverflow`): the child renders the document "
      + "with a probe in every page and records the physical `start`/`end` of each entry. Any non-flowing "
      + "entry with `end > start` is LM-E004 with `meta.pages`, `meta.budgetPt` and — when the last block "
      + "cannot split — `meta.lastBlock`; the same span appears in `overflow[]` of `<slug>.report.json`. "
      + "`--allow-overflow` lowers it to a warning; on a page that still carries LM-W005 placeholders the "
      + "orchestrator lowers it too, because the copy is not written yet. `vx lm template check` raises it "
      + "for a preset that spills. The PDF is written regardless, so you can look at the spill.",
    fix:
      "In this order: move a block to a neighbouring page entry; split the entry into two entries with "
      + "their own ids; set `\"dense\": true` on a block that honours it; cut copy last (it trips LM-W006 "
      + "against the source and needs the reviewer). Never fix an overflow by editing the template.",
  },
  "LM-E005": {
    triggers:
      "The template needs a label key (the manifest's declared list, otherwise every key of the default "
      + "locale's label file) that the data file's locale does not carry and the data file's own `labels` "
      + "object does not supply.",
    checks:
      "`vx lm check`, rule `missing-label` (src/check/rules.mjs): the package's label files are read for "
      + "every locale, keys are flattened to dotted paths, the required set for the file's `locale` is "
      + "computed, then the locale's own keys and the flattened `labels` overrides are subtracted. Each "
      + "remaining key is one diagnostic at `/labels/<key>`.",
    fix:
      "Add `\"<key>\": \"…\"` under the data file's `labels` (it is merged over the locale file at build "
      + "time), set `locale` to one the template ships a complete label file for, or ask the template "
      + "coder for the missing translation.",
  },
  "LM-E006": {
    triggers:
      "`vx lm build --verify`: a string from the data file cannot be found in the text extracted from the "
      + "rendered PDF on the pages its entry occupies — a glyph the font subset lacks, copy pushed off the "
      + "page, or a PDF that yields no text at all.",
    checks:
      "After pass 2 the child opens its own PDF with pdfjs (src/build/verify.mjs), extracts the text of "
      + "every page, and looks for each collected string within the entry's measured page span using "
      + "three progressively blunter projections (normalised, letter-spaced, loose). Found on another "
      + "page → warning (`meta.foundOn`); a derived string whose every character appears elsewhere → "
      + "warning; otherwise an error naming the suspect characters in `meta.suspects`. A document with no "
      + "extractable text at all is one error with `path: null`.",
    fix:
      "Replace the characters the hint names with ones the font renders, or move the string into its own "
      + "block so it lands on the expected page. A whole document without text means the font subset was "
      + "lost: rebuild the magnet on its own. Persistent glyph loss is a font problem for the template "
      + "coder, not a data-file edit.",
  },
  "LM-E008": {
    triggers:
      "Two data files in the workspace's content directory declare the same `slug`. The slug names the "
      + "PDF and the report, so the second build would overwrite the first.",
    checks:
      "`vx lm check` reads the `slug` of every `*.json` in the workspace's `contentDir` "
      + "(src/check/index.mjs `collectSlugs`) and, for the file being checked, rule `duplicate-slug` "
      + "reports at `/slug` when another file claims it, naming that file in the message.",
    fix:
      "Give one of the two magnets its own slug and rename its file to match (`content/<slug>.json`).",
  },
  "LM-E009": {
    triggers:
      "The data file's `template` reference (`<customer>/<template>@<range>`) is malformed, names a "
      + "different package than the workspace resolves, or the resolved package version does not satisfy "
      + "its range.",
    checks:
      "`vx lm check`, rule `template-version` (`checkTemplateRef` in src/workspace/resolve.mjs): the "
      + "reference is parsed, its name compared with the resolved manifest's `name`, then "
      + "`semver.satisfies(manifest.version, range)` is evaluated with prereleases included. Reported at "
      + "`/template` with the resolved version and the range in `meta`.",
    fix:
      "Set `template` to `<name>@^<major>` of the package the workspace resolves, or pin the older "
      + "package in vx.config.json. `vx lm inspect <new.lm> --changes <old.lm>` lists what a major bump "
      + "actually moved, so you know whether the file needs editing.",
  },
  "LM-E010": {
    triggers:
      "More page entries carry a `toc` object than a contents layout declares it can list. The listing is "
      + "derived from those entries, so the author cannot see it overflow until it does.",
    checks:
      "`vx lm check`, rule `contents-capacity` (src/check/rules.mjs): counts entries with `toc`, then for "
      + "every entry whose layout has role `contents` compares the count with the layout's `capacity` "
      + "(manifest `capacity`, manifest `vx.capacity`, or the layout schema's `vx.capacity`). A layout "
      + "that declares no capacity is never reported.",
    fix:
      "Remove `toc` from enough entries, or add a second entry of the contents layout right after the "
      + "first so the listing continues there.",
  },
  "LM-E011": {
    triggers:
      "Two entries in `pages` share an `id`. Ids address entries in `sources[].pages`, in `ctx.pages.byId` "
      + "and in the build report, so they must be unique within the file.",
    checks:
      "`vx lm check`, rule `duplicate-page-id` (src/check/rules.mjs): a single pass over `pages` keeps the "
      + "first index of every id and reports each later occurrence at `/pages/<i>/id`.",
    fix: "Give the later entry a new `id` and update any `sources[].pages` that meant it.",
  },
  "LM-E012": {
    triggers:
      "A page entry's `layout` names a layout that neither the manifest's `layouts[]` nor the content "
      + "schema's `$defs.layouts` declares.",
    checks:
      "`vx lm check`, rule `unknown-layout` (src/check/rules.mjs) reports at `/pages/<i>/layout` with the "
      + "declared ids and roles in the hint. `vx lm build` throws the same code when it resolves the "
      + "entry's geometry (src/build/render.mjs `layoutGeometry`) or its renderer.",
    fix:
      "Set `layout` to one the template declares; `vx lm vocab` lists them with their roles and "
      + "`vx lm vocab <layout>` prints what each one takes.",
  },
  "LM-E013": {
    triggers:
      "A page entry sets `flow: true` but its layout is declared `flow: false` in the manifest — the "
      + "layout renders exactly one physical page.",
    checks:
      "`vx lm check`, rule `flow-forbidden` (src/check/rules.mjs): for every entry with `flow === true` "
      + "the manifest layout is looked up; if its `flow` is not `true` the entry is reported at "
      + "`/pages/<i>/flow`.",
    fix:
      "Remove `flow` from the entry and cut the copy until it fits, split it into two entries, or move the "
      + "copy into a layout whose `flow` is true.",
  },

  // --- package -------------------------------------------------------------
  "LM-E101": {
    triggers:
      "A .lm cannot be trusted as an archive: the file is unreadable, it has no `manifest.json` at its "
      + "root, the manifest is not JSON, an entry path is absolute, contains `..` or a backslash, or a "
      + "manifest path (`entry`, `schema`, a label file …) resolves outside the package.",
    checks:
      "`readArchive` and `loadPackage` (src/pkg/archive.mjs, src/pkg/load.mjs) on every command that "
      + "opens a package; `safeJoin` before extraction and in `vx lm unpack`; `insidePackage` in the "
      + "build child (src/build/child.mjs) before the entry module is imported.",
    fix:
      "Re-pack the template from its source directory with `vx lm pack <template-dir>`. Never hand-edit "
      + "an archive.",
  },
  "LM-E102": {
    triggers:
      "An archive entry's bytes do not hash to the SHA-256 recorded in the manifest's `files` map, an "
      + "entry the manifest lists is missing, or an entry is present that the manifest does not list.",
    checks:
      "`verifyChecksums` in src/pkg/load.mjs, run before a package is extracted or cached — on `build`, "
      + "`check`, `new`, `init`, `skill`, `vocab`, `unpack` — hashes every entry in sorted order and "
      + "compares it with `manifest.files`; the extraction cache is validated the same way.",
    fix: "Re-pack the template from its source directory; the archive no longer matches its manifest.",
  },
  "LM-E103": {
    triggers:
      "The entry module breaks the template contract: it does not export `layouts` or `blocks`, exports "
      + "`document` that is not a function or returns a non-object, a layout's `render()` does not return a "
      + "`<Page>`, the module imports something the engine does not provide or throws while loading, or "
      + "the measured pass and the final render disagree on where entries land. `vx lm template check` "
      + "also uses it for a preset that fails to build for a reason the build does not name — a layout or "
      + "a block that throws mid-render — and for a template that did not pack without saying why.",
    checks:
      "`vx lm pack` and `vx lm template check` (step `entry`) import the entry module under the build "
      + "hooks and inspect the exports. `vx lm build`'s child (src/build/child.mjs) checks the exports "
      + "again, checks every element a layout returns (src/build/render.mjs), and after pass 2 compares the "
      + "page map it measured with the one it rendered (`assertConverged`). `vx lm template check` step "
      + "`build` (src/pkg/lint.mjs) builds every preset and reports an unclassified failure at the preset "
      + "file.",
    fix:
      "Template coder: export `layouts` and `blocks` from the manifest's `entry`; return a `<Page>` from "
      + "every `render(page, ctx)`; import only `react`, `@react-pdf/renderer` and relative modules; and "
      + "keep a layout's height independent of `ctx.pages.total` and `ctx.toc[].page`, which are null in "
      + "pass 1. For a preset that throws, build it on its own with `vx lm build --verbose` to see the "
      + "child's stack.",
  },
  "LM-E104": {
    triggers:
      "Template code reached for I/O — `node:fs`, `node:net`, `node:http(s)`, `node:child_process`, "
      + "`node:worker_threads`, `node:vm`, `fetch` (anything but `data:`/`blob:`), `XMLHttpRequest`, "
      + "`WebSocket` — at import time or during a render.",
    checks:
      "The build child registers module hooks (src/build/hooks.mjs) that resolve those builtins to stubs "
      + "(src/build/stubs.mjs) whose every export throws this code, and replaces the network globals. "
      + "`vx lm pack` and `vx lm template check` load the entry module under the same hooks, so a "
      + "module-scope read fails at pack time.",
    fix:
      "Template coder: take what the page needs from `ctx` — `ctx.asset(rel)`, `ctx.font(rel)`, "
      + "`ctx.tokens`, `ctx.labels` — and move any module-scope file read into `tokens.json` or the data "
      + "file. A render is pure.",
  },
  "LM-E105": {
    triggers:
      "`vx lm pack` found a previous version of the same package in the output directory and the new "
      + "version removes or renames a layout, a block, a label key or a schema-required field without "
      + "bumping the major.",
    checks:
      "`vx lm pack` (src/pkg/pack.mjs) diffs the new manifest, content schema and label files against the "
      + "highest previous version in `--out` (the same diff `vx lm inspect --changes` prints); any change "
      + "classified `major` while the version's major is unchanged is reported at `version`, with the "
      + "changes in `meta.changes`. `--allow-breaking` turns it into a warning.",
    fix:
      "Template coder: bump the major in template.json, or restore the removed layout, block, key or "
      + "field. Pass `--allow-breaking` only when nothing downstream pins the old version.",
  },
  "LM-E107": {
    triggers:
      "The manifest has no `guide` field, or the file it names does not exist. The guide is the "
      + "hand-written half of the authoring skill; without it there is nothing to emit.",
    checks:
      "`validateManifest` (src/pkg/manifest.mjs), `vx lm pack`'s reference check and `vx lm template "
      + "check` step `files` look for the field and the file; `vx lm skill` raises it when the package "
      + "carries no guide text.",
    fix:
      "Template coder: add `\"guide\": \"SKILL.md\"` to template.json and write the guide, with a "
      + "`<!-- vx:reference -->` marker where the generated reference belongs.",
  },
  "LM-E108": {
    triggers:
      "An editorial rule asks a text-only reviewer to count, compute or compare dates, a scored rule has "
      + "no criteria ladder (fewer than two) or no threshold in (0, 1], or a rule's `appliesTo` names a "
      + "role no layout of the template has.",
    checks:
      "`checkEditorialRules` (src/pkg/manifest.mjs) matches every rule's `question` against the forbidden "
      + "patterns and is run by `vx lm pack` and `vx lm template check`; the lint's step `editorial` adds "
      + "the criteria, threshold and role checks. Reported at `template.json#/editorial/<i>/…`.",
    fix:
      "Template coder: rephrase the rule as a judgement one page answers by being read, and move "
      + "counting, arithmetic and date comparisons into a `check` rule. Give a scored rule 3–5 named "
      + "criteria and a threshold.",
  },
  "LM-E109": {
    triggers:
      "A layout is declared in the manifest's `layouts[]` but the entry module's `layouts` export has no "
      + "key of that id, or the content schema has no `$defs.layouts.<id>` — or the reverse: the module "
      + "exports a layout the manifest does not declare.",
    checks:
      "`vx lm template check` step `vocabulary` (src/pkg/lint.mjs) cross-checks the three lists: manifest "
      + "ids, exported keys, schema definitions. `vx lm build` throws the same code when a data file uses "
      + "a declared layout the module cannot render (src/build/render.mjs `missingLayout`).",
    fix:
      "Template coder: export `<id>: { render(page, ctx) }` and add `$defs.layouts.<id>` to the content "
      + "schema, or remove the layout from the manifest.",
  },
  "LM-E110": {
    triggers:
      "A block type exists in the content schema's `$defs.blocks` but the entry module's `blocks` export "
      + "has no function for it, or a block is exported that the schema does not describe.",
    checks:
      "`vx lm template check` step `vocabulary` (src/pkg/lint.mjs) compares the keys of `$defs.blocks` "
      + "with the keys of the exported `blocks` object in both directions.",
    fix:
      "Template coder: keep `$defs.blocks` and the `blocks` export in step — add the function or the "
      + "schema definition (with `vx.useWhen`), or drop both.",
  },
  "LM-E111": {
    triggers:
      "A label key is defined in some locale files but missing from another, or the template source "
      + "reads a label (`labels.<key>`, `labels[\"<key>\"]`, `L.<key>`, `L[\"<key>\"]`) that a locale "
      + "file does not define.",
    checks:
      "`vx lm template check` step `labels` (src/pkg/lint.mjs): every locale's label file is loaded, the "
      + "union of keys is taken, and every key present in two or more locales but absent from one is "
      + "reported; then every `.mjs`/`.js` file under the template directory is scanned for label reads "
      + "and each key missing from any locale is reported at `<labels file>#/<key>`.",
    fix:
      "Template coder: add the key to every locale file the manifest lists. A string the renderer prints "
      + "that no locale defines cannot be translated or overridden per magnet.",
  },
  "LM-E112": {
    triggers:
      "A file the manifest names is not on disk: the `entry` module, the content `schema`, a locale's "
      + "label file, a font in `fonts[]`, a preset file, or `assetsRoot` is not a directory. Also: the "
      + "entry module imports a specifier that does not resolve, or a layout calls `ctx.font(rel)` with a "
      + "path that is missing or leaves the package.",
    checks:
      "`vx lm pack` `checkReferences` and `vx lm template check` step `files` (src/pkg/lint.mjs) stat "
      + "every path the manifest names before anything is hashed; the build child's font resolver "
      + "(src/build/render.mjs `resolverUnder`) raises it at render time.",
    fix:
      "Template coder: add the missing file under the package at the path the manifest names, or drop "
      + "its entry from the manifest. A template has no node_modules of its own — ship the file inside the "
      + "template directory.",
  },
  "LM-E113": {
    triggers:
      "An entry in the template's inventory.json does not carry exactly one of `file` (the path in the "
      + "template directory the asset became) and `omitted` (why it was deliberately left behind): it has "
      + "neither, it has both, or its `omitted` reason is empty. An entry that is neither on disk nor "
      + "explained is the asset nobody decided about — the failure the inventory exists to prevent.",
    checks:
      "`vx lm template check` step `inventory` (src/pkg/inventory.mjs) reads inventory.json beside "
      + "template.json and validates it against schema/inventory.schema.json — a shape error (a missing "
      + "`id`, `name` or `kind`, an unknown `kind` or field, two entries with one `id`) is LM-E002 with a "
      + "pointer into the file — then tests every entry for this rule, reported at "
      + "`inventory.json#/assets/<i>` (`…/omitted` for an empty reason). `vx lm pack` runs the same lint "
      + "and writes nothing while it fails.",
    fix:
      "Template coder: if the asset shipped, keep `file` and delete `omitted`; if it was not taken, delete "
      + "`file` and say why in `omitted`, in a sentence a reviewer can check (\"a 4 MB original; "
      + "the cover ships the 1200 px JPEG made from it\"). Never delete the entry itself: the "
      + "list is the record of what the design had.",
  },
  "LM-E114": {
    triggers:
      "An inventory entry's `file` is not a file inside the template directory: nothing is at that path, "
      + "it is a directory, or the path is absolute or climbs out with `..` (or through a symlink). `file` "
      + "is relative to the template directory — `assets/backdrops/cover.jpg`, `template/lib.mjs` — not "
      + "to the assets root that `ctx.asset()` takes.",
    checks:
      "`vx lm template check` step `inventory` (src/pkg/inventory.mjs) resolves every `file` against the "
      + "template directory, refuses one that lands outside it, and stats the rest. Reported at "
      + "`inventory.json#/assets/<i>/file`; when the path does exist under the assets root, the hint and "
      + "`meta.meant` give the spelling that would match. `vx lm pack` writes nothing while it fails.",
    fix:
      "Template coder: pull the asset to the path the entry names, or correct the path; if it was "
      + "deliberately not taken, replace `file` with `omitted` and the reason. A mark or an icon redrawn as "
      + "path data names the module it became, e.g. `template/lib.mjs`.",
  },

  // --- content shape -------------------------------------------------------
  "LM-E201": {
    triggers:
      "A data file is a JavaScript module (`.mjs`, `.js`, `.cjs`, `.jsx`) rather than JSON — a legacy "
      + "spec — or, for the template coder, a preset file does not parse as JSON.",
    checks:
      "`vx lm check` (src/check/index.mjs) reports every module-named file in the content directory; "
      + "`check --pair` refuses a module on either side (src/check/pair.mjs); `vx lm template check` step "
      + "`presets` reports a preset that is not valid JSON.",
    fix:
      "Convert the spec with `vx lm migrate <spec.mjs>`, check the JSON it writes, then delete the "
      + "module. A lead magnet is one JSON file.",
  },
  "LM-E202": {
    triggers:
      "The data file's `locale` (or the locale asked for with `--locale`, or the workspace default) has "
      + "no entry in the template manifest's `locales[]`, so there is no label file to render with.",
    checks:
      "`resolveLocale` (src/workspace/resolve.mjs) — used by `vx lm check` rule `unsupported-locale`, by "
      + "`vx lm new`, and by the build child before it loads labels — looks the code up in "
      + "`manifest.locales`; reported at `/locale` with the available codes.",
    fix:
      "Set `locale` to one the template lists (`vx lm list` and `vx lm inspect` show them), or ask the "
      + "template coder for a label file for this locale.",
  },

  // --- warnings ------------------------------------------------------------
  "LM-W001": {
    triggers:
      "Two ways. `vx lm build` measured a physical page that no page entry covers — a genuinely blank "
      + "page, usually left when a block that cannot split no longer fit and jumped. `vx lm check --strict` "
      + "guesses at the shape that causes it: a non-flowing entry with five or more blocks whose last block "
      + "is declared `vx.wrap: false`.",
    checks:
      "Build: after pass 1, `collectPageGaps` (src/build/render.mjs) walks physical pages `1..total` and "
      + "reports any page outside every entry's `start..end`, naming the entry before it and its "
      + "unsplittable last block in `meta`. Check: rule `unsplittable-last` (src/check/rules.mjs), only "
      + "under `--strict`, with `meta.measured: false` — the build's measurement is the one to trust.",
    fix:
      "Move the block that cannot split above another block, or cut copy from the page before the blank "
      + "one. Do not reshuffle pre-emptively on the check's guess; build first and act on the measured "
      + "page.",
  },
  "LM-W002": {
    triggers:
      "A page entry whose layout has role `body` carries blocks but none of them is a figure — no block "
      + "type the schema marks `vx.figure: true` — and none is a structured block (table, check, steps, "
      + "fields, timeline, gantt) that already carries the argument.",
    checks:
      "`vx lm check`, rule `body-figure` (src/check/rules.mjs): for every entry with role `body` and a "
      + "non-empty `blocks`, the block types are checked against the structured set and against the "
      + "schema's `vx.figure` flags; the hint names the template's figure blocks (`meta.figures`).",
    fix:
      "Consider whether one argument the page makes in prose — usually the one that lists magnitudes — "
      + "would land harder as one of the template's figure blocks. It is a suggestion, not a gate.",
  },
  "LM-W003": {
    triggers:
      "A page prints a figure — a number with a unit (%, €, hours, days, controls …) or a magnitude of "
      + "four or more digits — and nothing in `sources[]` covers it: the page's `id` is in no entry's "
      + "`pages`, and no entry's `claim` contains the figure. Years, dates, clause and article numbers, "
      + "step indices, `kicker`/`id`/`date` fields, `toc` titles and the product's own ledger and "
      + "scorecard blocks are ignored.",
    checks:
      "`vx lm check`, rule `unsourced-figure` (src/check/rules.mjs): collects every non-derived string on "
      + "pages whose role is not `cover` or `closing`, extracts figures with `figuresIn`, then tests "
      + "coverage against `sources[].pages` and `sources[].claim`. Reported once per figure on the first "
      + "page that prints it, with every page it reaches in `meta.pages`. Promoted to an error under "
      + "`--strict`.",
    fix:
      "Add an entry to `sources`: `{ \"claim\": \"<the figure as printed>\", \"source\": \"<who published "
      + "it>\", \"checked\": \"YYYY-MM-DD\", \"kind\": \"statutory|product|market\", \"pages\": [\"<page id>\"] }` "
      + "— or cut the figure. `vx lm vocab envelope` prints the exact shape.",
  },
  "LM-W004": {
    triggers:
      "The packed archive is larger than 15 MB. Above 25 MB `vx lm pack` refuses to write it at all, with "
      + "the same code as an error.",
    checks:
      "`vx lm pack` (src/pkg/pack.mjs) measures the finished zip before writing "
      + "`dist/<customer>-<template>-<version>.lm` and compares it with the two thresholds.",
    fix:
      "Template coder: drop assets no layout references and font weights no layout uses, compress "
      + "backdrops to JPEG at 1200 px or less, and move anything larger out of the package.",
  },
  "LM-W005": {
    triggers:
      "Placeholder text is still in the file: any string under `pages`, `meta`, `labels` or `sources` "
      + "containing `TODO`, `TKTK`, `lorem ipsum` or `<placeholder>`. `vx lm new` seeds every authored "
      + "field this way; shipping one is the failure mode.",
    checks:
      "`vx lm check`, rule `placeholder` (src/check/rules.mjs), grouped one diagnostic per page entry with "
      + "every pointer in `meta.pointers`. `vx lm build` runs the same check first, lowers an LM-E004 on a "
      + "page that still holds placeholders to a warning, and under `--strict` refuses to render. Promoted "
      + "to an error under `check --strict` too.",
    fix:
      "Replace every placeholder with copy from the source (`meta.pointers` lists them all); "
      + "`build --strict` refuses to ship a document that still carries one.",
  },
  "LM-W006": {
    triggers:
      "With a `source` recorded in the data file (or `--source <file>` given), a string in the data file "
      + "does not occur in the author's source text — the sentence was rewritten, condensed or invented. "
      + "Strings the schema marks `vx.derived` are exempt; short strings are not, because dates, counts and "
      + "stat values are exactly the copy that must not drift.",
    checks:
      "`vx lm check` → `fidelityReport` (src/check/fidelity.mjs): every collected string is normalised "
      + "(whitespace, quotes, dashes, case folded) and must occur on word boundaries inside one source "
      + "paragraph; a miss is scored against the nearest source sentence, named in the message as "
      + "`closest`. Reported at the string's pointer; promoted to an error under `--strict`.",
    fix:
      "Restore the source sentence verbatim, or — if the edit is wanted — have the reviewer approve it and "
      + "update the source file so the two agree.",
  },
  "LM-W007": {
    triggers:
      "With a source recorded, a paragraph of the source text (four words or more) was not placed on "
      + "any page: fewer than 90 % of its words reached the data file.",
    checks:
      "`vx lm check` → `fidelityReport` (src/check/fidelity.mjs) splits the source into paragraphs, "
      + "skips those under four words, and counts a paragraph as placed when its coverage across all "
      + "collected strings reaches 0.9. Reported once per paragraph with the source path as `path` and "
      + "the paragraph's index and text in `meta`.",
    fix:
      "Place the paragraph in a page entry, or record in the data file's `notes` why it was left out so "
      + "the next author does not re-add it.",
  },
  "LM-W008": {
    triggers:
      "A block type in the content schema — or a layout in the manifest — is used by none of the "
      + "template's presets, so nothing in `vx lm pack` ever renders it.",
    checks:
      "`vx lm template check` step `presets` (src/pkg/lint.mjs) collects every layout and block type used "
      + "across every preset's `pages` and reports each declared one that never appears. An error under "
      + "`template check --strict`.",
    fix:
      "Template coder: add one instance of the block (or a page of the layout) to a preset so it is "
      + "built on every pack and authors meet it, or drop it from the schema.",
  },
  "LM-W009": {
    triggers:
      "With two or more locales, a label key exists in exactly one locale file — dead weight, or a "
      + "translation that was never made.",
    checks:
      "`vx lm template check` step `labels` (src/pkg/lint.mjs) takes the union of keys across all locale "
      + "files and reports every key with a single owner at `<labels file>#/<key>`. An error under "
      + "`template check --strict`.",
    fix: "Template coder: add the key to every other locale file, or delete it from this one.",
  },
  "LM-W010": {
    triggers:
      "After the final render, a text box that is part of an entry's flow (not `fixed`, not absolutely "
      + "positioned) ends more than 0.5 pt below the bottom edge of its layout's body box — the renderer "
      + "painted it over the footer instead of breaking the page. Every entry can still land on the "
      + "right page while this is true. Block content is always checked; text a layout draws itself "
      + "only on `role: \"body\"` pages, so a cover's footer row or a closer's sign-off at the trim "
      + "never fires.",
    checks:
      "`vx lm build`, after pass 2: the child flattens the tree @react-pdf laid out into page-absolute "
      + "boxes (src/build/boxes.mjs `flattenBoxes`) and `collectGeometry` compares every glyph-bearing "
      + "text box's bottom edge with `page.h − body.bottom` of the entry that owns that physical page. "
      + "Reported at `/pages/<i>` with the overshoot, the limit, the block type and the box in `meta`; "
      + "`vx lm build --dump-boxes` writes the same list as `<slug>.boxes.json`. An error under "
      + "`--strict`.",
    fix:
      "Cut copy from the page entry, or move the named block to the next page entry so the renderer has "
      + "room to break before it. Text that belongs to no block is the layout's own chrome: the template "
      + "coder keeps it inside the body box or marks it `fixed`.",
  },
  "LM-W011": {
    triggers:
      "After the final render, two glyph-bearing text boxes on one physical page overlap by more than "
      + "1 pt in both axes — typically a block that cannot wrap was boxed from the line count its text "
      + "had before a page break, and the next text was painted over its tail.",
    checks:
      "`vx lm build`, after pass 2: `collectGeometry` (src/build/boxes.mjs) takes the flow text boxes of "
      + "each page pairwise and reports every pair whose horizontal and vertical overlap both exceed "
      + "1 pt, with both boxes and the block types in `meta`. Reported once per pair at `/pages/<i>`; "
      + "`--dump-boxes` shows the boxes. An error under `--strict`.",
    fix:
      "Cut copy from the page entry so the block that was boxed short fits above the page break, or "
      + "move it to the next page entry. Only reproducible at a page boundary, so re-check after every "
      + "edit that shifts the page.",
  },
  "LM-W012": {
    triggers:
      "A `fixed` element (a running header or footer) has at least one child with a `render` prop and "
      + "at least one without. @react-pdf re-resolves the dynamic children on every page and has been "
      + "seen to drop the static siblings, so a footer prints only its folio.",
    checks:
      "`vx lm build`, after pass 2: `collectFixedMixes` (src/build/boxes.mjs) walks the laid-out tree of "
      + "every page and flags each `fixed` node whose children are split between `render` and static; "
      + "findings are folded to one per entry and shape. Reported at `/pages/<i>` with the counts in "
      + "`meta`.",
    fix:
      "Template coder: give every child of the fixed element a `render` prop — wrap the static text in "
      + "`render: () => …` — or none of them. Nothing in the data file causes or cures this.",
  },
  "LM-W014": {
    triggers:
      "The template source directory has no inventory.json beside template.json, so nothing records "
      + "which assets the design had and which of them the template carries. A warning, not an error, so "
      + "a template from before the rule still packs. An unpacked .lm never has one: pack leaves the "
      + "inventory out, because it records the port and an author never needs it.",
    checks:
      "`vx lm template check` step `inventory` (src/pkg/inventory.mjs) looks for the file and stops "
      + "there: without a list there is nothing to tick off, so LM-W015 is never raised alongside it. An "
      + "error under `template check --strict`; `vx lm pack` reports it and packs.",
    fix:
      "Template coder: `get_metadata` the design's frames (or read the renderer being ported) and write "
      + "inventory.json: `{ \"source\": \"figma:<fileKey>\", \"assets\": [ { \"id\": \"12:345\", \"name\": "
      + "\"Cover photo\", \"kind\": \"raster\", \"file\": \"assets/backdrops/cover.jpg\" }, { \"id\": "
      + "\"12:346\", \"name\": \"Hero glow\", \"kind\": \"vector\", \"omitted\": \"a blur react-pdf cannot "
      + "draw\" } ] }` — one entry per image, icon, vector and logo; `kind` is raster, vector, logo, icon, "
      + "photo, font or other; `usedIn` may say where the design uses it. `vx lm template new` writes a "
      + "starting one.",
  },
  "LM-W015": {
    triggers:
      "A file under the template's assets root (the manifest's `assetsRoot`) is named by no inventory "
      + "entry's `file`: it ships in every package without being on the list — an asset the design never "
      + "had, or one nobody ticked off. Dotfiles, Markdown (README.md, notes) and anything `pack` does not "
      + "carry are ignored; fonts outside the assets root are never scanned.",
    checks:
      "`vx lm template check` step `inventory` (src/pkg/inventory.mjs) walks the assets root the way "
      + "`pack` collects it and compares each file with the entries' `file` paths, both relative to the "
      + "template directory. Reported once per file, at the file's path, and only when inventory.json "
      + "exists with an `assets` list. An error under `template check --strict`.",
    fix:
      "Template coder: add `{ \"id\", \"name\", \"kind\", \"file\": \"assets/…\" }` for the file to "
      + "inventory.json, or delete the file if no layout or block uses it.",
  },
  "LM-W016": {
    triggers:
      "`vx lm template check --stress` rendered a block at an offset down the body and it broke there "
      + "in one of four ways: it prints below the body's bottom edge (overflow), prints text over other "
      + "text — its own, the next block's, or the layout's (overlap), leaves a page that shows nothing "
      + "but the running header and footer (blank), or is handed copy the renderer never lays out "
      + "(missing). Moving to the next page whole, or splitting cleanly across it, is correct and never "
      + "fires. The usual causes near the bottom edge: react-pdf keeps a block whose first row cannot "
      + "split on a page it does not fit on and squeezes it into the space left, so its lines print past "
      + "the footer and over each other, and the build reports only a spill; a bottom margin or padding "
      + "that no longer fits is carried onto a page of its own; an absolutely positioned child leaves the "
      + "block's box.",
    checks:
      "`vx lm template check --stress` (src/pkg/stress.mjs, src/build/stress.mjs), after the preset "
      + "build. Each block's largest preset instance gets one document and one build child; every layout "
      + "a preset fills with `blocks` is a host, its own preset entry the page. Per offset the entry's "
      + "blocks are an engine spacer, the block, and an engine witness line standing in for the next "
      + "block. The offsets run from the end of the layout's head to the body's bottom edge every "
      + "`--stress-step` points (24 by default), plus the two offsets either side of where the block's "
      + "box and its painted content meet the edge. The laid-out tree is read as W010 and W011 read it, "
      + "with the same tolerances, but on what is painted — a squeezed text's box is 0 pt tall while its "
      + "lines still print — and copy counts as missing when the block gave it to the renderer and no "
      + "laid-out line carries it. One diagnostic per block and failure, at `<preset file>#<pointer>` of "
      + "the instance, naming the contiguous offset ranges per layout; `meta` carries the ranges, the "
      + "causes and the sample count. An error under `template check --strict`.",
    fix:
      "Template coder, by cause. Squeezed: put `wrap: false` on the block's root so the engine hoists it "
      + "and the block moves to the next page whole (for a block shorter than a page), or let its first "
      + "row split. A blank page from a remainder: space the block from what is above it (`marginTop`) "
      + "instead of below it (`marginBottom`, `paddingBottom`). An absolute child: give it a place in the "
      + "block's flow. Missing copy: drop the fixed `height`, or let the block split. Re-run with a finer "
      + "`--stress-step` to see the exact edges of a range; a block no preset uses is not swept (LM-W008).",
  },
  "LM-W013": {
    triggers:
      "The manifest's `layouts` give no layout role `cover`, or give it to more than one. A document has "
      + "one cover; the role decides where the contents listing starts counting and which editorial rules "
      + "apply to a page.",
    checks:
      "`vx lm template check` step `geometry` (src/pkg/lint.mjs) reads the roles off template.json's "
      + "`layouts`, after the body budgets. An error under `template check --strict`.",
    fix:
      "Template coder: set role \"cover\" on the opening layout and role \"other\" on any second "
      + "candidate, then run `vx lm template check` again.",
  },
  "LM-W017": {
    triggers:
      "The authoring guide the manifest names (`guide`, usually SKILL.md) runs under 400 words, or has no "
      + "`<!-- vx:reference -->` marker. The generated reference covers the mechanics; the guide is where "
      + "the judgement lives, and without the marker `vx lm skill` appends the reference to the end.",
    checks:
      "`vx lm template check` step `guide` (src/pkg/lint.mjs) counts the guide's words and looks for the "
      + "marker. A missing guide is LM-E107, not this. An error under `template check --strict`.",
    fix:
      "Template coder: cover the page anatomy, when to reach for each layout, the editorial rules in prose "
      + "and one worked example, and put `<!-- vx:reference -->` where the layout and block reference "
      + "belongs.",
  },
  "LM-W018": {
    triggers:
      "Something an authoring agent reads to choose between layouts and blocks is missing: a block without "
      + "a description, a `vx.useWhen` line or a required `type` const; a layout that lists no required "
      + "props, or has neither a description nor a use-when line; a preset without a displayName.",
    checks:
      "`vx lm template check` steps `presets` and `schema` (src/pkg/lint.mjs) walk template.json's presets "
      + "and the content schema's `$defs.blocks` and `$defs.layouts`, one finding per gap at its JSON "
      + "pointer. An error under `template check --strict`.",
    fix:
      "Template coder: fill in what the finding names. `vx.useWhen` and the description are what "
      + "`vx lm vocab` and the emitted skill show the agent; a required `type` const turns a mistyped block "
      + "into LM-E001 instead of a silent pass.",
  },
  "LM-W019": {
    triggers:
      "A string property — or a list of strings — whose name says it carries copy (`text`, `title`, "
      + "`lede`, `caption`, `items`, …) is marked neither `vx.text` nor `vx.derived`, so whether the "
      + "source-fidelity check (`vx lm check --source`) reads it depends on a name heuristic, not on the "
      + "schema.",
    checks:
      "`vx lm template check` step `schema` (src/pkg/lint.mjs) inspects every block's and layout's "
      + "properties, skipping `const` and `enum` fields. An error under `template check --strict`.",
    fix:
      "Template coder: add `vx: { text: true }` to the property (on `items` for a list), or "
      + "`vx: { derived: true }` if the agent may write it — a kicker, a short contents title.",
  },
  "LM-W020": {
    triggers:
      "A name such as `acme/guide@^1` resolved to the package in the shared folder, while the "
      + "workspace's own packagesDir or dist/ holds one that is newer, or has the same version and other "
      + "contents. The usual reason is a template that was packed again and not stored.",
    checks:
      "`resolveTemplate` (src/workspace/resolve.mjs) takes the shared folder's highest version inside "
      + "the range and looks in the workspace only when it has none (`pickStoreFirst`, "
      + "src/store/store.mjs). Same version: the two manifests, with their checksums, are compared. "
      + "`meta` carries the version in use, the one found, and `reason`: `newer` or `differs`. "
      + "Reported once per command by `check`, `build`, `list`, `init`, `new` and `inspect`.",
    fix:
      "`vx store <the file it names>` if the nearby package is the one to use, or put its path in "
      + "`lm.template` to use it in this workspace only. If the shared one is right, delete the nearby file.",
  },

  // --- brand packages (vx brand) -------------------------------------------
  "BR-E001": {
    triggers:
      "brand.json, tokens.json or a voice/<locale>.json is not valid JSON or does not match "
      + "schema/brand.schema.json: a required field is missing (name, version, displayName, locales; "
      + "color, theme and font in tokens.json), a key is unknown, a name is not lowercase-with-hyphens, "
      + "or a path in brand.json points outside the brand directory.",
    checks:
      "`vx brand check` and every command that reads a brand source (pack, preview, `lm pack` of a "
      + "template naming a brand directory) validate with ajv against the brand schema and its $defs "
      + "tokens and voiceFile (src/brand/model.mjs). The path is file#pointer of the failing field.",
    fix:
      "Correct the field the pointer names; the $schema line at the top of each file lets an editor "
      + "show the allowed keys. Paths in brand.json are relative to the brand directory and never use .. "
      + "or a leading slash.",
  },
  "BR-E002": {
    triggers:
      "brand.json names a file — the tokens file, a font, a font licence, a logo, an asset, a voice "
      + "file or a doc — that does not exist under the brand directory.",
    checks:
      "`vx brand check`, step `files` (src/brand/check.mjs): every path in brand.json is resolved "
      + "against the brand directory and must be a regular file. The same list is what `vx brand "
      + "pack` puts in the archive, so a file that passes here is a file the package carries.",
    fix:
      "Add the file under the path brand.json names, or correct the path, or drop the entry. Font "
      + "files from a brand kit live in the kit's fonts/; `vx brand new --from-kit` copies them.",
  },
  "BR-E003": {
    triggers:
      "A theme role, a contrast pair or a logo background names a colour tokens.json does not define "
      + "and that is not a colour value either; a type style names a font role that tokens.json's `font` "
      + "lacks; or a template asks ctx.brand.logo() or ctx.brand.asset() for an id the brand does not "
      + "carry.",
    checks:
      "`vx brand check`, step `tokens`, resolves every reference: a colour name, a theme role written "
      + "kind.role (light.text), or a literal (#RRGGBB, rgb(), hsl()). At build time the brand runtime "
      + "(src/brand/runtime.mjs) raises the same code from logo() and asset() with the ids it does "
      + "carry in the hint.",
    fix:
      "Use a name tokens.json defines (`vx brand inspect <brand>` lists them), add the colour or role, "
      + "or write the value literally. In a template, ask for a logo by its id or kind, or check "
      + "ctx.brand.hasLogo() first.",
  },
  "BR-E004": {
    triggers:
      "A text colour on a ground colour measures below its minimum contrast ratio: a pair in "
      + "tokens.json's `contrast`, or one of the pairs every theme implies — text on bg, textMuted on "
      + "bg and accentInk on accent, each at 4.5:1.",
    checks:
      "`vx brand check`, step `tokens`, computes the WCAG 2 relative-luminance ratio (src/brand/color.mjs), "
      + "compositing a translucent ground over white, rounded to two places. The brand sheet's contrast "
      + "table shows every pair with its ratio, so a failing one can be seen before it is fixed.",
    fix:
      "Darken the text or lighten the ground (or the reverse on dark themes) until the ratio reaches the "
      + "minimum; for large display type only, a declared pair may set min to 3. Re-run `vx brand "
      + "preview` to see the result.",
  },
  "BR-E005": {
    triggers:
      "A file listed in brand.json's `fonts` is not a TrueType or OpenType font the renderer can open "
      + "— a WOFF2 the build cannot embed, an HTML error page saved as .ttf, a truncated download — or "
      + "a variable font with cubic (CFF2) outlines that `vx brand fonts` cannot cut.",
    checks:
      "`vx brand check`, step `fonts`, opens every face with fontkit, the library the PDF renderer "
      + "uses (src/brand/fonts.mjs), and reads its family, weight, axes and character map. `vx brand "
      + "fonts` raises it when a variable file cannot be cut into static weights.",
    fix:
      "Replace the file with the family's .ttf or .otf release (Google Fonts ships TrueType). A kit "
      + "built with the brand-identity skill fetches the right files with its `pnpm fonts` script.",
  },
  "BR-E006": {
    triggers:
      "A role in tokens.json's `font` (display, sans, mono, …) names a family that no entry of "
      + "brand.json's `fonts` carries and that is not one of the PDF's built-in faces (Helvetica, "
      + "Times-Roman, Courier). A template asking for that role would fail to render.",
    checks:
      "`vx brand check`, step `fonts`, compares every role's family with the families of the faces "
      + "that opened. The message lists the families the brand does carry.",
    fix:
      "Add the family's files to brand.json's `fonts` (one entry per weight and style), or point the "
      + "role at a family the brand carries. The family name must match brand.json exactly, spaces and "
      + "case included.",
  },
  "BR-E007": {
    triggers:
      "A logo SVG uses something the PDF renderer cannot draw — <text> (outline the type), <image>, "
      + "<mask>, <filter>, <pattern>, <script>, <foreignObject> or an animation element — or has no "
      + "viewBox or no drawable shape at all. Also raised when the brand sheet itself fails to render.",
    checks:
      "`vx brand check`, step `logos`, parses every logo into react-pdf's Svg primitives "
      + "(src/brand/svg.mjs): paths, rects, circles, ellipses, lines, polys, groups with transforms, "
      + "gradients, clip paths, <use> references and CSS class fills. Refused elements are named in "
      + "the message.",
    fix:
      "Export the logo as plain filled paths (outline text, expand strokes if needed, flatten masks "
      + "and filters). Logos built by the brand-identity skill already are; a supplied logo usually needs "
      + "one pass through a vector editor.",
  },
  "BR-E008": {
    triggers:
      "Two logos, assets, docs or locales share an id or code; one font file is listed twice for the "
      + "same family, weight and style; or a brand with several locales marks none, or more than one, "
      + "as `default: true`.",
    checks:
      "`vx brand check`, step `ids` (src/brand/check.mjs), keys each list by its id, code or "
      + "family-weight-style and reports the second occurrence with both indexes.",
    fix:
      "Rename one of the two entries, drop the duplicate face, and mark exactly one locale "
      + "`default: true` — the one templates fall back to when a magnet's locale has no voice file.",
  },
  "BR-E009": {
    triggers:
      "`vx brand pack` found the previous version of the brand in the output directory, and since then "
      + "a colour, theme or theme role, type style, font role, logo, asset or locale was removed — "
      + "something a template may read — but the version is not a major bump.",
    checks:
      "`vx brand pack` reads the newest lower version in --out (dist/ by default), compares the "
      + "names each section exposes (src/brand/model.mjs `diffBrands`) and requires a major bump "
      + "(a minor bump below 1.0.0) when anything was removed.",
    fix:
      "Set `version` in brand.json to the version the hint names, or restore what was removed. While "
      + "nothing depends on the brand yet, --allow-breaking packs anyway with a warning.",
  },
  "BR-E010": {
    triggers:
      "A brand reference — template.json's `brand`, vx.config.json's `brand.package`, or the argument "
      + "of a `vx brand` command — does not resolve: no .brand file at that path, no brand.json in that "
      + "directory, or no packed version of that name inside the semver range.",
    checks:
      "src/brand/resolve.mjs looks a name@range up in the shared folder first (VX_STORE_DIR, else "
      + "XDG_DATA_HOME/verleihnix; brands/ in it, or VX_BRAND_HOME), then in the dist/ directories from "
      + "the referring directory up to its project root, then in the workspace's packagesDir. The message "
      + "lists every directory searched and the versions found.",
    fix:
      "Store the brand (`vx store brands/<name>`), widen the range, or point the reference at the "
      + ".brand file or the brand directory. `vx list --kind brand` shows what is stored, `vx brand list` "
      + "everything that resolves from here.",
  },
  "BR-E011": {
    triggers:
      "A .brand file cannot be read: it is not a ZIP, has no manifest.json, its manifest is not a "
      + "brand (no \"brand\": 1 — a .lm passed by mistake), or an entry's checksum does not match the "
      + "manifest. Also raised when a template package embeds no brand where its manifest says one is.",
    checks:
      "src/brand/resolve.mjs reads the archive with the loader .lm packages use (src/pkg/load.mjs), "
      + "verifies every entry against manifest.json's `files` checksums and that every entry is listed, "
      + "and only then extracts it to the shared cache.",
    fix:
      "Pack the brand again from its source with `vx brand pack` and install the new file; never edit "
      + "a .brand by hand. For a template, run `vx lm pack` again so it embeds the brand.",
  },
  "BR-W001": {
    triggers:
      "A string in brand.json or a voice file is still a placeholder: TODO, TBD, FIXME, lorem ipsum, "
      + "XXX, or text in [square brackets] the way `vx brand new` and the brand-identity skill write "
      + "them. One warning per file, listing the pointers.",
    checks:
      "`vx brand check`, step `voice`, walks every string of identity, description and each voice file "
      + "(src/brand/model.mjs `isPlaceholder`). Under --strict, on check and on pack, it is an error, so a "
      + "brand with placeholders never ships to templates by accident.",
    fix:
      "Replace each placeholder with the brand's confirmed value, or delete the field. `vx brand "
      + "check --json` lists every pointer in the diagnostic's meta.pointers.",
  },
  "BR-W002": {
    triggers:
      "A font file brand.json lists is a variable font. The PDF renderer embeds a variable font's "
      + "default instance whatever weight a style asks for, so every weight prints alike — and a "
      + "default instance may be Thin or Condensed.",
    checks:
      "`vx brand check`, step `fonts`, reads the font's variation axes with fontkit and warns once per "
      + "file. Cuts made by `vx brand fonts` are static and do not warn.",
    fix:
      "Run `vx brand fonts <brand-dir>`: it cuts the weights the type styles use, plus 400 and 700, "
      + "into static files and lists them in brand.json in place of the variable face. `--weights` "
      + "picks other weights.",
  },
  "BR-W003": {
    triggers:
      "A face lacks characters that text in the brand's locales needs: the letters and punctuation of a "
      + "locale (ä ö ü ß „ “ for de, é è ç « » for fr …), or a letter, digit or currency sign the brand's "
      + "own identity or voice text uses (σ in \"3σ\", € in a price).",
    checks:
      "`vx brand check`, steps `fonts` and `voice`, read each face's character map: every face of "
      + "every family a type role uses against each locale's character set (src/brand/fonts.mjs "
      + "LOCALE_GLYPHS), and the regular face of each role family against the brand's own strings. "
      + "An error under --strict.",
    fix:
      "Use a release of the face, or another face, that covers the characters, or rewrite the text "
      + "(\"3 sigma\"). A missing glyph prints as nothing or a box in every document that uses it.",
  },
  "BR-W004": {
    triggers:
      "A font entry in brand.json has no `license` file. The licence has to travel with the font "
      + "wherever the package goes — into every .lm that embeds the brand and every export.",
    checks:
      "`vx brand check`, step `fonts`: every face entry must name a license file, and `files` "
      + "checks that it exists. `vx brand new --from-kit` matches OFL-<Family>.txt files automatically.",
    fix:
      "Put the licence text (OFL.txt for Google Fonts, the vendor's EULA otherwise) under fonts/ and "
      + "name it in the entry's `license`. A font whose licence does not allow embedding cannot ship in a "
      + "PDF at all.",
  },
  "BR-W005": {
    triggers:
      "A font role in tokens.json names Helvetica, Times-Roman or Courier — the PDF's built-in faces "
      + "— instead of a face of the brand's own. `vx brand new` starts that way so the brand builds "
      + "before its fonts are chosen.",
    checks:
      "`vx brand check`, step `fonts`, compares every role with the faces brand.json lists; a "
      + "built-in face needs no file, so the role still renders.",
    fix:
      "Add the brand's own font files to brand.json's `fonts` (with their licences) and point the role "
      + "at that family. Intentionally plain brands may keep the warning.",
  },
  "BR-W006": {
    triggers:
      "The voice files of two locales do not say the same things: one has taglines, claims, rules or "
      + "proof points the other lacks, or a list of a different length — a translation that fell "
      + "behind.",
    checks:
      "`vx brand check`, step `voice`, reduces each voice file to its shape (which keys hold text, how "
      + "long each list is; src/brand/model.mjs `voiceShape`) and reports every key where the locales "
      + "differ.",
    fix:
      "Bring the lagging locale up to date — a template reading ctx.brand.messaging.taglines[2] in "
      + "German must find it there too — or remove the extra entry from the other.",
  },
  "BR-W007": {
    triggers:
      "A proof point in a voice file has status `confirmed` but no `source`. The rule from the "
      + "brand-identity skill: a number ships in public copy only with a source behind it.",
    checks:
      "`vx brand check`, step `voice`, reads messaging.proofPoints of every locale. An error under "
      + "--strict.",
    fix:
      "Name the source (report, measurement, page of a brochure, owner), or set the status to "
      + "`target` or `unconfirmed` and give the `wording` copy may use until it is confirmed.",
  },
  "BR-W008": {
    triggers:
      "A theme in tokens.json (light, dark, …) has no logo drawn for its ground, and no `current` logo "
      + "takes the text colour instead — or the brand has no logo at all.",
    checks:
      "`vx brand check`, step `logos`, compares the grounds of the logos with the kinds of theme. "
      + "ctx.brand.logo() falls back to white, black or another ground, which may not be what the brand "
      + "wants on that background.",
    fix:
      "Add the variant (lockup-dark.svg, mark-dark.svg …) with `ground` set, or a `current` variant "
      + "drawn in currentColor, which templates paint in the theme's text colour.",
  },
  "BR-W009": {
    triggers:
      "A name such as `acme@^1` resolved to the brand in the shared folder, while a nearby dist/ or the "
      + "workspace's packagesDir holds one that is newer, or has the same version and other contents. The "
      + "usual reason is a brand that was packed again and not stored.",
    checks:
      "`resolveBrandRef` (src/brand/resolve.mjs) takes the shared folder's highest version inside the "
      + "range and looks nearby only when it has none (`pickStoreFirst`, src/store/store.mjs). Reported by "
      + "`vx lm pack` and `vx lm template check` for template.json's `brand`, and by `vx brand inspect`, "
      + "`preview` and `export`.",
    fix:
      "`vx store <the file it names>` if the nearby brand is the one to use, or name that file as the "
      + "brand to use it only here. If the shared one is right, delete the nearby file.",
  },

  // --- environment ---------------------------------------------------------
  "LM-X001": {
    triggers:
      "`vx lm preview` has nothing to rasterise with: `pdftoppm` (poppler) is not on PATH and the "
      + "`@napi-rs/canvas` peer for the pdfjs fallback is not installed — or `--renderer` asked for one "
      + "that is absent.",
    checks:
      "`chooseRenderer` in src/preview/raster.mjs runs `pdftoppm -v` and resolves `@napi-rs/canvas` "
      + "before any page is drawn; `vx doctor` reports the same two probes as environment checks. "
      + "Severity `env`, exit code 3.",
    fix:
      "Install poppler (`apt install poppler-utils` / `brew install poppler`), or `npm install "
      + "@napi-rs/canvas` and run again with `--renderer pdfjs`.",
  },
};

const CODE_PATTERN = /^(?:(LM|BR)-)?([EWX])(\d{1,3})$/i;

/**
 * "e003", "3", "LM-E003", "w1" → "LM-E003" / "LM-W001"; "br-e4", "BR-W001" → "BR-E004" /
 * "BR-W001". Without a prefix a code is a template code, and a bare number an error code. Returns
 * null when the input is not code-shaped at all.
 */
export function normaliseCode(input) {
  const raw = String(input ?? "").trim();
  if (raw === "") return null;
  if (/^\d{1,3}$/.test(raw)) return `LM-E${raw.padStart(3, "0")}`;
  const match = CODE_PATTERN.exec(raw);
  if (!match) return null;
  return `${(match[1] ?? "LM").toUpperCase()}-${match[2].toUpperCase()}${match[3].padStart(3, "0")}`;
}

const promoted = (id) => STRICT_PROMOTES.has(id) || BRAND_STRICT_PROMOTES.has(id);

/** The catalogue entry and its explanation, merged; null for a code the catalogue lacks. */
export function explain(code) {
  const id = normaliseCode(code);
  if (id === null || !CATALOGUE[id]) return null;
  const entry = CATALOGUE[id];
  const long = EXPLANATIONS[id] ?? null;
  return {
    code: id,
    severity: entry.severity,
    title: entry.title,
    hint: entry.hint,
    strictPromoted: promoted(id),
    triggers: long?.triggers ?? null,
    checks: long?.checks ?? null,
    fix: long?.fix ?? null,
  };
}

/** Every catalogued code in catalogue order, with severity and title. */
export function listCodes() {
  return Object.keys(CATALOGUE).map((id) => ({
    code: id,
    severity: CATALOGUE[id].severity,
    title: CATALOGUE[id].title,
    strictPromoted: promoted(id),
    explained: Object.hasOwn(EXPLANATIONS, id),
  }));
}
