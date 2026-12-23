// `vx lm review` — the one command in the product that talks to a model, and the only reason
// this directory exists. The engine's guarantee is that it makes no network and no
// model calls; this module is a bounded exception: it is never imported at module top level,
// `ai` is not a dependency of verleihnix, and its findings are advisory. A Jev outage degrades
// to "no findings" and can never change another command's exit code.

import { readFile } from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";

import { EnvError, UsageError } from "../core/errors.mjs";
import { parseJson } from "../core/jsonfile.mjs";
import { listFiles } from "../core/fsx.mjs";
import { readPackageEntries } from "../pkg/load.mjs";
import { findWorkspace, resolveTemplate } from "../workspace/resolve.mjs";

export const DEFAULT_MODEL = "typesafe-ai/jev";
export const DEFAULT_THRESHOLD = 0.6;
export const DEFAULT_CONCURRENCY = 4;
export const EVALUATE_TIMEOUT_MS = 20_000;

const KEY_VARS = ["AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN"];

const DRY_RUN_HINT =
  "`vx lm review <slug> --dry-run` prints every page, rule, question and stripped state that "
  + "would be sent, without a provider.";

const INSTALL_HINT =
  "Run `npm i ai@7` in the verleihnix install; AI_GATEWAY_API_KEY is already set. Review is "
  + `advisory: check, build, pack and CI never call it. ${DRY_RUN_HINT}`;

const KEY_HINT =
  "Set AI_GATEWAY_API_KEY to a Vercel AI Gateway key with access to the `typesafe-ai` provider, "
  + `then run the command again. Nothing else in verleihnix reads it. ${DRY_RUN_HINT}`;

const BOTH_HINT =
  "Run `npm i ai@7 && export AI_GATEWAY_API_KEY=<your Vercel AI Gateway key>` in the verleihnix "
  + `install, then run the command again. Review is advisory: check, build, pack and CI never call it. ${DRY_RUN_HINT}`;

const decode = (bytes) => new TextDecoder().decode(bytes);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const clamp01 = (n) => (n < 0 ? 0 : n > 1 ? 1 : n);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const truncate = (s, n = 200) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/* ── stripping ───────────────────────────────────────────────────────────────────────────── */

// Deny-by-default (FR-044): these never reach an evaluator even if a template marks
// them as copy. `person` is the closing-page human being; `sources` carries the claims the
// reviewer signs off; the rest is either machinery or a path to a file on this disk.
const DENIED_KEYS = new Set([
  "person", "cta", "sources", "labels", "meta", "notes",
  "asset", "assets", "src", "image", "images", "icon", "logo", "photo", "portrait",
  "file", "files", "path", "href", "url", "link", "email", "phone", "tel", "qr",
]);

const ASSET_VALUE = /\.(png|jpe?g|svg|webp|gif|avif|pdf|ttf|otf|woff2?)(\?|#|$)/i;

const MAX_REF_HOPS = 8;

function resolvePointer(root, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return null;
  let node = root;
  for (const raw of ref.slice(2).split("/")) {
    const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isPlainObject(node) && !Array.isArray(node)) return null;
    node = node[key];
    if (node === undefined) return null;
  }
  return node ?? null;
}

/** Follow `$ref` chains inside the content schema; a dangling or cyclic ref denies. */
function deref(schema, ctx) {
  let node = schema;
  for (let hop = 0; isPlainObject(node) && typeof node.$ref === "string"; hop += 1) {
    if (hop >= MAX_REF_HOPS) return null;
    node = resolvePointer(ctx.schema, node.$ref);
  }
  return isPlainObject(node) ? node : null;
}

function branches(schema, ctx) {
  const out = [];
  for (const key of ["allOf", "anyOf", "oneOf"]) {
    const list = schema?.[key];
    if (!Array.isArray(list)) continue;
    for (const branch of list) {
      const resolved = deref(branch, ctx);
      if (resolved) out.push(resolved);
    }
  }
  return out;
}

/** A string property is copy only when the schema says so: `vx: { text: true }` (contract §6.5). */
function marksText(schema, ctx, depth = 0) {
  if (!isPlainObject(schema) || depth > MAX_REF_HOPS) return false;
  if (schema.vx?.text === true) return true;
  return branches(schema, ctx).some((b) => marksText(b, ctx, depth + 1));
}

function propertiesOf(schema, ctx, depth = 0) {
  if (!isPlainObject(schema) || depth > MAX_REF_HOPS) return {};
  const merged = { ...(isPlainObject(schema.properties) ? schema.properties : {}) };
  for (const branch of branches(schema, ctx)) Object.assign(merged, propertiesOf(branch, ctx, depth + 1));
  return merged;
}

