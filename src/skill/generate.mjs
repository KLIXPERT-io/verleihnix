// FR-028. The skill an agent authors against: the template's hand-written guide, merged with a
// reference generated from the package itself. The generated half cannot go stale, and it is
// byte-identical for a given package (FR-043) so CI can diff it.

import path from "node:path";

import { CheckError, UsageError } from "../core/errors.mjs";
import { CATALOGUE, STRICT_PROMOTES } from "../core/diagnostics.mjs";
import { readPackageEntries } from "../pkg/load.mjs";
import { buildEnvelopeVocab, buildVocab, inputsForWorkspace, packageInputs } from "./vocab.mjs";
import { installSkill, readInstalledSkill, sameSkill, skillFolder } from "./install.mjs";

const MARKER = "<!-- vx:reference -->";
const REFERENCE_HEADING = "## Reference (generated)";

/** A .lm on disk → everything `generateSkill` and `buildVocab` need. */
export async function loadSkillInputs(file) {
  const { manifest, entries } = await readPackageEntries(file);
  return packageInputs({ manifest, entries, file: path.resolve(file) });
}

// --- markdown helpers ------------------------------------------------------

const cell = (value) =>
  String(value ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|")
    .trim();

function table(headers, rows, aligns = []) {
  if (rows.length === 0) return [];
  const rule = headers.map((_, i) => (aligns[i] === "right" ? "---:" : aligns[i] === "center" ? ":---:" : "---"));
  return [
    `| ${headers.join(" | ")} |`,
    `| ${rule.join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
  ];
}

const code = (value) => `\`${value}\``;
const byteLength = (text) => new TextEncoder().encode(text).length;
const yesNo = (v) => (v ? "yes" : "no");
const pt = (n) => (typeof n === "number" ? `${n} pt` : "—");
const listOr = (items, fallback) => (items.length > 0 ? items.map(code).join(", ") : fallback);

function propRows(props) {
  return props.map((p) => [
    code(p.name),
    p.type,
    p.required ? "yes" : "no",
    p.range ?? "—",
    [
      p.derived ? "**derived** — you may write this" : null,
      p.text ? "copy: must match the source" : null,
      itemNote(p),
      p.description,
    ]
      .filter(Boolean)
      .join(" · ") || "—",
  ]);
}

function itemNote(prop) {
  if (prop.items) {
    const optional = prop.items.optional.length > 0 ? ` (optional: ${prop.items.optional.map(code).join(", ")})` : "";
    return `each item: ${listOr(prop.items.required, "—")}${optional}`;
  }
  return /^blocks?\[\]$/.test(prop.type) ? "any block from section 4, in order" : null;
}

// Run-length, so a sixteen-page preset reads as a shape instead of a list.
function sequence(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return null;
  const runs = [];
  for (const page of pages) {
    const id = page?.layout ?? "?";
    const last = runs[runs.length - 1];
    if (last && last.id === id) last.n += 1;
    else runs.push({ id, n: 1 });
  }
  return runs.map((r) => (r.n === 1 ? code(r.id) : `${code(r.id)} ×${r.n}`)).join(" → ");
}

function labelKeys(value, prefix = "", out = []) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return out;
  for (const key of Object.keys(value).sort((a, b) => a.localeCompare(b, "en"))) {
    const full = prefix === "" ? key : `${prefix}.${key}`;
    const child = value[key];
    if (child !== null && typeof child === "object" && !Array.isArray(child)) labelKeys(child, full, out);
    else out.push(full);
  }
  return out;
}

// --- the generated reference ----------------------------------------------

function geometrySection(manifest) {
  const page = manifest.page;
  const size = typeof page.size === "string" ? `${page.size}, ` : "";
  const lines = [
    "### 1. The page, and the budget you are spending",
    "",
    `${size}${page.w} × ${page.h} pt. Margin ${page.margin} pt, content width ${page.contentW} pt.`,
    "",
    "The **body budget** is the height, in points, one physical page leaves a layout to fill. It is",
    "the number that decides whether a page holds: everything in a page entry has to fit inside it.",
    "When it does not, the entry spills onto a second physical page, the build reports `LM-E004`,",
    "and the report names the entry and this budget.",
    "",
  ];
  const rows = (manifest.layouts ?? []).map((l) => [
    code(l.id),
    l.role ?? "—",
    pt(l.body?.top),
    pt(l.body?.bottom),
    pt(l.bodyBudget),
  ]);
  lines.push(...table(["layout", "role", "body top", "body bottom", "body budget"], rows, ["", "", "right", "right", "right"]));
  lines.push(
    "",
    "Points, not words: a heading costs more than a line of prose, and a figure costs more than",
    "both. Nothing here tells you what a given paragraph costs — `vx lm build` measures it. Build",
    "early, build often, and read the `overflow` array of the report.",
  );
  return lines;
}

function envelopeSection() {
  const env = buildEnvelopeVocab();
  const field = (name) => env.fields.find((f) => f.name === name) ?? null;
  // The table carries the engine's reading of each field; the paragraphs below repeat only the
  // schema's one-line description before the worked example.
  const describe = (f) => f.description ?? f.note ?? "—";
  const lines = [
    "### 2. The data file's envelope",
    "",
    `Every \`${env.file}\` has the same top-level shape. It is the engine's, not the template's,`,
    "and it is validated first (`LM-E002` with a top-level pointer). Nothing else goes at the top",
    "level: an unknown key is a schema violation.",
    "",
    ...table(
      ["field", "type", "required", "what it is"],
      env.fields.map((f) => [code(f.name), f.type, yesNo(f.required), f.note ?? f.description ?? "—"]),
    ),
    "",
    "**`meta`.** " + (field("meta") ? describe(field("meta")) : ""),
    `Known keys: ${env.meta.fields.map((f) => code(f.name)).join(", ")}${env.meta.additional ? `; any other key must be ${env.meta.additional.replace(/\|/g, ", ")}` : ""}.`,
    "",
    "**`labels`.** " + (field("labels") ? describe(field("labels")) : ""),
    "",
    "```json",
    ...JSON.stringify({ labels: env.labels.example }, null, 2).split("\n"),
    "```",
    "",
    "**`sources[]`.** " + (field("sources") ? describe(field("sources")) : ""),
    "",
    ...table(
      ["field", "type", "required", "what it is"],
      env.sources.fields.map((f) => [
        code(f.name),
        f.type,
        yesNo(f.required),
        f.values ? `one of ${f.values.map(code).join(", ")}` : f.description ?? "—",
      ]),
    ),
    "",
    "```json",
    ...JSON.stringify({ sources: env.sources.example }, null, 2).split("\n"),
    "```",
    "",
    "**`pages[]`.** " + (field("pages") ? describe(field("pages")) : ""),
    "",
    ...table(
      ["field", "type", "required", "what it is"],
      env.pages.entry.map((f) => [
        code(f.name),
        f.type,
        yesNo(f.required),
        f.name === "toc"
          ? `${f.description ?? ""} Keys: ${env.pages.toc.map((t) => code(t.name)).join(", ")}.`
          : f.description ?? "—",
      ]),
    ),
    "",
    "`vx lm vocab envelope` prints this section on its own, and needs no workspace.",
  ];
  return lines;
}

function layoutsSection(vocab) {
  const lines = [
    "### 3. Layouts",
    "",
    "One page entry names one layout. `flow: yes` means the entry may legitimately run over several",
    "physical pages; on every other layout that is `LM-E004`.",
    "",
  ];
  lines.push(
    ...table(
      ["id", "role", "flow", "body budget", "required props", "optional props", "use when"],
      vocab.layouts.map((l) => [
        code(l.id),
        l.role ?? "—",
        yesNo(l.flow),
        pt(l.bodyBudget),
        listOr(l.required, "—"),
        listOr(l.optional, "—"),
        l.useWhen ?? l.description ?? "—",
      ]),
      ["", "", "", "right", "", "", ""],
    ),
  );
  for (const layout of vocab.layouts) {
    lines.push("", `#### \`${layout.id}\` — ${layout.displayName}`, "");
    if (layout.description) lines.push(layout.description, "");
    if (layout.useWhen) lines.push(`**Use when:** ${layout.useWhen}`, "");
    lines.push(
      `role ${code(layout.role ?? "—")} · flow ${yesNo(layout.flow)} · body budget ${pt(layout.bodyBudget)} · `
        + `listed in the contents ${yesNo(layout.toc)} · takes a \`blocks\` array ${yesNo(layout.takesBlocks)}`,
      "",
    );
    if (layout.props.length > 0) {
      lines.push(...table(["prop", "type", "required", "range", "notes"], propRows(layout.props)));
    } else {
      lines.push("_The content schema declares no props for this layout._");
    }
  }
  return lines;
}

function blocksSection(vocab) {
  const lines = [
    "### 4. Blocks",
    "",
    "Blocks fill the `blocks` array of a page entry, in order. A block that cannot split (`splits`",
    "= no) closing a page is only a problem when the page is already nearly full — then it either",
    "jumps to a spill page or leaves a blank one. `vx lm build` measures and tells you (`LM-W001`);",
    "do not pre-emptively reshuffle a page on that account.",
    "A block that honours `dense` accepts `\"dense\": true` and renders tighter — that is the one",
    "overflow fix that does not touch the author's words.",
    "Where a block breaks is the template's decision, not yours: each block carries its own",
    "`wrap` / `minPresenceAhead` rules, so a heading is never stranded at the foot of a page and a",
    "quote never tears — there is no field in the data file that changes that.",
    "",
    "Two flags in the table below decide what you may do with a block:",
    "",
    "- **splits = no** (the template declares `vx.wrap: false`): the block moves to the next page",
    "  as a whole rather than breaking across two. So it cannot be the last thing on a page that is",
    "  nearly full — it would jump and leave the page short, or leave a blank page (`LM-W001`). Put",
    "  a block that splits after it, or leave room.",
    "- **figure = yes** (`vx.figure: true`): the block counts as the page's figure. A body page with",
    "  no figure block is `LM-W002`, and every number a figure prints needs a `sources[]` entry",
    "  covering the page (`LM-W003`, section 2).",
    "",
  ];
  if (vocab.blocks.length === 0) {
    lines.push("_This template declares no blocks: a page carries its copy in the layout's own props._");
    return lines;
  }
  lines.push(
    ...table(
      ["type", "splits", "dense", "figure", "required props", "use when"],
      vocab.blocks.map((b) => [
        code(b.type),
        yesNo(b.wrap),
        yesNo(b.dense),
        yesNo(b.figure),
        listOr(b.required, "—"),
        b.useWhen ?? b.description ?? "—",
      ]),
    ),
  );
  for (const block of vocab.blocks) {
    lines.push("", `#### \`${block.type}\``, "");
    if (block.description) lines.push(block.description, "");
    if (block.useWhen) lines.push(`**Use when:** ${block.useWhen}`, "");
    if (block.constraints) lines.push(`**Constraints:** ${block.constraints}`, "");
    lines.push(
      `splits across pages ${yesNo(block.wrap)} · honours \`dense\` ${yesNo(block.dense)} · counts as a figure ${yesNo(block.figure)}`,
      "",
    );
    const consequences = [
      block.wrap ? null : "This block cannot be the last thing on a page that is nearly full: it moves whole, never splits.",
      block.figure ? "This block is the page's figure for `LM-W002` and `LM-W003`: its numbers need a `sources[]` entry." : null,
    ].filter(Boolean);
    if (consequences.length > 0) lines.push(consequences.join(" "), "");
    if (block.props.length > 0) {
      lines.push(...table(["prop", "type", "required", "range", "notes"], propRows(block.props)));
    } else {
      lines.push("_This block takes no props beyond `type`._");
    }
  }
  lines.push(
    "",
    "`vx lm vocab <type>` prints any of these on its own, with a valid example to copy.",
  );
  return lines;
}

function localesSection(manifest, labels) {
  const lines = [
    "### 5. Locales and labels",
    "",
    "Nothing the renderer prints may be hard-coded in a page entry. The running chrome — headings,",
    "the word for pages, the contact row — comes from the locale's label file. Override a single",
    "string for one magnet through the data file's top-level `labels` object; a string the template",
    "prints for which no label key exists is a template bug (`LM-E111`), not something to work",
    "around in the copy.",
    "",
  ];
  const rows = (manifest.locales ?? []).map((l) => [
    code(l.code),
    l.default ? "yes" : "",
    code(l.labels),
    String(labelKeys(labels[l.code] ?? {}).length),
  ]);
  lines.push(...table(["locale", "default", "label file", "keys"], rows, ["", "", "", "right"]));

  const defaultCode = manifest.defaultLocale ?? (manifest.locales ?? [])[0]?.code ?? null;
  const keys = labelKeys(labels[defaultCode] ?? {});
  if (keys.length > 0) {
    lines.push("", `Label keys (${defaultCode}), as you would address them in \`labels\`:`, "", "```", ...keys, "```");
  }
  return lines;
}

function presetsSection(presets) {
  const lines = [
    "### 6. Presets",
    "",
    "A preset is a complete, valid data file shipped in the package — it builds clean as it is — and",
    "it is the shape of a product line. Two ways to start from one: `vx lm new <slug> --from-preset <id>`",
    "copies it verbatim, real copy and all, which is the only way to see the template's whole",
    "vocabulary rendered before you have written a word; `vx lm new <slug> --preset <id>` scaffolds",
    "its page sequence with `TODO` placeholders for you to replace.",
    "",
  ];
  if (presets.length === 0) {
    lines.push("_This template ships no presets; `vx lm new <slug>` writes a minimal data file._");
    return lines;
  }
  lines.push(
    ...table(
      ["preset", "pages", "sequence", "what it is"],
      presets.map((p) => [
        code(p.id),
        p.pages ? String(p.pages.length) : "—",
        sequence(p.pages) ?? "—",
        p.description ?? p.displayName ?? "—",
      ]),
      ["", "right", "", ""],
    ),
  );
  return lines;
}

function editorialSection(editorial) {
  const lines = [
    "### 7. Editorial rules",
    "",
    "These are the template's own rules, declared in its manifest. They are judgement, not",
    "mechanics: the engine never checks them, a reviewer or a judge model answers them one page at",
    "a time, and a finding is advisory. Author as if every one of them will be asked, because it",
    "will be.",
    "",
  ];
  if (editorial.length === 0) {
    lines.push("_This template declares no editorial rules._");
    return lines;
  }
  for (const rule of editorial) {
    lines.push(`#### ${rule.id}`, "");
    lines.push(`- rule: ${rule.rule}`);
    lines.push(`- question: ${rule.question}`);
    lines.push(`- type: ${rule.type}`);
    if (Array.isArray(rule.criteria)) lines.push(`- criteria: ${rule.criteria.join(", ")}`);
    if (typeof rule.threshold === "number") lines.push(`- threshold: ${rule.threshold}`);
    lines.push(`- appliesTo: ${(rule.appliesTo ?? []).join(", ")}`);
    lines.push("");
  }
  lines.push(
    "A `boolean` rule is answered yes or no. A `score` rule is scored against its criteria, and a",
    "score below the threshold is a finding. `appliesTo` names the layout roles the rule is asked",
    "about.",
  );
  return lines;
}

function workflowSection(manifest, presets) {
  const preset = presets[0]?.id ?? null;
  const presetFlag = preset ? ` --preset ${preset}` : "";
  return [
    "### 8. The authoring loop",
    "",
    "In this order, every time. `--json` on every command: the envelope is",
    "`{ schemaVersion, command, ok, exitCode, …, diagnostics }` and the diagnostics carry the fix.",
    "",
    "1. **Scaffold.**",
    "",
    "   ```bash",
    `   vx lm new <slug>${presetFlag} --locale ${manifest.defaultLocale ?? "en"} --source content/<slug>.md`,
    "   ```",
    "",
    "   Writes `content/<slug>.json`. `--source` records where the copy came from, which turns on",
    "   the fidelity check in step 3 — pass it whenever the copy exists as a file.",
    "",
    `   To see the template's whole vocabulary rendered before you write anything, copy a preset`,
    `   verbatim instead: \`vx lm new proof --from-preset${preset ? ` ${preset}` : ""}\`. Presets are complete, valid`,
    "   data files that build clean; `--preset` scaffolds the same page sequence with placeholders.",
    "",
    "2. **Place the copy.** Edit `content/<slug>.json` and nothing else. One idea per page entry.",
    "   You are distributing the author's text, not writing it (see rule 1 in section 11).",
    "",
    "   A magnet's own images (a case photograph, a customer's logo) go in the workspace's `assets/`",
    "   directory (`lm.assetsDir`), named by their path under it — `\"photo\": \"cases/plant.jpg\"`.",
    "   The package's own imagery (portraits, backdrops) is named by its path under the package's",
    "   assets root; `vx lm inspect` lists it. `check` and `build` look in the package first, then the",
    "   workspace; a `TODO` left in an image field is an error (`LM-E003`), not a placeholder warning.",
    "",
    "   Take an image from its source at the **highest resolution that source offers** — vector",
    "   (SVG) whenever the thing is drawn — and downsample it once, to about twice the width it is",
    "   placed at. Use **sharp** for every raster operation (resize, crop, convert, mask, strip",
    "   metadata) and **poppler** for anything PDF; not ImageMagick, not Pillow, not a screenshot.",
    "   One tool per job is what keeps a magnet buildable on a machine that is not yours.",
    "",
    "3. **Check.**",
    "",
    "   ```bash",
    "   vx lm check <slug> --json",
    "   ```",
    "",
    "   Schema, layouts, blocks, labels, assets, sources, and — with a `source` recorded — fidelity.",
    "   It never renders, so it is fast. Fix every `error` before you build; read every `warning`.",
    "",
    "4. **Build.**",
    "",
    "   ```bash",
    "   vx lm build <slug> --json",
    "   ```",
    "",
    "   Writes `out/<slug>.pdf` and `out/<slug>.report.json` (`out/` is the workspace's `outDir`).",
    "   Exit 1 with `LM-E004` means an entry no longer fits its page.",
    "",
    "5. **Read the report.** Section 9. The `overflow` array is the part that decides what you do",
    "   next; `entries` tells you which physical pages each entry took.",
    "",
    "6. **Fix and build again.** Repeat 3 → 5 until the build exits 0.",
    "",
    "7. **Rasterise the contact sheet.**",
    "",
    "   ```bash",
    "   vx lm preview <slug> --sheet",
    "   ```",
    "",
    "   Writes `out/preview/<slug>-sheet.png`: every page of the PDF as a thumbnail on one image.",
    "",
    "8. **Look at the sheet.** Open the PNG and actually look at it. You are looking for a blank",
    "   page, a section that spilled into white space, a stranded heading, a figure that drifted off",
    "   its grid, a page that is visibly emptier than its neighbours. The report cannot see any of",
    "   these things; you can.",
    "",
    "   A thumbnail hides detail. For any page carrying an image or a figure, look at it at full",
    "   size too — `vx lm preview <slug> --pages <n> --dpi 200` — and check the crop, the alpha and",
    "   the hairlines there.",
    "",
    "9. **Fix what you saw, and build again.** Then look at the sheet again.",
    "",
    "The final pass before handing the magnet over:",
    "",
    "```bash",
    "vx lm check --all --strict --json",
    "vx lm build --all --verify --deterministic --json",
    "vx lm preview <slug> --sheet",
    "```",
    "",
    "`--verify` re-extracts the text from the rendered PDF and proves every string of the data file",
    "reached the page (`LM-E006`). `--deterministic` makes two builds of the same input hash equal.",
  ];
}

function reportSection() {
  return [
    "### 9. Reading a build report, and fixing an overflow",
    "",
    "`out/<slug>.report.json`, `reportVersion: 1`:",
    "",
    "```json",
    "{",
    '  "reportVersion": 1,',
    '  "slug": "…",',
    '  "template": { "name": "…", "version": "…" },',
    '  "page": { "size": "A4", "w": 595.28, "h": 841.89 },',
    '  "total": 16,',
    '  "entries": [ { "id": "section-07", "layout": "section", "role": "body", "start": 10, "end": 11 } ],',
    '  "toc": [ { "id": "section-01", "title": "…", "page": 4 } ],',
    '  "overflow": [ { "id": "section-07", "layout": "section", "pages": [10, 11], "budgetPt": 675.89 } ],',
    '  "diagnostics": [ ],',
    '  "pdf": { "file": "…", "bytes": 594815, "sha256": "…" }',
    "}",
    "```",
    "",
    "`entries[].start === entries[].end` is a page that held. An entry in `overflow` is one that did",
    "not: it spent more than `budgetPt` and took a second physical page.",
    "",
    "Fix it in the data file, in this order, and re-check after each attempt:",
    "",
    "1. **Move a block to a neighbouring page entry.** The cheapest fix and usually the right one —",
    "   the argument was leaning on the wrong page.",
    "2. **Split the entry into two page entries.** A page that genuinely needs two pages was two",
    "   arguments all along. Give the second one its own `id` and `title`.",
    "3. **Set `\"dense\": true`** on a block that declares it honours `dense` (section 4). It tightens",
    "   the rendering without touching a word.",
    "4. **Condense the copy — last resort.** It changes the author's words, so it trips `LM-W006`",
    "   under `check --source` and needs the reviewer's approval. Never do this silently, and never",
    "   do it before you have tried the first three.",
    "",
    "Never fix an overflow by editing the template. Layout code is not a lever an author has, and a",
    "template change moves every magnet in the set.",
  ];
}

function diagnosticsSection() {
  const authorFacing = Object.keys(CATALOGUE)
    .filter((c) => !/^LM-E1\d\d$/.test(c) && !CATALOGUE[c].hint.startsWith("Template coder:"))
    .sort((a, b) => a.localeCompare(b, "en"));
  const rows = authorFacing.map((codeId) => {
    const entry = CATALOGUE[codeId];
    const severity = entry.severity === "warning" && STRICT_PROMOTES.has(codeId)
      ? "warning (error under `--strict`)"
      : entry.severity;
    return [code(codeId), severity, entry.title, entry.hint];
  });
  return [
    "### 10. Diagnostics you will meet",
    "",
    "Every diagnostic names the fix in data-file terms. The `path` of a diagnostic is a JSON pointer",
    "into the data file — `/pages/9/blocks/2/text` is the thing to edit.",
    "",
    ...table(["code", "severity", "what it means", "what to do"], rows),
    "",
    "`LM-E1xx` codes are not yours to fix: they mean the template package itself is broken or was",
    "hand-edited. Report them to the template coder rather than working around them in the copy.",
  ];
}

function hardRulesSection(vocab) {
  const derived = [];
  for (const layout of vocab.layouts) {
    for (const prop of layout.props) if (prop.derived) derived.push(`${layout.id}.${prop.name}`);
  }
  for (const block of vocab.blocks) {
    for (const prop of block.props) if (prop.derived) derived.push(`${block.type}.${prop.name}`);
  }
  derived.sort((a, b) => a.localeCompare(b, "en"));

  return [
    "### 11. Two rules that are not negotiable",
    "",
    "**1. You never write the copy.** The author supplies the text; you decide where it goes. The",
    "only fields you may author yourself are the ones the content schema marks derived — in this",
    "template:",
    "",
    derived.length > 0 ? derived.map(code).join(", ") : "_none — every field must come from the source._",
    "",
    "Everything else must appear in the source text. `vx lm check <slug> --source <file>` proves it",
    "and reports `LM-W006` for a sentence that drifted, `LM-W007` for a source paragraph you left",
    "behind. If the copy genuinely has to change, say so and get it approved; do not edit quietly.",
    "",
    "**2. A build is not finished until you have looked at the contact sheet.** A clean report is",
    "not a finished magnet. Run `vx lm preview <slug> --sheet`, open `out/preview/<slug>-sheet.png`,",
    "and look at every page. Only then is the magnet done.",
  ];
}

/** The generated half of the skill. Deterministic: same package in, same bytes out. */
function reference(inputs, vocab, { engineVersion = null } = {}) {
  const { manifest, labels, presets } = inputs;
  const provenance = engineVersion
    ? `Generated from \`${manifest.name}\` ${manifest.version} by \`vx lm skill\` (verleihnix ${engineVersion}).`
    : `Generated from \`${manifest.name}\` ${manifest.version} by \`vx lm skill\`.`;

  return [
    REFERENCE_HEADING,
    "",
    provenance,
    "Do not edit this section by hand: it is re-emitted from the package, and `vx lm skill --check`",
    "fails when the installed copy has drifted from it.",
    "",
    ...geometrySection(manifest),
    "",
    ...envelopeSection(),
    "",
    ...layoutsSection(vocab),
    "",
    ...blocksSection(vocab),
    "",
    ...localesSection(manifest, labels),
    "",
    ...presetsSection(presets),
    "",
    ...editorialSection(manifest.editorial ?? []),
    "",
    ...workflowSection(manifest, presets),
    "",
    ...reportSection(),
    "",
    ...diagnosticsSection(),
    "",
    ...hardRulesSection(vocab),
  ].join("\n");
}

// --- assembly --------------------------------------------------------------

function stripFrontMatter(text) {
  if (!text.startsWith("---")) return text;
  const lines = text.split("\n");
  if (lines[0].trim() !== "---") return text;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === "---" || line === "...") return lines.slice(i + 1).join("\n").replace(/^\n+/, "");
  }
  return text;
}

