// Every FR-015 rule, one pure function each, enumerated in RULES so the catalogue, the skill
// and the tests can walk them. A rule reads the data file and the context it was handed; it
// never touches the filesystem and never renders anything.

import path from "node:path";
import { diag, formatPointer } from "../core/diagnostics.mjs";
import { collectText, normalise } from "../core/text.mjs";
import { layoutById } from "../pkg/manifest.mjs";
import { checkTemplateRef, resolveLocale } from "../workspace/resolve.mjs";
import {
  blockNamesFrom,
  compileBlock,
  compileEnvelope,
  compileLayout,
  layoutNamesFrom,
  validateWith,
} from "./schema.mjs";

/**
 * @typedef {{ manifest: object, contentSchema: object, workspace: object|null,
 *             allSlugs: Map<string, string[]>, strict: boolean, file?: string|null,
 *             assets?: Set<string>, assetList?: string[],
 *             labels?: { locale: string, available: Set<string>, required: Set<string> },
 *             workspaceAssetsLabel?: string|null,
 *             hasWorkspaceAsset?: (relPath: string) => boolean }} CheckContext
 */

const quote = (v) => `"${v}"`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function listOf(values, limit = 12) {
  const all = [...values];
  const head = all.slice(0, limit).map((v) => quote(v)).join(", ");
  return all.length > limit ? `${head} (+${all.length - limit} more)` : head;
}

// A hint is an instruction. Thirty-five pointers on one line is not one, so anything whose
// length is bounded by the author's file rather than by the vocabulary gets named three deep.
function few(values, limit = 3) {
  const all = [...values];
  const head = all.slice(0, limit).join(", ");
  return all.length > limit ? `${head} … and ${all.length - limit} more` : head;
}

const pagesOf = (dataFile) => (Array.isArray(dataFile?.pages) ? dataFile.pages : []);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const blocksOf = (page) => (Array.isArray(page?.blocks) ? page.blocks : []);

function layoutSchemaOf(ctx, layoutId) {
  return ctx.contentSchema?.$defs?.layouts?.[layoutId];
}

function blockSchemaOf(ctx, type) {
  return ctx.contentSchema?.$defs?.blocks?.[type];
}

/** A layout the author may use: the manifest renders it, or the schema declares its shape. */
function layoutKnown(ctx, layoutId) {
  return Boolean(layoutById(ctx.manifest, layoutId)) || Boolean(layoutSchemaOf(ctx, layoutId));
}

function roleOf(ctx, page) {
  return layoutById(ctx.manifest, page?.layout)?.role ?? "other";
}

function flowsFreely(ctx, page) {
  return page?.flow === true || layoutById(ctx.manifest, page?.layout)?.flow === true;
}

function pageSubject(page, index) {
  const id = typeof page?.id === "string" ? page.id : String(index + 1);
  const layout = typeof page?.layout === "string" ? ` (layout ${quote(page.layout)})` : "";
  return `page ${quote(id)}${layout}`;
}

function layoutMenu(ctx) {
  const layouts = Array.isArray(ctx.manifest?.layouts) ? ctx.manifest.layouts : [];
  if (layouts.length > 0) return layouts.map((l) => `${l.id} (${l.role ?? "other"})`).join(", ");
  return layoutNamesFrom(ctx.contentSchema).join(", ");
}

function blockMenu(ctx) {
  return blockNamesFrom(ctx.contentSchema).join(", ");
}

/** Every string in a subtree, with its JSON pointer. */
function* strings(value, segments = []) {
  if (typeof value === "string") {
    yield { pointer: formatPointer(segments), value, key: segments.at(-1) ?? null };
    return;
  }
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) yield* strings(item, [...segments, i]);
    return;
  }
  if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) yield* strings(item, [...segments, key]);
  }
}

// --- rules -----------------------------------------------------------------

/** LM-E012. The layout is the one thing an author cannot invent. */
function unknownLayout(dataFile, ctx) {
  const out = [];
  pagesOf(dataFile).forEach((page, i) => {
    const layout = page?.layout;
    if (typeof layout !== "string" || layout === "") return;
    if (layoutKnown(ctx, layout)) return;
    out.push(
      diag("LM-E012", {
        path: `/pages/${i}/layout`,
        message: `unknown layout ${quote(layout)} on page entry ${i + 1}`,
        hint: `Set ${quote("layout")} to one the template declares: ${layoutMenu(ctx)}. \`vx lm vocab\` prints what each one takes.`,
        meta: { layout, available: layoutNamesFrom(ctx.contentSchema) },
      }),
    );
  });
  return out;
}