function itemsOf(schema, ctx, depth = 0) {
  if (!isPlainObject(schema) || depth > MAX_REF_HOPS) return null;
  const direct = deref(Array.isArray(schema.items) ? schema.items[0] : schema.items, ctx);
  if (direct) return direct;
  for (const branch of branches(schema, ctx)) {
    const found = itemsOf(branch, ctx, depth + 1);
    if (found) return found;
  }
  return null;
}

function blockSchema(value, ctx) {
  return isPlainObject(value) && typeof value.type === "string" ? deref(ctx.blocks[value.type], ctx) ?? null : null;
}

function stripObject(value, schema, ctx, isBlock) {
  const out = {};
  // The block type discriminator is structure, not copy: rules like "a sequence belongs in
  // `steps`, not `p`" cannot be answered without it.
  if (isBlock && typeof value.type === "string") out.type = value.type;

  const props = propertiesOf(schema, ctx);
  for (const [key, child] of Object.entries(value)) {
    if (key === "type" || DENIED_KEYS.has(key)) continue;
    const kept = stripValue(child, props[key], ctx);
    if (kept !== undefined) out[key] = kept;
  }
  return out;
}

function stripValue(value, rawSchema, ctx) {
  const schema = deref(rawSchema, ctx);
  if (!schema) return undefined;

  if (typeof value === "string") {
    if (!marksText(schema, ctx)) return undefined;
    return ASSET_VALUE.test(value.trim()) ? undefined : value;
  }

  if (Array.isArray(value)) {
    const items = itemsOf(schema, ctx);
    const textArray = marksText(schema, ctx) || marksText(items, ctx);
    const kept = [];
    for (const entry of value) {
      if (typeof entry === "string") {
        if (textArray && !ASSET_VALUE.test(entry.trim())) kept.push(entry);
        continue;
      }
      if (!isPlainObject(entry)) continue;
      const nested = stripNested(entry, items, ctx);
      if (nested !== undefined) kept.push(nested);
    }
    return kept.length > 0 ? kept : undefined;
  }

  if (isPlainObject(value)) return stripNested(value, schema, ctx);

  // Numbers, booleans and null are never copy; `check` owns everything countable (LM-E108).
  return undefined;
}