const needsQuote = (value) => /^[\s>|*&!%@`'"-]|[:#]\s|:\s*$|[:#]$/.test(value) || value.trim() !== value;
const yamlScalar = (value) =>
  needsQuote(value) ? `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : value;

/** FR-028: discoverable by an agent that has not been told which skill to load. */
function frontMatter(manifest) {
  const description =
    `Author a lead magnet for ${manifest.displayName} — one verleihnix data file per magnet, `
    + `checked and rendered with vx lm check and vx lm build against the ${manifest.name} template. `
    + "Use when writing, fixing or reviewing a lead magnet for this brand.";
  return ["---", `name: ${yamlScalar(skillFolder(manifest.name))}`, `description: ${yamlScalar(description)}`, "---"];
}

// Headings drop one level for AGENTS.md, so the fragment nests under its own H2 instead of
// starting a second document. Fenced code is left alone — a `# comment` is not a heading.
function demoteHeadings(markdown) {
  const out = [];
  let fence = null;
  for (const line of markdown.split("\n")) {
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === null && open) fence = open[1][0].repeat(open[1].length);
    else if (fence !== null && new RegExp(`^\\s{0,3}${fence[0]}{${fence.length},}\\s*$`).test(line)) fence = null;
    out.push(fence === null ? line.replace(/^(#{1,5})(\s)/, "#$1$2") : line);
  }
  return out.join("\n");
}

function merge(guide, generated) {
  const body = stripFrontMatter(guide).trimEnd();
  const first = body.indexOf(MARKER);
  if (first < 0) return `${body}\n\n${generated}\n`;
  const head = body.slice(0, first).trimEnd();
  // A second marker would otherwise duplicate the whole reference.
  const tail = body.slice(first + MARKER.length).split(MARKER).join("").trim();
  return tail === "" ? `${head}\n\n${generated}\n` : `${head}\n\n${generated}\n\n${tail}\n`;
}

const tidy = (markdown) => `${markdown.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;

/**
 * FR-028, FR-031, FR-043.
 *
 * @param {object} pkg a LoadedPackage, an in-memory package, or `{ manifest, contentSchema, guide }`
 * @param {{ format?: "skill"|"agents-md", engineVersion?: string|null }} [options]
 * @returns {Promise<string>} markdown, byte-identical for a given package
 */
export async function generateSkill(pkg, { format = "skill", engineVersion = null } = {}) {
  if (format !== "skill" && format !== "agents-md") {
    throw new UsageError(`unknown skill format "${format}"`, {
      hint: "Use --format skill (Claude Code, with front matter) or --format agents-md (an AGENTS.md fragment).",
    });
  }
  const inputs = packageInputs(pkg);
  const { manifest, guide } = inputs;
  if (typeof guide !== "string" || guide.trim() === "") {
    throw new CheckError(`${manifest.name} carries no authoring guide at ${manifest.guide ?? "SKILL.md"}`, {
      code: "LM-E107",
      path: manifest.guide ?? "SKILL.md",
      hint: "Template coder: add the `SKILL.md` the manifest's `guide` field names, then re-pack the template.",
    });
  }

  const vocab = buildVocab(inputs);
  const merged = merge(guide, reference(inputs, vocab, { engineVersion }));

  if (format === "agents-md") {
    const demoted = demoteHeadings(merged);
    const head = /^##\s/m.test(demoted)
      ? ""
      : `## ${manifest.displayName} — authoring a lead magnet (${manifest.name})\n\n`;
    return tidy(head + demoted);
  }
  return tidy(`${frontMatter(manifest).join("\n")}\n\n${merged}`);
}

// --- the command -----------------------------------------------------------

const FILENAME = { skill: "SKILL.md", "agents-md": "AGENTS.md" };

/** Enough of a diff to tell a human in CI what moved, without shipping a diff algorithm. */
function diffSummary(installed, generated) {
  const a = installed.split("\n");
  const b = generated.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
    tail += 1;
  }
  const removed = a.slice(head, a.length - tail);
  const added = b.slice(head, b.length - tail);
  const preview = [
    ...removed.slice(0, 6).map((l) => `- ${l}`),
    ...(removed.length > 6 ? [`- … ${removed.length - 6} more`] : []),
    ...added.slice(0, 6).map((l) => `+ ${l}`),
    ...(added.length > 6 ? [`+ … ${added.length - 6} more`] : []),
  ];
  return { firstDifference: head + 1, removed: removed.length, added: added.length, preview };
}