/** LM-E001. A block type is vocabulary, not layout: the data file never defines a new one. */
function unknownBlock(dataFile, ctx) {
  const out = [];
  const known = new Set(blockNamesFrom(ctx.contentSchema));
  if (known.size === 0) return out;
  const menu = blockMenu(ctx);
  const ask = "To add a visual idea, ask the template coder; the data file never defines layout.";
  pagesOf(dataFile).forEach((page, i) => {
    blocksOf(page).forEach((block, j) => {
      const pointer = `/pages/${i}/blocks/${j}`;
      if (!isObject(block)) {
        out.push(
          diag("LM-E001", {
            path: pointer,
            message: `block ${j + 1} of ${pageSubject(page, i)} is not an object`,
            hint: `Write the block as { "type": "…", … } using one of: ${menu}. ${ask}`,
            meta: { available: [...known] },
          }),
        );
        return;
      }
      const type = block.type;
      if (typeof type !== "string" || type === "") {
        out.push(
          diag("LM-E001", {
            path: `${pointer}/type`,
            message: `block ${j + 1} of ${pageSubject(page, i)} has no ${quote("type")}`,
            hint: `Set ${quote("type")} to one of: ${menu}. ${ask}`,
            meta: { available: [...known] },
          }),
        );
        return;
      }
      if (known.has(type)) return;
      out.push(
        diag("LM-E001", {
          path: `${pointer}/type`,
          message: `unknown block type ${quote(type)} on ${pageSubject(page, i)}`,
          hint: `Change ${quote("type")} to one the template declares: ${menu}. ${ask}`,
          meta: { type, available: [...known] },
        }),
      );
    });
  });
  return out;
}

/** LM-E002. Envelope, then page entry, then block — contract 6.5, in that order. */
function schemaViolations(dataFile, ctx) {
  const out = [];
  out.push(...validateWith(compileEnvelope(), dataFile, { basePointer: "", subject: "the data file" }));

  pagesOf(dataFile).forEach((page, i) => {
    if (!isObject(page)) return;
    const layout = page.layout;
    if (typeof layout !== "string" || !layoutSchemaOf(ctx, layout)) return;
    const validate = compileLayout(ctx.contentSchema, layout);
    // Errors inside a block belong to the block pass, where the type is known and the
    // pointer can name the offending prop.
    const inBlock = new RegExp(`^/pages/${i}/blocks/\\d+(/|$)`);
    for (const d of validateWith(validate, page, {
      basePointer: `/pages/${i}`,
      subject: pageSubject(page, i),
    })) {
      if (!inBlock.test(d.path ?? "")) out.push(d);
    }

    blocksOf(page).forEach((block, j) => {
      if (!isObject(block) || typeof block.type !== "string") return;
      if (!blockSchemaOf(ctx, block.type)) return;
      out.push(
        ...validateWith(compileBlock(ctx.contentSchema, block.type), block, {
          basePointer: `/pages/${i}/blocks/${j}`,
          subject: `block ${quote(block.type)}`,
        }),
      );
    });
  });

  // The envelope and the layout schema overlap on `id` and `layout`; say each thing once.
  const seen = new Set();
  return out.filter((d) => {
    const key = `${d.path}|${d.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const ASSET_LIKE = /\.(png|jpe?g|webp|gif|svg|avif|pdf|ttf|otf|woff2?)$/i;
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

// Property names that name a file across template families. The schema marking below is the
// authority; this list is what carries a template whose schema has not been marked up yet.
const ASSET_PROPERTY = /^(photos?|images?|img|picture|portrait|avatar|logo|icon|artwork|illustration|graphic|poster|thumbnail|background|src|font|fontFile|file|asset)$/i;
const ASSET_PROPERTY_SUFFIX = /(Images?|Photo|Icon|Logo|Asset|Src|Picture|Graphic|Font|Portrait)$/;

/** Does this property name, on its own, say "a file the renderer opens"? */
export function isAssetProperty(name) {
  return typeof name === "string" && (ASSET_PROPERTY.test(name) || ASSET_PROPERTY_SUFFIX.test(name));
}

/**
 * The one verdict `check`, `build` and `new` share on whether a string property holds an asset
 * path: the schema where it speaks (`vx.asset`, `format`), the property name where it is silent.
 * @returns {"asset"|"copy"|null}
 */
export function assetFieldVerdict(node, name) {
  const fromSchema = schemaVerdict(node);
  if (fromSchema) return fromSchema;
  return isAssetProperty(name) ? "asset" : null;
}

/** Follow a local `#/…` $ref. The content schema is self-contained (contract 6.5). */
function deref(root, node, depth = 0) {
  if (!isObject(node)) return null;
  if (typeof node.$ref !== "string") return node;
  if (depth > 8 || !node.$ref.startsWith("#/")) return null;
  let cur = root;
  for (const raw of node.$ref.slice(2).split("/")) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    cur = isObject(cur) ? cur[key] : null;
  }
  return deref(root, cur, depth + 1);
}

function propertyNode(root, node, key, depth = 0) {
  if (!isObject(node) || depth > 8) return null;
  const direct = deref(root, node.properties?.[key]);
  if (direct) return direct;
  for (const branch of ["allOf", "oneOf", "anyOf"]) {
    for (const sub of Array.isArray(node[branch]) ? node[branch] : []) {
      const found = propertyNode(root, deref(root, sub), key, depth + 1);
      if (found) return found;
    }
  }
  return isObject(node.additionalProperties) ? deref(root, node.additionalProperties) : null;
}

function itemsNode(root, node) {
  if (!isObject(node) || Array.isArray(node.items)) return null;
  return deref(root, node.items);
}

/**
 * What the content schema says a string is: `"asset"` — a path the renderer will open —
 * `"copy"` — prose a human reads — or null when the schema is silent and only the shape of
 * the value is left to go on. `vx.asset` is the marking a template should carry (contract 6.5
 * extension point); `format` is the JSON-Schema-native way to say the same thing.
 */
function schemaVerdict(node) {
  if (!isObject(node)) return null;
  const vx = isObject(node.vx) ? node.vx : null;
  if (vx?.asset === true || vx?.kind === "asset") return "asset";
  if (node.format === "vx-asset" || node.format === "asset-path") return "asset";
  if (vx?.asset === false) return "copy";
  // Copy is read, never opened: a `text` or `derived` property is never an asset reference.
  if (vx?.text === true || vx?.derived === true) return "copy";
  return null;
}

const lastName = (segments) => {
  for (let i = segments.length - 1; i >= 0; i -= 1) if (typeof segments[i] === "string") return segments[i];
  return null;
};

/** Every string with its pointer *and* the schema's verdict on the property holding it. */
function* markedStrings(value, node, root, segments) {
  if (typeof value === "string") {
    yield { pointer: formatPointer(segments), value, key: lastName(segments), verdict: schemaVerdict(node) };
    return;
  }
  if (Array.isArray(value)) {
    const items = itemsNode(root, node);
    for (const [i, item] of value.entries()) yield* markedStrings(item, items, root, [...segments, i]);
    return;
  }
  if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      yield* markedStrings(item, propertyNode(root, node, key), root, [...segments, key]);
    }
  }
}