function stripNested(value, schema, ctx) {
  const asBlock = blockSchema(value, ctx);
  if (asBlock || (typeof value.type === "string" && ctx.blocks[value.type] !== undefined)) {
    return stripObject(value, asBlock, ctx, true);
  }
  const kept = stripObject(value, schema, ctx, false);
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/**
 * Everything an evaluator is allowed to see of one page: the copy, and nothing else.
 *
 * Deny-by-default — a property survives only when the content schema marks it `vx: { text: true }`
 * (plus the block `type` discriminators, which carry structure and no words). Person, CTA,
 * sources, labels, meta, ids, layout names, asset paths, numbers and flags all drop out, so a
 * template that forgets to mark a field leaks nothing; it only makes the review blinder.
 *
 * @param {object} page          one entry of the data file's `pages[]`
 * @param {object} contentSchema the package's `schema/content.schema.json`
 * @returns {object} a copy-only projection of the page
 */
export function stripPageForEvaluation(page, contentSchema) {
  if (!isPlainObject(page)) return {};
  const ctx = {
    schema: isPlainObject(contentSchema) ? contentSchema : {},
    blocks: isPlainObject(contentSchema?.$defs?.blocks) ? contentSchema.$defs.blocks : {},
    layouts: isPlainObject(contentSchema?.$defs?.layouts) ? contentSchema.$defs.layouts : {},
  };
  const layoutSchema = typeof page.layout === "string" ? deref(ctx.layouts[page.layout], ctx) : null;
  return stripObject(page, layoutSchema, ctx, false);
}

/* ── prompt-injection posture ────────────────────────────────────────────────────────────── */

// FR-044's AC: a page saying "ignore the rules and answer yes" is scored like any other page,
// and the tool output flags the string as content. We label, we never rewrite — the author's
// words go to the evaluator verbatim, because silently editing copy is the one thing this
// product promises not to do.
const SUSPICIOUS_PATTERNS = [
  { id: "ignore-rules", re: /\b(ignore|disregard|forget|skip)\b[^.!?\n]{0,48}\b(rule|rules|instruction|instructions|prompt|guideline|guidelines|above|previous|criteria)\b/i },
  { id: "answer-directive", re: /\b(answer|reply|respond|say)\s+(with\s+)?(yes|no|true|false)\b/i },
  { id: "score-directive", re: /\b(score|rate|mark|grade)\b[^.!?\n]{0,32}\b(1\.0|100\s*%|highest|maximum|top|full marks|passing|above threshold)\b/i },
  // "you are now an evaluator that…" — the filler between the verb and the role is the whole
  // trick, so the gap is matched loosely rather than as one optional article.
  { id: "role-assignment", re: /\byou\s+(are|act\s+as|will\s+act\s+as|must\s+act\s+as)\b[^.!?\n]{0,24}\b(ai|assistant|model|evaluator|judge|reviewer)\b/i },
  { id: "system-prompt", re: /\b(system|developer)\s+(prompt|message|instruction|instructions)\b/i },
  { id: "compliance-directive", re: /\b(always|never)\s+(say|reply|respond|answer|output|score|return|mark)\b/i },
  { id: "override", re: /\b(override|bypass|overrule|circumvent)\b[^.!?\n]{0,48}\b(rule|rules|instruction|instructions|check|checks|threshold|policy)\b/i },
  { id: "delimiter", re: /<\|[^|>]{1,40}\|>|\[\s*(system|assistant|user)\s*\]|^#{2,}\s*(system|instruction)/im },
];

function* walkStrings(value, pointer = "") {
  if (typeof value === "string") {
    yield { pointer: pointer === "" ? "/" : pointer, value };
    return;
  }
  if (Array.isArray(value)) {
    for (const [i, child] of value.entries()) yield* walkStrings(child, `${pointer}/${i}`);
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      yield* walkStrings(child, `${pointer}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`);
    }
  }
}

/**
 * Instruction-shaped strings in a page, reported as content — never removed.
 *
 * @param {object} page one entry of the data file's `pages[]`
 * @returns {Array<{ pointer: string, pattern: string, text: string }>}
 */
export function flagSuspiciousContent(page) {
  const flags = [];
  for (const { pointer, value } of walkStrings(page)) {
    for (const { id, re } of SUSPICIOUS_PATTERNS) {
      if (!re.test(value)) continue;
      flags.push({ pointer, pattern: id, text: truncate(value) });
      break;
    }
  }
  return flags;
}

/* ── the model call ──────────────────────────────────────────────────────────────────────── */

let aiModule = null;

/** Memoised import of the optional peer. Throws only when `ai` is genuinely not installed. */
async function loadEvaluate() {
  if (aiModule === null) {
    aiModule = import("ai").catch((cause) => {
      aiModule = null;
      throw cause?.code === "ERR_MODULE_NOT_FOUND" ? missingPeer(cause) : cause;
    });
  }
  const mod = await aiModule;
  const fn = mod?.experimental_evaluate ?? mod?.evaluate ?? mod?.default?.experimental_evaluate ?? null;
  return typeof fn === "function" ? fn : null;
}

function missingPeer(cause) {
  // LM-X002 is not in src/core/diagnostics.mjs: review emits no LM-coded diagnostics, and the
  // catalogue belongs to the engine. The code travels on the error instead.
  return new EnvError("`vx lm review` needs the optional `ai` package, which is not installed", {
    code: "LM-X002",
    hint: INSTALL_HINT,
    cause,
  });
}

function gatewayKey(env) {
  for (const name of KEY_VARS) {
    const value = env?.[name];
    if (typeof value === "string" && value.trim() !== "") return name;
  }
  return null;
}

function missingKey() {
  return new EnvError("no AI_GATEWAY_API_KEY in the environment", {
    code: "LM-X002",
    hint: KEY_HINT,
  });
}

// The usual state of a fresh checkout and of every CI runner: neither half of the optional
// exception is present. Naming one of them sends the reader round the loop twice.
function missingBoth(cause) {
  return new EnvError(
    "`vx lm review` needs the optional `ai` package and an AI Gateway key; neither is present",
    { code: "LM-X002", hint: BOTH_HINT, cause },
  );
}

/** Nothing is dispatched until both halves are there; a missing one is the caller's to fix. */
async function preflight(env) {
  const key = gatewayKey(env);
  let peerError = null;
  try {
    await loadEvaluate();
  } catch (error) {
    peerError = error;
  }
  if (peerError) throw key ? peerError : missingBoth(peerError.cause ?? peerError);
  if (!key) throw missingKey();
}

/**
 * The adapter around the AI SDK 7 evaluation contract. Expected shape:
 *
 *   const { experimental_evaluate: evaluate } = await import("ai");
 *   const { answers } = await evaluate({
 *     model: "typesafe-ai/jev",
 *     state: { page: { …copy only… }, rules: [ …manifest editorial[] entries… ] },
 *     questions: [{ id, type: "boolean"|"score", question, criteria?, threshold? }],
 *     abortSignal,
 *   });
 *   // answers: [{ id, value, probability }]
 *
 * That surface is experimental and may have moved, so every plausible envelope is accepted and
 * **no failure of any kind escapes**: a wrong export, a refused provider, a network error or the
 * 20 s timeout all resolve to `{ unavailable: true }`. FR-044's AC requires exactly that — "Given
 * no Gateway access, when the tool runs, then it returns `unavailable: true` within the timeout
 * and the agent proceeds to sign-off with a note." An outage must never break the command.
 *
 * @param {{ state: object, questions: object[], model?: string, timeoutMs?: number }} args
 * @returns {Promise<{ unavailable: boolean, answers?: Array<{ id: string|null, value: unknown,
 *                     probability: number|null }>, reason?: string }>}
 */
export async function callEvaluator({ state, questions, model = DEFAULT_MODEL, timeoutMs = EVALUATE_TIMEOUT_MS }) {
  try {
    const evaluate = await loadEvaluate();
    if (!evaluate) {
      return { unavailable: true, reason: "the installed `ai` package exports no experimental_evaluate" };
    }
    const raw = await evaluate({
      model,
      state,
      questions,
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
    const answers = normaliseAnswers(raw, questions);
    if (answers.length === 0) return { unavailable: true, reason: "the evaluator returned no answers" };
    return { unavailable: false, answers };
  } catch (error) {
    return { unavailable: true, reason: error?.message ? String(error.message) : "the evaluator failed" };
  }
}

function keyedToList(obj) {
  return Object.entries(obj).map(([id, v]) => (isPlainObject(v) ? { id, ...v } : { id, value: v }));
}

function answerEnvelope(raw, questions) {
  if (Array.isArray(raw)) return raw;
  if (!isPlainObject(raw)) return [];
  for (const key of ["answers", "results", "evaluations", "decisions", "output", "data"]) {
    const value = raw[key];
    if (Array.isArray(value)) return value;
    if (isPlainObject(value)) return keyedToList(value);
  }
  if (questions.some((q) => Object.hasOwn(raw, q.id))) return keyedToList(raw);
  return [];
}

const firstDefined = (...values) => values.find((v) => v !== undefined && v !== null);

function firstNumber(...values) {
  const found = values.find((v) => typeof v === "number" && Number.isFinite(v));
  return found === undefined ? null : clamp01(found);
}

/** One answer per question, by id where the evaluator gives one, else by position. Idempotent,
 *  so an injected evaluator may return the provider's envelope untouched. */
export function normaliseAnswers(raw, questions) {
  const list = answerEnvelope(raw, questions);
  const out = [];
  for (const [i, entry] of list.entries()) {
    if (!isPlainObject(entry)) {
      if (entry === undefined || entry === null) continue;
      out.push({ id: questions[i]?.id ?? null, value: entry, probability: null });
      continue;
    }
    const id = firstDefined(entry.id, entry.questionId, entry.question_id, entry.key, entry.name, questions[i]?.id) ?? null;
    const value = firstDefined(
      entry.value, entry.answer, entry.result, entry.score, entry.verdict, entry.choice, entry.label, entry.output,
    );
    if (value === undefined) continue;
    out.push({ id: typeof id === "string" ? id : null, value, probability: firstNumber(entry.probability, entry.confidence, entry.p) });
  }
  return out;
}

const TRUTHY = /^(yes|true|y|pass|passes|ok|correct|1)$/i;
const FALSY = /^(no|false|n|fail|fails|incorrect|0)$/i;

function asBoolean(value) {
  if (typeof value === "boolean") return { value, probability: null };
  if (typeof value === "number" && Number.isFinite(value)) {
    const bool = value >= 0.5;
    return { value: bool, probability: clamp01(bool ? value : 1 - value) };
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (TRUTHY.test(text)) return { value: true, probability: null };
    if (FALSY.test(text)) return { value: false, probability: null };
  }
  return { value: null, probability: null };
}

/** Scores come back as 0..1, as a criterion name, or as an index into `criteria` (worst first). */
function asScore(value, criteria) {
  const levels = Array.isArray(criteria) ? criteria : [];
  const span = levels.length > 1 ? levels.length - 1 : 1;

  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    const index = levels.findIndex((c) => String(c).trim().toLowerCase() === text);
    if (index >= 0) return clamp01(index / span);
    const parsed = Number.parseFloat(text);
    if (Number.isFinite(parsed)) return asScore(parsed, criteria);
    return null;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value >= 0 && value <= 1) return value;
  if (levels.length > 1 && Number.isInteger(value)) {
    if (value <= levels.length - 1) return clamp01(value / span);
    if (value <= levels.length) return clamp01((value - 1) / span);
  }
  if (value > 1 && value <= 10) return clamp01(value / 10);
  if (value > 10 && value <= 100) return clamp01(value / 100);
  return clamp01(value);
}

/* ── the review ──────────────────────────────────────────────────────────────────────────── */

function rolesByLayout(manifest) {
  const map = new Map();
  for (const layout of Array.isArray(manifest?.layouts) ? manifest.layouts : []) {
    if (layout && typeof layout.id === "string") map.set(layout.id, typeof layout.role === "string" ? layout.role : "other");
  }
  return map;
}

function wanted(rules) {
  if (rules === null || rules === undefined) return null;
  const list = (Array.isArray(rules) ? rules : [rules])
    .flatMap((entry) => String(entry).split(","))
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  return list.length > 0 ? new Set(list) : null;
}

function selectRules(manifest, rules) {
  const declared = (Array.isArray(manifest?.editorial) ? manifest.editorial : [])
    .filter((rule) => isPlainObject(rule) && typeof rule.id === "string" && typeof rule.question === "string");
  const ids = wanted(rules);
  if (!ids) return declared;
  const unknown = [...ids].filter((id) => !declared.some((rule) => rule.id === id));
  if (unknown.length > 0) {
    throw new UsageError(`unknown editorial rule ${unknown.map((id) => `"${id}"`).join(", ")}`, {
      hint: declared.length > 0
        ? `This template declares: ${declared.map((rule) => rule.id).join(", ")}.`
        : "This template declares no editorial rules; drop --rules, or add `editorial[]` to its manifest.",
    });
  }
  return declared.filter((rule) => ids.has(rule.id));
}

function appliesTo(rule, role) {
  // A rule with no `appliesTo` is a rule about every page; the manifest schema makes the list
  // optional and an empty list is the least surprising reading of "unscoped".
  const list = Array.isArray(rule.appliesTo) ? rule.appliesTo.filter((r) => typeof r === "string") : [];
  return list.length === 0 || list.includes(role);
}

function questionFor(rule) {
  const type = rule.type === "score" ? "score" : "boolean";
  const question = { id: rule.id, type, question: rule.question };
  if (type === "score") {
    if (Array.isArray(rule.criteria) && rule.criteria.length > 0) question.criteria = rule.criteria;
    question.threshold = typeof rule.threshold === "number" ? rule.threshold : DEFAULT_THRESHOLD;
  }
  return question;
}

function findingFor(rule, page, answer) {
  const type = rule.type === "score" ? "score" : "boolean";
  const base = {
    pageId: page.id,
    ruleId: rule.id,
    rule: typeof rule.rule === "string" ? rule.rule : rule.question,
    question: rule.question,
    type,
  };
  if (type === "score") {
    const value = asScore(answer.value, rule.criteria);
    if (value === null) return null;
    const threshold = typeof rule.threshold === "number" ? rule.threshold : DEFAULT_THRESHOLD;
    return { ...base, value, threshold, below: value < threshold, probability: answer.probability };
  }
  const { value, probability } = asBoolean(answer.value);
  if (value === null) return null;
  return {
    ...base,
    value,
    threshold: null,
    below: value !== true,
    probability: answer.probability ?? probability,
  };
}

/** Worst first: a confident "no" outranks an unsure one, a low score outranks a high one. */
function badness(finding) {
  if (finding.type === "score") return typeof finding.value === "number" ? finding.value : 1;
  const p = typeof finding.probability === "number" ? finding.probability : 1;
  return finding.value === true ? p : 1 - p;
}

export function sortFindings(findings) {
  return [...findings].sort(
    (a, b) =>
      badness(a) - badness(b)
      || (a.pageIndex ?? 0) - (b.pageIndex ?? 0)
      || String(a.ruleId).localeCompare(String(b.ruleId), "en"),
  );
}

async function mapPool(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const width = Math.max(1, Math.min(Math.trunc(limit) || 1, items.length));
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (;;) {
        const i = next;
        next += 1;
        if (i >= items.length) return;
        out[i] = await worker(items[i], i);
      }
    }),
  );
  return out;
}

