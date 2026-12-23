// `vx lm template check --stress` (B.5.2), the half that runs in the parent.
//
// It plans the sweep from what the template already ships — each block's largest instance in a
// preset, and every layout a preset fills with blocks as a host — hands each block to a build
// child of its own (the child's stress mode, src/build/stress.mjs), and folds what comes back
// into contiguous offset ranges: one LM-W016 per block and failure kind, and a table in the
// page map's style. It is the slow, deep check — a render per offset per block — so it runs only
// when asked for, and `vx lm pack` never runs it.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { diag } from "../core/diagnostics.mjs";
import { clampJobs, extractJson, pool, runChild } from "../build/index.mjs";
import { STRESS_KINDS, STRESS_STEP_PT } from "../build/stress.mjs";

export { STRESS_KINDS, STRESS_STEP_PT };

const PLAIN = new Proxy({}, { get: () => (s) => String(s) });
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const pagesOf = (preset) => (Array.isArray(preset?.data?.pages) ? preset.data.pages : []);
const pt = (n) => Math.round(Number(n) || 0);

// ==========================================================================
// the plan
// ==========================================================================

/**
 * What the sweep renders. Real props only: a block's instance is one a preset already uses —
 * the largest, since more copy is what reaches the bottom edge first — and a block no preset
 * uses is not stress-tested at all (LM-W008 already says so). A host is a layout some preset
 * fills with `blocks`, `role: "body"` first; each block is swept on every host.
 * @param {{ manifest: object, presets: Array<{ id: string, file: string, data: object }>,
 *           blockTypes: string[] }} input
 * @returns {{ hosts: string[], subjects: Array<{ type: string, preset: string, file: string,
 *             pointer: string, seed: object }>, untested: Array<{ type: string, reason: string }> }}
 */
export function planStress({ manifest, presets, blockTypes }) {
  const layouts = (Array.isArray(manifest?.layouts) ? manifest.layouts : []).filter((l) => typeof l?.id === "string");
  const fills = (id) => presets.some((preset) => pagesOf(preset).some((page) => page?.layout === id && Array.isArray(page.blocks)));
  const hosts = [
    ...layouts.filter((l) => l.role === "body" && fills(l.id)),
    ...layouts.filter((l) => l.role !== "body" && fills(l.id)),
  ].map((l) => l.id);

  const wanted = new Set(blockTypes);
  const best = new Map();
  for (const preset of presets) {
    pagesOf(preset).forEach((page, i) => {
      (Array.isArray(page?.blocks) ? page.blocks : []).forEach((block, j) => {
        const type = block?.type;
        if (typeof type !== "string" || !wanted.has(type)) return;
        const size = JSON.stringify(block).length;
        if ((best.get(type)?.size ?? -1) >= size) return;
        best.set(type, { type, preset, pointer: `/pages/${i}/blocks/${j}`, props: block, size });
      });
    });
  }

  const subjects = [];
  const untested = [];
  for (const type of blockTypes) {
    const found = best.get(type);
    if (!found) {
      untested.push({ type, reason: "no preset uses it" });
      continue;
    }
    subjects.push({ type, preset: found.preset.id, file: found.preset.file, pointer: found.pointer, seed: seedFor(found, presets, hosts) });
  }
  return { hosts, subjects, untested };
}

/**
 * The data file the child grows the sweep from: the instance's own preset envelope (so its
 * locale, labels and meta), and one entry per host — the preset's own entry of that layout,
 * from the same preset where it has one — holding the block and nothing else.
 */
function seedFor(found, presets, hosts) {
  const { pages: _pages, sources: _sources, notes: _notes, ...envelope } = isRecord(found.preset.data) ? found.preset.data : {};
  const entryOf = (layout) => {
    const fits = (page) => page?.layout === layout && Array.isArray(page.blocks);
    return pagesOf(found.preset).find(fits) ?? presets.flatMap(pagesOf).find(fits);
  };
  return {
    ...envelope,
    slug: `vx-stress-${found.type}`,
    pages: hosts.map((layout) => ({ ...entryOf(layout), blocks: [found.props] })),
  };
}

// ==========================================================================
// folding
// ==========================================================================

/**
 * Contiguous runs of samples that fail one way, in sweep order. Contiguous means neighbouring
 * samples of the sweep — a range says "every offset rendered between these two failed".
 * @param {Array<{ offset: number, fail: Array<{ kind: string }> }>} samples ascending by offset
 * @param {string} kind
 * @returns {Array<{ from: number, to: number, count: number }>}
 */