function envelopeProperty(name) {
  try {
    const root = compileEnvelope().vxRoot ?? null;
    return { root, node: isObject(root) ? deref(root, root.properties?.[name]) : null };
  } catch {
    // The envelope is the engine's own file; if it cannot be read the schema pass says so.
    return { root: null, node: null };
  }
}

/**
 * Walk the authored sections against the schema that describes them: a page entry against its
 * layout, a block against its type, `meta` against the envelope.
 */
function* schemaWalk(dataFile, ctx) {
  const root = isObject(ctx.contentSchema) ? ctx.contentSchema : null;
  const pages = pagesOf(dataFile);
  for (const [i, page] of pages.entries()) {
    if (!isObject(page)) {
      yield* markedStrings(page, null, root, ["pages", i]);
      continue;
    }
    const layoutNode = typeof page.layout === "string" ? deref(root, layoutSchemaOf(ctx, page.layout)) : null;
    for (const [key, child] of Object.entries(page)) {
      if (key === "blocks") continue;
      yield* markedStrings(child, propertyNode(root, layoutNode, key), root, ["pages", i, key]);
    }
    for (const [j, block] of blocksOf(page).entries()) {
      const type = isObject(block) ? block.type : null;
      const blockNode = typeof type === "string" ? deref(root, blockSchemaOf(ctx, type)) : null;
      yield* markedStrings(block, blockNode, root, ["pages", i, "blocks", j]);
    }
  }
  const meta = envelopeProperty("meta");
  yield* markedStrings(dataFile?.meta, meta.node, meta.root, ["meta"]);
}

/** `assets/`, the prefix the package's own asset names carry, in the three forms authors write. */
function assetsRootPrefixes(ctx) {
  const declared = ctx.manifest?.assetsRoot;
  const name = (typeof declared === "string" && declared !== "" ? declared : "assets")
    .replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
  return name === "" ? [] : [`${name}/`, `./${name}/`, `/${name}/`];
}

/**
 * Which strings are asset references. The schema decides where it speaks; where it is silent
 * the property name decides; only then does the shape of the string get a vote. The old test
 * (no whitespace *and* a known extension) let `"assets/people/no such file.png"` and every
 * scaffold placeholder through check and into a hard build failure.
 */
function assetCandidates(dataFile, ctx) {
  const prefixes = assetsRootPrefixes(ctx);
  const out = [];
  for (const found of schemaWalk(dataFile, ctx)) {
    const value = found.value.trim();
    if (value === "" || EXTERNAL.test(value)) continue;
    if (found.verdict === "copy") continue;
    const placeholder = PLACEHOLDER.test(value);
    // A field the schema or its name identifies as a path is an asset reference whatever it
    // holds: a `TODO` there is not copy an author fills in later, it is a build that fails on
    // the first run. `check` has to say so before `build` does.
    if (found.verdict === "asset" || isAssetProperty(found.key)) {
      out.push({ ...found, value, placeholder });
      continue;
    }
    // Everywhere else `vx lm new` seeds the string with TODO and LM-W005 owns it.
    if (placeholder) continue;
    if (value.length > 200 || /[\n\r]/.test(value)) continue;
    const underAssetsRoot = prefixes.some((prefix) => value.startsWith(prefix));
    // A sentence may end in a word with a dot in it; a path holds a slash or no space at all.
    const looksLikeFile = ASSET_LIKE.test(value) && (!/\s/.test(value) || value.includes("/"));
    if (underAssetsRoot || looksLikeFile) out.push({ ...found, value });
  }
  return out;
}