/** @param {{ args: object, reporter: object, cwd: string, stdout?: NodeJS.WritableStream }} ctx */
export async function cmdSkill(ctx) {
  const { args, reporter, cwd } = ctx;
  const values = args.values;
  const format = values.format ?? "skill";
  const { workspace, template, inputs } = await inputsForWorkspace(cwd, { template: values.template ?? null });
  const markdown = await generateSkill(inputs, { format });
  const manifest = inputs.manifest;
  const folder = skillFolder(manifest.name);
  const filename = FILENAME[format];
  const templateInfo = { name: manifest.name, version: manifest.version, ref: template.ref };

  const dir = values.install
    ? path.resolve(cwd, values.install)
    : workspace.dirs.skillDir;
  const target = path.join(dir, folder, filename);
  const relative = (file) => path.relative(workspace.root, file) || file;

  if (values.check) {
    const installed = readInstalledSkill(dir, folder, { filename });
    const current = installed !== null && sameSkill(installed, markdown);
    if (current) {
      reporter.step(`${relative(target)} matches \`vx lm skill --print\``);
      return {
        exitCode: 0,
        payload: {
          template: templateInfo,
          format,
          action: "check",
          file: target,
          current: true,
          humanSummary: (out) => out.info(`skill is current: ${relative(target)}`),
        },
      };
    }
    const summary = installed === null ? null : diffSummary(installed, markdown);
    const reason = installed === null ? "missing" : "differs";
    const reinstall = `vx lm skill --install ${path.relative(workspace.root, dir) || dir}${format === "skill" ? "" : ` --format ${format}`}`;
    return {
      exitCode: 1,
      payload: {
        template: templateInfo,
        format,
        action: "check",
        file: target,
        current: false,
        reason,
        diff: summary,
        humanSummary: (out) => {
          out.error(
            reason === "missing"
              ? `no skill installed at ${relative(target)}`
              : `the installed skill differs from what ${manifest.name}@${manifest.version} emits: ${relative(target)}`,
          );
          if (summary) {
            out.info(
              `first difference at line ${summary.firstDifference}: ${summary.removed} line(s) removed, ${summary.added} added`,
            );
            for (const line of summary.preview) out.info(`  ${line}`);
          }
          out.info(`hint: run \`${reinstall}\` and commit the result.`);
        },
      },
    };
  }

  if (values.print) {
    // The document is the output: `vx lm skill --print > SKILL.md` has to work, and FR-043 diffs
    // it in CI. Under --json it travels inside the envelope instead.
    if (!reporter.isJson) (ctx.stdout ?? process.stdout).write(markdown);
    return {
      exitCode: 0,
      payload: {
        template: templateInfo,
        format,
        action: "print",
        bytes: byteLength(markdown),
        ...(reporter.isJson ? { skill: markdown } : {}),
        humanSummary: () => {},
      },
    };
  }

  const file = await installSkill(markdown, { dir, packageName: folder, filename });
  reporter.info(`skill installed: ${relative(file)}`);
  return {
    exitCode: 0,
    payload: {
      template: templateInfo,
      format,
      action: "install",
      file,
      bytes: byteLength(markdown),
      humanSummary: () => {},
    },
  };
}