export function foldRanges(samples, kind) {
  const out = [];
  let run = null;
  for (const sample of Array.isArray(samples) ? samples : []) {
    const hit = (sample?.fail ?? []).some((f) => f?.kind === kind);
    if (!hit) {
      run = null;
      continue;
    }
    if (run) {
      run.to = sample.offset;
      run.count += 1;
    } else {
      run = { from: sample.offset, to: sample.offset, count: 1 };
      out.push(run);
    }
  }
  return out;
}

/** "610–676, 690" — whole points; a run that rounds to one number prints once. */
export function rangeText(ranges) {
  return ranges.map((r) => (pt(r.from) === pt(r.to) ? `${pt(r.from)}` : `${pt(r.from)}–${pt(r.to)}`)).join(", ");
}

// Where a kind fails, layout by layout; layouts whose ranges read the same print once.
function whereText(perLayout) {
  const texts = perLayout.map((l) => ({ layout: JSON.stringify(l.layout), text: rangeText(l.ranges) }));
  if (texts.length === 1) return `${texts[0].text} pt down the body of layout ${texts[0].layout}`;
  if (texts.every((t) => t.text === texts[0].text)) return `${texts[0].text} pt down the body of layouts ${texts.map((t) => t.layout).join(", ")}`;
  return texts.map((t) => `${t.text} pt down ${t.layout}`).join("; ");
}

const WHAT = {
  overflow: () => "prints below the body's bottom edge",
  overlap: (fails) => {
    const into = new Set(fails.map((f) => f.with));
    if (into.size === 1 && into.has("next")) return "prints over the next block";
    if (into.size === 1 && into.has("self")) return "prints its own lines over each other";
    if (into.size === 1 && into.has("layout")) return "prints over the layout's own text";
    return "prints text over other text";
  },
  blank: () => "leaves a blank page behind",
  missing: () => "loses copy",
};

function detailOf(kind, fails) {
  if (kind === "overflow") {
    const worst = fails.reduce((a, b) => (b.pt > a.pt ? b : a));
    return `up to ${worst.pt} pt past it${worst.text ? ` (${JSON.stringify(worst.text)})` : ""}`;
  }
  if (kind === "overlap") {
    const worst = fails.reduce((a, b) => (b.pt[0] * b.pt[1] > a.pt[0] * a.pt[1] ? b : a));
    return `up to ${worst.pt[0]} × ${worst.pt[1]} pt (${JSON.stringify(worst.text[0])} / ${JSON.stringify(worst.text[1])})`;
  }
  if (kind === "missing") {
    const worst = fails.reduce((a, b) => (b.strings > a.strings ? b : a));
    return `${worst.strings} ${worst.strings === 1 ? "string" : "strings"} never printed, first ${JSON.stringify(worst.text)}`;
  }
  return "";
}

// The hint names the mechanism the boxes point at — `cause` on each failing sample, from
// src/build/stress.mjs — and the catalogue's hint is the fallback.
const SQUEEZE =
  "react-pdf kept it on a page it does not fit on and squeezed it into the space left, so its lines print past the footer and over each other, and the build reports only a spill. It does this to a block whose first row cannot split (`wrap: false` rows in a root that wraps) when the block starts within that row's height of the bottom edge. Put `wrap: false` on the block's root so it moves to the next page whole (the engine hoists it), or let its first row split.";

// Causes most frequent first across a finding's failing samples; a tie keeps this order.
const CAUSE_ORDER = ["squeezed", "absolute", "box", "unsplit", "remainder", "drawn"];

function rankCauses(fails) {
  const counts = new Map();
  for (const f of fails) if (typeof f.cause === "string") counts.set(f.cause, (counts.get(f.cause) ?? 0) + 1);
  const order = (cause) => (CAUSE_ORDER.includes(cause) ? CAUSE_ORDER.indexOf(cause) : CAUSE_ORDER.length);
  return [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || order(a) - order(b) || a.localeCompare(b));
}