/** The workspace asset root as the author sees it: `assets/`, or null outside a workspace. */
function workspaceAssetsLabel(ctx) {
  const label = ctx.workspaceAssetsLabel;
  if (typeof label !== "string" || label === "") return null;
  return `${label.replace(/^\.\//, "").replace(/\/+$/, "")}/`;
}

/**
 * LM-E003. The same two roots `ctx.asset()` resolves against at build time: the package's
 * assets root, then the workspace's assets directory (a path relative to that directory, with
 * or without the `assets/` prefix). A placeholder in an asset field is reported here, not as
 * LM-W005, because it is a path the renderer will open, not copy.
 */
function missingAsset(dataFile, ctx) {
  const assets = ctx.assets ?? new Set();
  const inWorkspace = typeof ctx.hasWorkspaceAsset === "function" ? ctx.hasWorkspaceAsset : () => false;
  const packageLabel = assetsRootPrefixes(ctx)[0] ?? "assets/";
  const wsLabel = workspaceAssetsLabel(ctx);
  const roots = wsLabel
    ? `in neither the package (${packageLabel}) nor the workspace (${wsLabel})`
    : `not in the package (${packageLabel}), and there is no workspace assets directory here`;
  const where = wsLabel
    ? `A magnet's own imagery goes in the workspace's ${wsLabel} directory and is named by its path under it; brand imagery is what the package carries.`
    : `Brand imagery is what the package carries; a magnet's own imagery goes in a workspace's assets directory (\`vx lm init\` creates it).`;
  const out = [];
  for (const { pointer, value, placeholder } of assetCandidates(dataFile, ctx)) {
    const normalised = value.replace(/^\.\//, "").replace(/^\//, "");
    const carried = ctx.assetList ?? [...assets];
    if (placeholder) {
      out.push(
        diag("LM-E003", {
          path: pointer,
          message: `asset ${quote(value)} is a placeholder, and this field is a path, not copy`,
          hint: `Point it at a file in the package${carried.length > 0 ? ` (${listOf(carried, 6)})` : ""} or the workspace's ${wsLabel ?? "assets/"} directory — or drop the field. ${where}`,
          meta: { asset: value, placeholder: true },
        }),
      );
      continue;
    }
    if (assets.has(normalised) || assets.has(value) || inWorkspace(normalised)) continue;
    out.push(
      diag("LM-E003", {
        path: pointer,
        message: `asset ${quote(value)} is ${roots}`,
        hint: `${where}${carried.length > 0 ? ` The package carries: ${listOf(carried, 8)}.` : ""} Fix the path, put the file where it is looked for, or drop the field.`,
        meta: { asset: value },
      }),
    );
  }
  return out;
}

/** LM-E202. */
function unsupportedLocale(dataFile, ctx) {
  if (typeof dataFile?.locale !== "string") return [];
  return resolveLocale(ctx.manifest, dataFile.locale, { path: "/locale" }).diagnostics;
}

/** LM-E009. */
function templateMismatch(dataFile, ctx) {
  if (typeof dataFile?.template !== "string") return [];
  return checkTemplateRef(dataFile.template, ctx.manifest, { path: "/template" });
}

/** LM-E008. Two magnets with one slug overwrite each other's PDF. */
function duplicateSlug(dataFile, ctx) {
  const slug = dataFile?.slug;
  if (typeof slug !== "string" || slug === "") return [];
  const files = ctx.allSlugs?.get(slug) ?? [];
  if (files.length < 2) return [];
  const others = files.filter((f) => path.resolve(f) !== path.resolve(ctx.file ?? "")).map((f) => path.basename(f));
  if (others.length === 0) return [];
  return [
    diag("LM-E008", {
      path: "/slug",
      message: `slug ${quote(slug)} is also claimed by ${others.join(", ")}`,
      hint: `Give this magnet its own slug and rename the file to match it; the slug names the PDF, so two files sharing one slug overwrite each other.`,
      meta: { slug, files: others },
    }),
  ];
}

/** LM-E011. Page ids address the entries: sources[], the toc and the build report all use them. */
function duplicatePageId(dataFile) {
  const seen = new Map();
  const out = [];
  pagesOf(dataFile).forEach((page, i) => {
    const id = page?.id;
    if (typeof id !== "string" || id === "") return;
    if (!seen.has(id)) {
      seen.set(id, i);
      return;
    }
    out.push(
      diag("LM-E011", {
        path: `/pages/${i}/id`,
        message: `page id ${quote(id)} is already used by page entry ${seen.get(id) + 1}`,
        hint: `Rename this entry's ${quote("id")} — ids address entries in sources[] and in the build report, so they must be unique.`,
        meta: { id, first: seen.get(id) },
      }),
    );
  });
  return out;
}

function capacityOf(ctx, layoutId) {
  const manifestLayout = layoutById(ctx.manifest, layoutId);
  const schemaLayout = layoutSchemaOf(ctx, layoutId);
  for (const value of [manifestLayout?.capacity, manifestLayout?.vx?.capacity, schemaLayout?.vx?.capacity]) {
    if (Number.isInteger(value) && value > 0) return value;
  }
  return null;
}

/** LM-E010. The listing is derived, so the author cannot see it overflow until it does. */
function contentsCapacity(dataFile, ctx) {
  const listed = pagesOf(dataFile).filter((page) => isObject(page?.toc)).length;
  const out = [];
  pagesOf(dataFile).forEach((page, i) => {
    if (roleOf(ctx, page) !== "contents") return;
    const capacity = capacityOf(ctx, page.layout);
    if (capacity === null || listed <= capacity) return;
    out.push(
      diag("LM-E010", {
        path: `/pages/${i}`,
        message: `${listed} page entries carry ${quote("toc")}; layout ${quote(page.layout)} lists at most ${capacity}`,
        hint: `Remove ${quote("toc")} from ${plural(listed - capacity, "page entry")}, or add a second ${quote(page.layout)} entry after this one so the listing continues there.`,
        meta: { listed, capacity },
      }),
    );
  });
  return out;
}

/** LM-E013. */
function flowForbidden(dataFile, ctx) {
  const out = [];
  pagesOf(dataFile).forEach((page, i) => {
    if (page?.flow !== true) return;
    const layout = layoutById(ctx.manifest, page.layout);
    if (!layout || layout.flow === true) return;
    out.push(
      diag("LM-E013", {
        path: `/pages/${i}/flow`,
        message: `layout ${quote(page.layout)} renders one physical page; ${pageSubject(page, i)} asks to flow`,
        hint: `Remove ${quote("flow")} from this entry and cut the copy until it fits, or split it into two entries of this layout.`,
        meta: { layout: page.layout },
      }),
    );
  });
  return out;
}

function flattenKeys(value, prefix = "", out = new Set()) {
  if (!isObject(value)) return out;
  for (const [key, child] of Object.entries(value)) {
    const full = prefix === "" ? key : `${prefix}.${key}`;
    if (isObject(child)) flattenKeys(child, full, out);
    else out.add(full);
  }
  return out;
}

/** LM-E005. A missing label prints as an empty string, which nobody notices until print. */
function missingLabels(dataFile, ctx) {
  const labels = ctx.labels;
  if (!labels || labels.required.size === 0) return [];
  const supplied = flattenKeys(dataFile?.labels ?? {});
  const missing = [...labels.required].filter((key) => !labels.available.has(key) && !supplied.has(key)).sort();
  return missing.map((key) =>
    diag("LM-E005", {
      path: `/labels/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`,
      message: `the template needs the label ${quote(key)}, and locale ${quote(labels.locale)} does not carry it`,
      hint: `Add ${JSON.stringify({ [key]: "…" })} under the data file's ${quote("labels")}, or ask the template coder for a complete ${labels.locale} label file.`,
      meta: { key, locale: labels.locale },
    }),
  );
}

const PLACEHOLDER = /\bTODO\b|\bTKTK\b|lorem ipsum|<placeholder>/i;

/** LM-W005. `vx lm new` seeds these; shipping one is the failure mode. */
function placeholderText(dataFile, ctx = {}) {
  const out = [];
  const byPage = new Map();
  // A placeholder in an asset field is LM-E003's finding: a path, not copy.
  const assetFields = new Set(
    assetCandidates(dataFile, ctx).filter((c) => c.placeholder).map((c) => c.pointer),
  );
  for (const section of ["pages", "meta", "labels", "sources"]) {
    for (const { pointer, value } of strings(dataFile?.[section], [section])) {
      if (!PLACEHOLDER.test(value) || assetFields.has(pointer)) continue;
      const page = /^\/pages\/(\d+)(\/|$)/.exec(pointer);
      if (page) {
        const bucket = byPage.get(page[1]) ?? [];
        bucket.push(pointer);
        byPage.set(page[1], bucket);
      } else {
        out.push(
          diag("LM-W005", {
            path: pointer,
            message: `placeholder text left in ${pointer}`,
            hint: `Replace the placeholder with the supplied copy; \`build --strict\` refuses to ship it.`,
            meta: { pointers: [pointer] },
          }),
        );
      }
    }
  }
  for (const [index, pointers] of [...byPage.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
    const page = pagesOf(dataFile)[Number(index)];
    out.push(
      diag("LM-W005", {
        path: `/pages/${index}`,
        message: `${plural(pointers.length, "placeholder")} left on ${pageSubject(page, Number(index))}: ${few(pointers)}`,
        hint: `Replace the placeholder text at ${few(pointers)} with the supplied copy; \`build --strict\` refuses to ship it. The full list is in this diagnostic's \`meta.pointers\`.`,
        meta: { pointers },
      }),
    );
  }
  return out;
}

// The risk is real only when the page is nearly full — a section ending within ~15 pt of the
// box bottom either spills the whole block or leaves a blank page. `check` runs before any
// measurement, so it cannot know that; the house style closes most sections with a callout and
// ships fine. Hence: --strict only, and only where the block count makes a full page plausible.
const CROWDED_PAGE = 5;

/** LM-W001. A block that cannot split, sitting last on a crowded page, may drag a blank page. */
function unsplittableLast(dataFile, ctx) {
  if (!ctx.strict) return [];
  const out = [];
  pagesOf(dataFile).forEach((page, i) => {
    if (flowsFreely(ctx, page)) return;
    const blocks = blocksOf(page);
    if (blocks.length < CROWDED_PAGE) return;
    const last = blocks.at(-1);
    if (!isObject(last) || typeof last.type !== "string") return;
    const schema = blockSchemaOf(ctx, last.type);
    if (schema?.vx?.wrap !== false) return;
    out.push(
      diag("LM-W001", {
        path: `/pages/${i}/blocks/${blocks.length - 1}`,
        message: `${pageSubject(page, i)} carries ${plural(blocks.length, "block")} and ends with a ${quote(last.type)}, which cannot split — a blank-page risk, not a measurement`,
        hint: `Run \`vx lm build\`: it measures the page and decides this for real. Only if the build reports a spill or a blank page, move the ${last.type} block above the one before it or cut copy from this page.`,
        meta: { type: last.type, blocks: blocks.length, measured: false },
      }),
    );
  });
  return out;
}

// A page whose argument is already carried by structure — a comparison, a checklist, an ordered
// procedure, a reference block, a calendar, a plan — does not need to be nudged towards a figure.
const STRUCTURED = new Set(["table", "check", "steps", "fields", "timeline", "gantt"]);

/** LM-W002. Prose-only body pages, where a figure would actually add something. */
function bodyWithoutFigure(dataFile, ctx) {
  const out = [];
  pagesOf(dataFile).forEach((page, i) => {
    if (roleOf(ctx, page) !== "body") return;
    const blocks = blocksOf(page);
    if (blocks.length === 0) return;
    const types = blocks.filter(isObject).map((b) => b.type).filter((t) => typeof t === "string");
    if (types.some((t) => STRUCTURED.has(t))) return;
    const hasFigure = types.some((t) => blockSchemaOf(ctx, t)?.vx?.figure === true);
    if (hasFigure) return;
    const figures = Object.entries(ctx.contentSchema?.$defs?.blocks ?? {})
      .filter(([, s]) => s?.vx?.figure === true)
      .map(([name]) => name);
    out.push(
      diag("LM-W002", {
        path: `/pages/${i}`,
        message: `${pageSubject(page, i)} carries no figure block`,
        hint: figures.length > 0
          ? `Consider whether one argument on this page would land harder as a ${figures.join(" or ")} block; prose that lists magnitudes usually would.`
          : `Consider whether one argument on this page would land harder as a figure.`,
        meta: { figures },
      }),
    );
  });
  return out;
}

// A figure worth sourcing is a claim, not a number: it carries a unit the reader can weigh, or a
// magnitude big enough to be a finding. Step indices, clause numbers, years and dates are none of
// those, and a rule that cries wolf on them gets turned off.
const UNIT = String.raw`%|‰|€|\$|£|EUR|CHF|controls?|points?|articles?|entit(?:y|ies)|providers?|hours?|hrs?|minutes?|mins?|weeks?|months?|days?|h|min|×|x`;
const NUMBER = new RegExp(String.raw`(?<![\w.,:§#/-])(\d[\d.,]*)\s*(${UNIT})?(?![\w])`, "gi");
const REFERENCE = /(?:article|art\.?|artikel|§|section|abschnitt|paragraph|para\.?|absatz|abs\.?|annex|anhang|appendix|chapter|kapitel|clause|iso|iec|din|nis|nis2|dora|gdpr|dsgvo|figure|fig\.?|page|seite|step|schritt|phase|part|teil|level|stufe|tier|version|rev\.?|no\.?|nr\.?|rfc|wp|bgbl|recommendation|regulation|richtlinie|verordnung|directive|decision|case|erwgr?\.?|v)\s*$/i;
const DATE = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\.\s?\d{1,2}\.\s?\d{2,4}\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/;
const MONTH = /(january|february|march|april|may|june|july|august|september|october|november|december|januar|februar|märz|mai|juni|juli|oktober|dezember)/i;
// "21(2)(d)", "35(3)" — a number that opens a subdivision is a clause, whatever its size.
const SUBDIVISION = /^\s*\(\s*[\da-z]{1,4}\s*\)/i;
const YEAR = /^(?:19|20)\d{2}$/;

/** Digits only, so "10.000.000" and "10,000,000" both weigh eight. */
const magnitude = (bare) => bare.replace(/\D/g, "").length;

function figuresIn(text) {
  const out = [];
  const clean = normalise(text);
  if (clean === "") return out;
  const dates = [...clean.matchAll(new RegExp(DATE, "g"))].map((m) => [m.index, m.index + m[0].length]);
  for (const match of clean.matchAll(NUMBER)) {
    const [whole, digits, unit] = match;
    const at = match.index;
    if (dates.some(([from, to]) => at >= from && at < to)) continue;
    const before = clean.slice(Math.max(0, at - 24), at);
    if (REFERENCE.test(before)) continue;
    const after = clean.slice(at + whole.length, at + whole.length + 12);
    if (MONTH.test(before.slice(-12)) || MONTH.test(after)) continue;
    if (SUBDIVISION.test(after)) continue;
    const bare = digits.replace(/[.,]+$/, "");
    if (YEAR.test(bare) && !unit) continue;
    // A leading zero is numbering: "01", "09 Entity". Never a magnitude.
    if (/^0\d/.test(bare)) continue;
    // Either a unit, or a magnitude a reader would want a source for. A bare integer under a
    // thousand is an index, a count of steps, a clause — never a claim on its own.
    if (!unit && magnitude(bare) < 4) continue;
    out.push(normalise(unit ? whole : bare));
  }
  return [...new Set(out)];
}

// The product's own drawn record. Its numbers are read out of the application and the template's
// editorial rule already governs them, so they are not the author's claims to source.
const OWN_RECORD = new Set(["ledger", "scorecard"]);
// Ordinals, indices and calendar labels: numbering, not measurement. A timeline node's `date`
// labels the clock; the claim it makes, if any, is in that node's note, which is still read.
const LABEL_FIELDS = new Set(["kicker", "id", "date"]);

/** Where a collected string sits: which block holds it, and under which property. */
function figureSite(page, pointer, pageIndex) {
  const rest = pointer.split("/").slice(1).map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (rest[0] !== "pages" || Number(rest[1]) !== pageIndex) return null;
  let tail = rest.slice(2);
  let block = null;
  if (tail[0] === "blocks") {
    block = blocksOf(page)[Number(tail[1])];
    tail = tail.slice(2);
  }
  const key = [...tail].reverse().find((s) => !/^\d+$/.test(s)) ?? null;
  return { container: tail[0] ?? null, type: isObject(block) ? block.type : null, key };
}

function sourceable(site) {
  if (site === null) return false;
  if (site.container === "toc") return false;
  if (typeof site.type === "string" && OWN_RECORD.has(site.type)) return false;
  if (site.key !== null && LABEL_FIELDS.has(site.key)) return false;
  return !(site.key === "n" && site.type === "steps");
}

// One unsourced number is one editorial fact, however often the document prints it. "24 h",
// "24h" and "24 hours" are the same figure; reporting each occurrence is how a rule gets muted.
const UNIT_CLASS = new Map([
  ["h", "h"], ["hr", "h"], ["hrs", "h"], ["hour", "h"], ["hours", "h"],
  ["min", "min"], ["mins", "min"], ["minute", "min"], ["minutes", "min"],
  ["day", "d"], ["days", "d"], ["week", "wk"], ["weeks", "wk"], ["month", "mo"], ["months", "mo"],
  ["eur", "\u20ac"], ["control", "controls"], ["point", "points"], ["article", "articles"],
  ["entity", "entities"], ["provider", "providers"], ["\u00d7", "x"],
]);

function figureKey(printed) {
  const match = /^([\d.,]+)\s*(.*)$/.exec(printed) ?? [null, printed, ""];
  const unit = String(match[2]).toLowerCase();
  return `${String(match[1]).replace(/\D/g, "")}|${UNIT_CLASS.get(unit) ?? unit}`;
}

/** LM-W003 (error under --strict). */
function unsourcedFigure(dataFile, ctx) {
  const sources = Array.isArray(dataFile?.sources) ? dataFile.sources : [];
  const covered = new Set();
  const claims = [];
  for (const entry of sources) {
    for (const id of Array.isArray(entry?.pages) ? entry.pages : []) covered.add(String(id));
    if (typeof entry?.claim === "string") claims.push(normalise(entry.claim));
  }

  const byPage = new Map();
  for (const found of collectText(dataFile, ctx.contentSchema)) {
    if (found.derived) continue;
    const match = /^\/pages\/(\d+)(?:\/|$)/.exec(found.pointer);
    if (!match) continue;
    const bucket = byPage.get(Number(match[1])) ?? [];
    bucket.push(found);
    byPage.set(Number(match[1]), bucket);
  }

  /** Every figure this document prints, and the pages that print it. */
  const printedOn = new Map();
  const figuresOf = (page, i) => {
    const out = [];
    for (const { value, pointer } of byPage.get(i) ?? []) {
      if (!sourceable(figureSite(page, pointer, i))) continue;
      for (const figure of figuresIn(value)) {
        if (claims.some((claim) => claim.includes(figure))) continue;
        out.push({ figure, pointer, key: figureKey(figure) });
      }
    }
    return out;
  };

  const candidates = pagesOf(dataFile).map((page, i) => {
    const role = roleOf(ctx, page);
    if (role === "cover" || role === "closing") return [];
    const found = figuresOf(page, i);
    const id = typeof page?.id === "string" ? page.id : null;
    for (const { key } of found) {
      const seen = printedOn.get(key) ?? [];
      if (id !== null && !seen.includes(id)) seen.push(id);
      printedOn.set(key, seen);
    }
    return found;
  });

  const reaches = (key, id) => {
    const pages = printedOn.get(key) ?? [];
    return pages.length > 0 ? pages : [id ?? ""];
  };

  const out = [];
  const said = new Set();
  pagesOf(dataFile).forEach((page, i) => {
    const id = typeof page?.id === "string" ? page.id : null;
    if (id && covered.has(id)) return;
    // Repeating one unsourced number six times is how a rule gets muted: say it once, on the
    // page that prints it first, and name every page it reaches in the hint.
    const found = candidates[i].filter(({ key }) => {
      if (said.has(key)) return false;
      said.add(key);
      return true;
    });
    if (found.length === 0) return;
    const figures = [...new Set(found.map((f) => f.figure))];
    out.push(
      diag("LM-W003", {
        path: `/pages/${i}`,
        message: `${pageSubject(page, i)} prints ${few(figures.map((f) => quote(f)))} with nothing in ${quote("sources")} covering it`,
        hint: `Add to \`sources\`: { "claim": ${JSON.stringify(figures[0])}, "source": "<who published it>", "checked": "<YYYY-MM-DD>", "kind": "statutory|product|market", "pages": ${JSON.stringify(reaches(found[0].key, id))} } — or cut the figure.`,
        meta: { figures, pointers: found.map((f) => f.pointer), pages: reaches(found[0].key, id) },
      }),
    );
  });
  return out;
}

/**
 * The rule table. Order is the order of contract 6.5 — envelope, page, block — then the
 * rules that need the whole file, then the editorial warnings.
 * @type {Array<{ id: string, codes: string[], summary: string,
 *                run: (dataFile: object, ctx: CheckContext) => import("../core/diagnostics.mjs").Diagnostic[] }>}
 */
export const RULES = [
  { id: "unknown-layout", codes: ["LM-E012"], summary: "the page entry names a layout the template does not declare", run: unknownLayout },
  { id: "unknown-block", codes: ["LM-E001"], summary: "the block names a type the template does not declare", run: unknownBlock },
  { id: "schema", codes: ["LM-E002"], summary: "envelope, page entry and block against the template's content schema", run: schemaViolations },
  { id: "unsupported-locale", codes: ["LM-E202"], summary: "the locale has no label file in the package", run: unsupportedLocale },
  { id: "template-version", codes: ["LM-E009"], summary: "the resolved package does not satisfy the file's template range", run: templateMismatch },
  { id: "duplicate-slug", codes: ["LM-E008"], summary: "two data files in the workspace claim one slug", run: duplicateSlug },
  { id: "duplicate-page-id", codes: ["LM-E011"], summary: "two page entries share an id", run: duplicatePageId },
  { id: "contents-capacity", codes: ["LM-E010"], summary: "more entries carry toc than the contents layout can list", run: contentsCapacity },
  { id: "flow-forbidden", codes: ["LM-E013"], summary: "flow: true on a layout that renders one physical page", run: flowForbidden },
  { id: "missing-asset", codes: ["LM-E003"], summary: "an asset path is in neither the package nor the workspace", run: missingAsset },
  { id: "missing-label", codes: ["LM-E005"], summary: "a label the template needs is missing for this locale", run: missingLabels },
  { id: "placeholder", codes: ["LM-W005"], summary: "scaffold placeholder text is still in the file", run: placeholderText },
  { id: "unsplittable-last", codes: ["LM-W001"], summary: "a block that cannot split is the last on a fixed page", run: unsplittableLast },
  { id: "body-figure", codes: ["LM-W002"], summary: "a body page carries no figure block", run: bodyWithoutFigure },
  { id: "unsourced-figure", codes: ["LM-W003"], summary: "a printed number has no entry in sources", run: unsourcedFigure },
];

/** Every rule, in table order. Rules are independent: none reads another's output. */
export function runRules(dataFile, ctx) {
  const out = [];
  for (const rule of RULES) out.push(...rule.run(dataFile, ctx));
  return out;
}

export { figuresIn };