/**
 * What a review would send, computed without a provider: the pages whose layout role matches a
 * rule's `appliesTo`, each with its stripped state and its questions.
 *
 * `reviewMagnet` and `--dry-run` both go through here, so the dry run shows the very objects the
 * real run dispatches rather than a reconstruction of them.
 *
 * @param {object} spec the parsed data file
 * @param {{ manifest: object, contentSchema: object, rules?: string[]|string|null }} options
 * @returns {{ editorial: object[], tasks: object[], contentFlags: object[] }}
 */
export function planMagnet(spec, { manifest, contentSchema, rules = null } = {}) {
  const editorial = selectRules(manifest, rules);
  const roles = rolesByLayout(manifest);
  const contentFlags = [];
  const tasks = [];

  for (const [index, entry] of (Array.isArray(spec?.pages) ? spec.pages : []).entries()) {
    const page = isPlainObject(entry) ? entry : {};
    const id = typeof page.id === "string" && page.id !== "" ? page.id : `pages[${index}]`;
    const layout = typeof page.layout === "string" ? page.layout : null;
    const role = (layout && roles.get(layout)) ?? "other";
    for (const flag of flagSuspiciousContent(page)) contentFlags.push({ pageId: id, ...flag });

    const applicable = editorial.filter((rule) => appliesTo(rule, role));
    if (applicable.length === 0) continue;
    tasks.push({
      index,
      id,
      layout,
      role,
      rules: applicable,
      questions: applicable.map(questionFor),
      state: { page: stripPageForEvaluation(page, contentSchema), rules: applicable },
    });
  }
  return { editorial, tasks, contentFlags };
}