// The hint follows the cause most of the failing offsets share; `causes` is ranked.
function hintFor(kind, causes, type) {
  const [top] = causes;
  const lead = `Template coder: the ${type} block`;
  if (kind === "overflow" || kind === "overlap") {
    if (top === "squeezed") return `${lead}: ${SQUEEZE}`;
    if (top === "absolute") {
      return `${lead} has an absolutely positioned child that leaves the block's own box, so it lands on whatever follows the block, or past the footer. Give that child a place in the block's flow (a row, a margin) instead of \`position: absolute\`, or keep it inside the block's box.`;
    }
    if (top === "box") {
      return `${lead} paints outside its own box even at the top of the body — a fixed \`height\` shorter than its copy, or a negative margin — so the next block or the footer gets painted over. Size the block to its copy.`;
    }
    if (top === "unsplit") {
      return `${lead} is taller than the space left and cannot split, so react-pdf leaves it where it starts and it runs past the footer: \`wrap: false\` on a block taller than the body does this. Let it split — put \`wrap: false\` on its rows instead of its root.`;
    }
    return `${lead} paints outside its own box at these offsets. Keep everything it paints inside its flow box: a fixed \`height\`, a negative margin and an absolute child all escape it.`;
  }
  if (kind === "blank") {
    if (top === "squeezed" && !causes.includes("remainder")) return `${lead}: ${SQUEEZE} What is left of it then takes a page of its own.`;
    const remainder = `${lead} ends past the body's bottom edge with nothing left to print — its bottom margin, padding or, for a spacer, itself — and react-pdf carries that remainder onto a page of its own: blank when the block is the last on its entry, which the build reports as a spill (LM-E004). Space the block from what is above it (\`marginTop\`) rather than from what is below it (\`marginBottom\`, \`paddingBottom\`).`;
    return causes.includes("squeezed") ? `${remainder} Nearer the edge it is also squeezed (see its overflow finding): \`wrap: false\` on its root moves it whole.` : remainder;
  }
  if (top === "squeezed") return `${lead}: ${SQUEEZE} The lines it has no room for are dropped without an error.`;
  return `${lead} was handed copy the renderer did not lay out: a box with a fixed \`height\` shorter than its copy prints fewer lines than it was given and drops the rest without an error. Size the block to its copy, or let it split.`;
}

/**
 * One LM-W016 per block and failure kind, naming every range it fails in.
 * @param {Array<object>} blocks `summary.blocks` of `stressTemplate`
 * @param {{ step: number }} options
 * @returns {object[]} diagnostics
 */
export function stressDiagnostics(blocks, { step = STRESS_STEP_PT } = {}) {
  const out = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block?.ok) continue;
    const at = `${block.file}#${block.pointer}`;
    const instance = `${block.preset} ${block.pointer}`;
    for (const kind of STRESS_KINDS) {
      const perLayout = block.layouts
        .map((l) => ({ layout: l.layout, ranges: foldRanges(l.samples, kind), samples: l.samples.length }))
        .filter((l) => l.ranges.length > 0);
      if (perLayout.length === 0) continue;
      const fails = block.layouts.flatMap((l) => l.samples.flatMap((s) => s.fail.filter((f) => f.kind === kind)));
      const failing = perLayout.reduce((n, l) => n + l.ranges.reduce((m, r) => m + r.count, 0), 0);
      const swept = block.layouts.reduce((n, l) => n + l.samples.length, 0);
      const causes = rankCauses(fails);
      const detail = detailOf(kind, fails);
      out.push(diag("LM-W016", {
        path: at,
        message: `block ${JSON.stringify(block.type)} (${instance}) ${WHAT[kind](fails)} when it starts ${whereText(perLayout)} — ${failing} of ${swept} offsets${detail ? `, ${detail}` : ""}`,
        hint: hintFor(kind, causes, block.type),
        meta: {
          block: block.type,
          kind,
          preset: block.preset,
          pointer: block.pointer,
          step,
          causes,
          layouts: perLayout.map((l) => ({ layout: l.layout, ranges: l.ranges.map((r) => [r.from, r.to]), failing: l.ranges.reduce((m, r) => m + r.count, 0), samples: l.samples })),
        },
      }));
    }
  }
  return out;
}

// ==========================================================================
// the table
// ==========================================================================

/**
 * The human form, one line per block in the page map's style: a gutter only a failing block
 * writes in, the block, the preset instance it came from, how many offsets were rendered, and
 * where it fails.
 * @param {object} summary `summary` of `stressTemplate`
 * @param {{ colour?: object, indent?: string }} [options]
 * @returns {string[]}
 */
export function formatStress(summary, { colour = PLAIN, indent = "  " } = {}) {
  if (!summary?.ran) return [];
  const blocks = Array.isArray(summary.blocks) ? summary.blocks : [];
  const failing = blocks.filter((b) => !b.ok || b.findings.length > 0).length;
  const head = [
    colour.bold("stress"),
    `${blocks.length} ${blocks.length === 1 ? "block" : "blocks"} on ${summary.layouts.length === 1 ? "layout" : "layouts"} ${summary.layouts.join(", ") || "—"}`,
    `step ${summary.step} pt`,
    `${summary.jobs} ${summary.jobs === 1 ? "job" : "jobs"}`,
    failing > 0 ? colour.red(`${failing} failing`) : null,
  ].filter(Boolean).join("  ·  ");

  const rows = [
    ...blocks.map((b) => ({
      bad: !b.ok || b.findings.length > 0,
      type: b.type,
      from: `${b.preset} ${b.pointer}`,
      offsets: b.ok ? String(b.layouts.reduce((n, l) => n + l.samples.length, 0)) : "",
      note: !b.ok
        ? `could not be swept: ${b.error?.message ?? "the render process failed"}`
        : b.findings.length === 0
          ? "clean"
          : b.findings.map((f) => `${f.kind} ${f.where}`).join("  ·  "),
    })),
    ...(summary.untested ?? []).map((u) => ({ bad: false, untested: true, type: u.type, from: "", offsets: "", note: `not stress-tested: ${u.reason}` })),
  ];
  if (rows.length === 0) return [head];

  const width = (key, header) => Math.max(header.length, ...rows.map((r) => r[key].length));
  const wType = width("type", "block");
  const wFrom = width("from", "instance");
  const wOffsets = width("offsets", "offsets");
  const lines = [
    head,
    colour.dim(`${indent}  ${"block".padEnd(wType)}  ${"instance".padEnd(wFrom)}  ${"offsets".padStart(wOffsets)}  findings`),
  ];
  for (const row of rows) {
    const gutter = row.bad ? colour.red("!") : " ";
    const note = row.bad ? colour.red(row.note) : colour.dim(row.note);
    lines.push(`${indent}${gutter} ${row.type.padEnd(wType)}  ${row.from.padEnd(wFrom)}  ${row.offsets.padStart(wOffsets)}  ${note}`.trimEnd());
  }
  return lines;
}

// ==========================================================================
// running it
// ==========================================================================

function readPresets(root, manifest) {
  const out = [];
  for (const preset of Array.isArray(manifest?.presets) ? manifest.presets : []) {
    if (typeof preset?.file !== "string" || preset.file === "") continue;
    try {
      out.push({ id: String(preset.id ?? preset.file), file: preset.file, data: JSON.parse(fs.readFileSync(path.join(root, preset.file), "utf8")) });
    } catch {
      // An unreadable preset is the presets step's finding (LM-E201); the sweep does without it.
    }
  }
  return out;
}

// The child's stderr carries the template's console output once per offset; it is shown only
// under --verbose, the way a preset build's is.
const quietly = (reporter) => ({
  isVerbose: reporter?.isVerbose === true,
  step: (message) => reporter?.step?.(message),
});

async function sweepOne(subject, index, { tmp, packageFile, step, reporter }) {
  const stem = path.join(tmp, `${String(index).padStart(3, "0")}-${subject.type.replace(/[^A-Za-z0-9_-]+/g, "_")}`);
  const dataFile = `${stem}.seed.json`;
  const payloadFile = `${stem}.payload.json`;
  await fsp.writeFile(dataFile, `${JSON.stringify(subject.seed)}\n`);
  await fsp.writeFile(payloadFile, `${JSON.stringify({ packageFile, dataFile, outDir: tmp, options: { stress: { step } } })}\n`);
  reporter?.step?.(`stress: sweeping block ${subject.type}`);
  const outcome = await runChild({ payloadFile, slug: `stress ${subject.type}`, reporter: quietly(reporter), env: { ...process.env } });
  const doc = extractJson(outcome.stdout);
  if (isRecord(doc?.stress) && Array.isArray(doc.stress.hosts)) return { ok: true, layouts: doc.stress.hosts };
  const why = outcome.timedOut
    ? "the render process did not finish and was killed"
    : doc?.error?.message ?? `the render process exited with code ${outcome.code} without printing a result`;
  return {
    ok: false,
    error: { code: doc?.error?.code ?? null, message: why, hint: doc?.error?.hint ?? null },
    diagnostics: Array.isArray(doc?.diagnostics) ? doc.diagnostics : [],
  };
}