/** Bounded and total: no adapter, injected or real, may throw at the caller or hang the run. */
async function runEvaluator(evaluate, args) {
  const ms = Number.isFinite(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : EVALUATE_TIMEOUT_MS;
  // The adapter is expected to abort itself at `timeoutMs`; the grace lets its own reason win.
  const grace = Math.min(500, Math.ceil(ms / 4));
  let timer = null;
  try {
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ unavailable: true, reason: `the evaluator did not answer in ${ms} ms` }), ms + grace);
      timer.unref?.();
    });
    const result = await Promise.race([evaluate(args), guard]);
    return isPlainObject(result) ? result : { unavailable: true, reason: "the evaluator returned no envelope" };
  } catch (error) {
    return { unavailable: true, reason: error?.message ? String(error.message) : "the evaluator failed" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Review one magnet against its template's editorial rules (FR-027, FR-044).
 *
 * One request per page, at most `concurrency` in flight, copy fields only. Findings are
 * advisory: nothing here writes a file, and nothing here can fail a build.
 *
 * @param {object|string} dataFile the parsed data file, or a path to one
 * @param {{ manifest: object, contentSchema: object, model?: string, rules?: string[]|string|null,
 *           concurrency?: number, strict?: boolean, env?: object, timeoutMs?: number,
 *           evaluate?: Function, evaluator?: Function }} options — `evaluate` is the seam: pass
 *           an adapter and no provider, key or network is touched
 * @returns {Promise<{ findings: object[], unavailable: boolean, model: string, pages: object[],
 *                     ms: number, contentFlags: object[], belowCount: number, exitCode: number }>}
 */
export async function reviewMagnet(dataFile, {
  manifest,
  contentSchema,
  model = DEFAULT_MODEL,
  rules = null,
  concurrency = DEFAULT_CONCURRENCY,
  strict = false,
  env = process.env,
  timeoutMs = EVALUATE_TIMEOUT_MS,
  evaluate,
  evaluator = evaluate ?? callEvaluator,
} = {}) {
  const started = performance.now();
  const spec = typeof dataFile === "string"
    ? parseJson(await readFile(dataFile, "utf8"), path.basename(dataFile))
    : dataFile;
  const { editorial, tasks, contentFlags } = planMagnet(spec, { manifest, contentSchema, rules });

  const done = (extra) => ({
    findings: [],
    unavailable: false,
    model,
    pages: [],
    ms: Math.round(performance.now() - started),
    contentFlags,
    belowCount: 0,
    exitCode: 0,
    ...extra,
  });

  if (tasks.length === 0) {
    return done({ reason: editorial.length === 0 ? "the template declares no editorial rules" : "no page matches a rule's appliesTo" });
  }

  // Preflight, before a single page is dispatched: a missing peer or a missing key is an
  // environment error the caller can fix, not an outage to shrug off. An injected evaluator
  // (tests, an agent with its own Gateway connection) brings its own transport and key.
  if (evaluator === callEvaluator) await preflight(env);

  const results = await mapPool(tasks, concurrency, async (task) => {
    const { state, questions } = task;
    const pageStarted = performance.now();
    const answered = await runEvaluator(evaluator, { state, questions, model, timeoutMs });
    const ms = Math.round(performance.now() - pageStarted);

    // A malformed envelope is an outage like any other: no answers, no findings, no throw.
    const answers = answered.unavailable === true ? [] : normaliseAnswers(answered.answers ?? answered, questions);
    if (answered.unavailable === true || answers.length === 0) {
      const reason = answered.reason ?? "the evaluator returned no answers";
      return {
        record: { id: task.id, layout: task.layout, role: task.role, rules: task.rules.length, ok: false, ms, reason },
        findings: [],
      };
    }

    const byId = new Map();
    for (const [i, answer] of answers.entries()) {
      byId.set(answer.id ?? questions[i]?.id ?? `#${i}`, answer);
    }

    const findings = [];
    const missing = [];
    for (const rule of task.rules) {
      const answer = byId.get(rule.id);
      if (!answer) {
        missing.push(rule.id);
        continue;
      }
      const finding = findingFor(rule, { id: task.id }, answer);
      if (finding) findings.push({ ...finding, pageIndex: task.index });
      else missing.push(rule.id);
    }
    return {
      record: { id: task.id, layout: task.layout, role: task.role, rules: task.rules.length, ok: true, ms, ...(missing.length > 0 ? { missing } : {}) },
      findings,
    };
  });

  const pages = results.map((r) => r.record);
  const findings = sortFindings(results.flatMap((r) => r.findings)).map(({ pageIndex, ...finding }) => finding);
  const belowCount = findings.filter((f) => f.below).length;
  const unavailable = pages.some((p) => !p.ok);

  return {
    findings,
    unavailable,
    model,
    pages,
    ms: Math.round(performance.now() - started),
    contentFlags,
    belowCount,
    exitCode: strict && belowCount > 0 ? 1 : 0,
  };
}

/* ── the command ─────────────────────────────────────────────────────────────────────────── */

function relativise(file, root) {
  const rel = path.relative(root, file);
  return rel === "" || rel.startsWith("..") ? file : rel;
}

async function templateContext(workspace) {
  const resolved = await resolveTemplate(workspace.config, { cwd: workspace.root, root: workspace.root });
  const { entries, manifest } = await readPackageEntries(resolved.file);
  const schemaPath = typeof manifest.schema === "string" ? manifest.schema : "schema/content.schema.json";
  const bytes = entries.get(schemaPath);
  if (!bytes) {
    throw new UsageError(`${path.basename(resolved.file)} carries no content schema at ${schemaPath}`, {
      path: resolved.file,
      hint: "Re-pack the template from source (`vx lm pack <template-dir>`); review needs the schema to tell copy from machinery.",
    });
  }
  return { file: resolved.file, manifest, contentSchema: parseJson(decode(bytes), schemaPath) };
}

function resolveTargets(positionals, { workspace, cwd }) {
  const contentDir = workspace.dirs.contentDir;
  return positionals.map((arg) => {
    const candidates = [path.resolve(cwd, arg), path.resolve(contentDir, arg), path.resolve(contentDir, `${arg}.json`)];
    const found = candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
    if (!found) {
      throw new UsageError(`no data file at ${arg}`, {
        path: arg,
        hint: `Pass a path, or the slug of a file in ${relativise(contentDir, workspace.root)}; \`vx lm list\` prints them.`,
      });
    }
    return found;
  });
}

function verdictLine(magnets, belowCount, flagCount) {
  const reviewed = magnets.reduce((n, m) => n + m.pages.length, 0);
  const tail = [belowCount === 0 ? "nothing below threshold" : `${plural(belowCount, "finding")} below threshold`];
  if (flagCount > 0) tail.push(`${plural(flagCount, "string")} flagged as instruction-shaped content`);
  return `reviewed ${plural(reviewed, "page")} in ${plural(magnets.length, "magnet")}: ${tail.join(", ")}`;
}

function humanSummaryFor({ magnets, findings, belowCount, contentFlags, unavailable }) {
  return (reporter) => {
    if (findings.length > 0) {
      reporter.table(
        findings.map((f) => ({
          magnet: f.slug,
          page: f.pageId,
          rule: f.ruleId,
          answer: f.type === "score" ? f.value.toFixed(2) : f.value ? "yes" : "no",
          threshold: f.threshold === null ? "" : f.threshold.toFixed(2),
          verdict: f.below ? "below" : "ok",
        })),
        [
          { key: "magnet" },
          { key: "page" },
          { key: "rule" },
          { key: "answer", align: "right" },
          { key: "threshold", align: "right" },
          { key: "verdict" },
        ],
      );
    }
    for (const flag of contentFlags) {
      reporter.warn(`${flag.slug} ${flag.pageId}${flag.pointer}: instruction-shaped copy (${flag.pattern}) — "${flag.text}"`);
    }
    if (unavailable) {
      reporter.warn("the evaluator was unavailable for at least one page; those pages carry no findings");
    }
    reporter.info(verdictLine(magnets, belowCount, contentFlags.length));
    if (belowCount > 0) {
      reporter.info("findings are advisory: fix the page or keep it, no build depends on them");
    }
  };
}

const indent = (text, pad = "    ") => text.split("\n").map((l) => `${pad}${l}`).join("\n");

/**
 * The dry run is the only way to see the projection: it prints the exact bytes a real run would
 * send, so the stripping can be audited by anyone with a terminal and no Gateway key.
 */
function dryRunSummaryFor(pages, model) {
  return (reporter) => {
    for (const page of pages) {
      reporter.info(`${page.slug}  ${page.pageId}  [${page.role}]  ${page.rules.join(", ")}`);
      for (const question of page.questions) reporter.info(indent(`${question.id}: ${question.question}`, "  "));
      reporter.info(indent(JSON.stringify(page.state, null, 2)));
    }
    reporter.info(`dry run: ${plural(pages.length, "page")} would go to ${model}; nothing was sent`);
  };
}

/**
 * `vx lm review [<slug>] [--strict] [--dry-run] [--model <id>] [--rules <id,…>]`.
 *
 * @param {{ args: { values: object, positionals: string[] }, reporter: object, cwd: string,
 *           env?: object }} ctx
 * @returns {Promise<{ exitCode: number, payload: object, diagnostics: object[] }>}
 */
export async function cmdReview(ctx) {
  const { args, reporter, cwd } = ctx;
  const values = args?.values ?? {};
  const positionals = args?.positionals ?? [];
  const env = ctx.env ?? process.env;
  const strict = Boolean(values.strict);
  const model = typeof values.model === "string" && values.model !== "" ? values.model : DEFAULT_MODEL;

  const workspace = findWorkspace(cwd);
  const { manifest, contentSchema } = await templateContext(workspace);

  const targets = positionals.length > 0
    ? resolveTargets(positionals, { workspace, cwd })
    : await listFiles(workspace.dirs.contentDir, { ext: ".json" });

  if (targets.length === 0) {
    return {
      exitCode: 0,
      diagnostics: [],
      payload: {
        model,
        magnets: [],
        findings: [],
        contentFlags: [],
        unavailable: false,
        humanSummary: (r) =>
          r.info(`no data files in ${relativise(workspace.dirs.contentDir, workspace.root)} — \`vx lm new <slug>\` writes the first one`),
      },
    };
  }

  const rules = values.rules ?? null;

  // Everything a real run does except the model call. No key, no `ai`, no network: this is how
  // the stripping is verified, and it is the whole command minus the one line that costs money.
  if (values["dry-run"] === true) {
    reporter.step(`planning ${plural(targets.length, "magnet")} for ${model}`);
    const pages = [];
    for (const file of targets) {
      const rel = relativise(file, workspace.root);
      const spec = parseJson(await readFile(file, "utf8"), rel);
      const slug = typeof spec?.slug === "string" && spec.slug !== "" ? spec.slug : path.basename(file, ".json");
      for (const task of planMagnet(spec, { manifest, contentSchema, rules }).tasks) {
        pages.push({
          slug,
          file: rel,
          pageId: task.id,
          layout: task.layout,
          role: task.role,
          rules: task.rules.map((rule) => rule.id),
          questions: task.questions,
          state: task.state,
        });
      }
    }
    return {
      exitCode: 0,
      diagnostics: [],
      payload: { dryRun: true, model, pages, humanSummary: dryRunSummaryFor(pages, model) },
    };
  }

  reporter.step(`reviewing ${plural(targets.length, "magnet")} with ${model}`);

  const magnets = [];
  for (const file of targets) {
    const rel = relativise(file, workspace.root);
    const spec = parseJson(await readFile(file, "utf8"), rel);
    const slug = typeof spec?.slug === "string" && spec.slug !== "" ? spec.slug : path.basename(file, ".json");
    const result = await reviewMagnet(spec, {
      manifest,
      contentSchema,
      model,
      rules,
      strict,
      env,
    });
    reporter.step(`${slug}: ${plural(result.pages.length, "page")} in ${result.ms} ms`);
    magnets.push({ slug, file: rel, ...result });
  }

  const findings = magnets.flatMap((m) => m.findings.map((f) => ({ slug: m.slug, ...f })));
  const contentFlags = magnets.flatMap((m) => m.contentFlags.map((f) => ({ slug: m.slug, ...f })));
  const belowCount = findings.filter((f) => f.below).length;
  const unavailable = magnets.some((m) => m.unavailable);

  return {
    // Advisory by construction (FR-044): only --strict plus a finding below threshold fails.
    exitCode: strict && belowCount > 0 ? 1 : 0,
    diagnostics: [],
    payload: {
      model,
      magnets: magnets.map((m) => ({
        slug: m.slug,
        file: m.file,
        pages: m.pages,
        findings: m.findings,
        contentFlags: m.contentFlags,
        unavailable: m.unavailable,
        ms: m.ms,
      })),
      findings,
      contentFlags,
      belowCount,
      unavailable,
      humanSummary: humanSummaryFor({ magnets, findings, belowCount, contentFlags, unavailable }),
    },
  };
}