// A block the child could not render at all: its own LM-coded finding when it raised one (an
// unknown layout, a contract break), else LM-W016 saying the sweep could not run.
function failureDiagnostics(block) {
  const at = `${block.file}#${block.pointer}`;
  const coded = (block.diagnostics ?? []).filter((d) => typeof d?.code === "string" && d.code !== "LM-W016");
  if (coded.length > 0) {
    return coded.map((d) => ({ ...d, path: at, message: `stress sweep of block ${JSON.stringify(block.type)}: ${d.message}` }));
  }
  return [diag("LM-W016", {
    path: at,
    message: `block ${JSON.stringify(block.type)} (${block.preset} ${block.pointer}) could not be swept: ${block.error?.message ?? "the render process failed"}`,
    hint: `Template coder: the sweep renders the block on a preset entry of each layout that takes blocks; run \`vx lm template check --stress -v\` to see the render process's output, and fix the throw it names.`,
    meta: { block: block.type, kind: "error", preset: block.preset, pointer: block.pointer },
  })];
}

/**
 * Sweep every block of a packed template.
 * @param {{ root: string, manifest: object, packageFile: string, blockTypes: string[],
 *           step?: number, jobs?: number|null, reporter?: object }} options
 * @returns {Promise<{ summary: object, diagnostics: object[] }>}
 */
export async function stressTemplate({ root, manifest, packageFile, blockTypes, step: requested = null, jobs = null, reporter = null }) {
  const started = Date.now();
  // One block per CPU unless told otherwise: unlike `build --jobs`, which defaults to 1, the
  // sweep is a batch of identical, independent renders and nothing reads them in order.
  const lanes = clampJobs(jobs ?? (typeof os.availableParallelism === "function" ? os.availableParallelism() : 4));
  const step = Number.isFinite(requested) && requested > 0 ? requested : STRESS_STEP_PT;
  const plan = planStress({ manifest, presets: readPresets(root, manifest), blockTypes: Array.isArray(blockTypes) ? blockTypes : [] });

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "vx-stress-"));
  let results;
  try {
    results = await pool(plan.subjects, lanes, (subject, i) => sweepOne(subject, i, { tmp, packageFile, step, reporter }));
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }

  const blocks = plan.subjects.map((subject, i) => {
    const result = results[i] ?? { ok: false, error: { message: "not run" } };
    const base = { type: subject.type, preset: subject.preset, file: subject.file, pointer: subject.pointer, ok: result.ok };
    if (!result.ok) return { ...base, error: result.error, diagnostics: result.diagnostics };
    return { ...base, layouts: result.layouts };
  });

  const diagnostics = [...stressDiagnostics(blocks, { step }), ...blocks.filter((b) => !b.ok).flatMap(failureDiagnostics)];

  // The summary carries every sample, and per block the findings the table prints.
  for (const block of blocks) {
    if (!block.ok) {
      delete block.diagnostics;
      continue;
    }
    block.findings = STRESS_KINDS.flatMap((kind) => {
      const perLayout = block.layouts.map((l) => ({ layout: l.layout, ranges: foldRanges(l.samples, kind) })).filter((l) => l.ranges.length > 0);
      return perLayout.length === 0 ? [] : [{ kind, where: whereShort(perLayout, block.layouts.length) }];
    });
  }

  return {
    summary: {
      ran: true,
      step,
      jobs: lanes,
      layouts: plan.hosts,
      blocks,
      untested: plan.untested,
      failing: blocks.filter((b) => !b.ok || b.findings.length > 0).map((b) => b.type),
      ms: Date.now() - started,
    },
    diagnostics,
  };
}

// The table's compact form of `whereText`: "429–436, 672" when every swept layout fails at the
// same offsets, else layout by layout.
function whereShort(perLayout, swept) {
  const texts = perLayout.map((l) => ({ layout: l.layout, text: rangeText(l.ranges) }));
  if (texts.length === swept && texts.every((t) => t.text === texts[0].text)) return texts[0].text;
  return texts.map((t) => `${t.layout} ${t.text}`).join(", ");
}
