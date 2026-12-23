import { existsSync } from "node:fs";
import path from "node:path";
import { UsageError } from "../core/errors.mjs";
import { describeManifest } from "../store/store.mjs";
import { readPackageEntries } from "./load.mjs";
import { diffPackages, packageView, readPackageView } from "./diff.mjs";

const PAGE_SIZES = { A4: { w: 595.28, h: 841.89 }, Letter: { w: 612, h: 792 } };
const WIDTH = 100;
const decode = (bytes) => new TextDecoder().decode(bytes);

export async function cmdInspect(ctx) {
  const { args, cwd } = ctx;
  const fileArg = args.positionals?.[0];
  if (!fileArg) {
    throw new UsageError("vx lm inspect needs a package", {
      hint: "Run `vx lm inspect <file.lm|name@range>`; add `--changes <old.lm>` to compare it with a previous version.",
    });
  }
  const values = args.values ?? {};
  const target = await locate(fileArg, ctx);
  const changes = values.changes ? (await locate(values.changes, ctx)).file : null;
  const payload = await inspectPackage(target.file, { changes });

  return {
    exitCode: 0,
    payload: { ...payload, humanSummary: (out) => out.info(formatInspect(payload)) },
    diagnostics: target.diagnostics,
  };
}

/** A path to a .lm, or a name resolved the way a workspace here would resolve it. */
async function locate(arg, { cwd, env = process.env }) {
  const file = path.resolve(cwd, arg);
  if (arg.toLowerCase().endsWith(".lm") || existsSync(file)) return { file, diagnostics: [] };
  const { findWorkspace, resolveTemplate, shadowDiagnostics } = await import("../workspace/resolve.mjs");
  let workspace = null;
  try {
    workspace = findWorkspace(cwd);
  } catch {
    // no workspace: the shared folder and ./dist are the whole search
  }
  const resolved = await resolveTemplate(workspace?.config ?? null, { cwd, root: workspace?.root ?? cwd, override: arg, env });
  return { file: resolved.file, diagnostics: shadowDiagnostics(resolved) };
}

/** FR-006: everything is read out of the archive in memory; nothing is extracted to disk. */
export async function inspectPackage(file, { changes = null } = {}) {
  const { manifest, entries, bytes, file: abs } = await readPackageEntries(file);
  const schema = readJson(entries, manifest.schema);
  const page = resolvePage(manifest.page);
  const meta = describeManifest("template", manifest);

  const payload = {
    file: abs,
    name: manifest.name ?? null,
    version: manifest.version ?? null,
    displayName: manifest.displayName ?? null,
    description: manifest.description ?? null,
    customer: meta.customer,
    purpose: meta.purpose,
    lm: manifest.lm ?? null,
    engine: manifest.engine ?? null,
    renderer: manifest.renderer ?? null,
    entry: manifest.entry ?? null,
    schema: manifest.schema ?? null,
    guide: manifest.guide ?? null,
    assetsRoot: manifest.assetsRoot ?? null,
    // The brand vx lm pack embedded: { ref, name, version, digest, root }, or null.
    brand: manifest.brand && typeof manifest.brand === "object" ? manifest.brand : null,
    page,
    layouts: layoutsOf(manifest, schema, page),
    blocks: blocksOf(schema),
    locales: localesOf(manifest, entries),
    presets: presetsOf(manifest, entries),
    editorial: manifest.editorial ?? [],
    fonts: (manifest.fonts ?? []).map((f) => ({
      family: f.family ?? null,
      weight: f.weight ?? null,
      style: f.style ?? null,
      file: f.file ?? null,
      bytes: entries.get(f.file)?.byteLength ?? null,
    })),
    entries: entries.size,
    bytes,
  };

  if (changes) {
    const before = await readPackageView(changes);
    const after = packageView({
      manifest,
      schema,
      labels: labelsOf(manifest, entries),
      file: abs,
      bytes,
    });
    payload.changes = {
      against: { file: before.file, version: before.manifest?.version ?? null },
      ...diffPackages(before, after),
    };
  }

  return payload;
}

export function formatInspect(payload, { width = WIDTH } = {}) {
  const out = [];
  const title = `${payload.name ?? "?"}  ${payload.version ?? "?"}`;
  out.push(title);
  if (payload.displayName) out.push(payload.displayName);
  if (payload.customer) out.push(`  for ${payload.customer}`);
  if (payload.purpose) out.push(...wrap(payload.purpose, width - 2, "  "));
  if (payload.description) out.push(...wrap(payload.description, width - 2, "  "));
  out.push("");

  const facts = [
    ["package", `${path.basename(payload.file)} · ${formatBytes(payload.bytes)} · ${payload.entries} entries`],
    [
      "engine",
      `${payload.engine ?? "-"} · ${payload.renderer?.name ?? "-"} ${payload.renderer?.major ?? ""}`.trim() +
        ` · lm ${payload.lm ?? "-"}`,
    ],
    ["page", pageLine(payload.page)],
    ["entry", payload.entry ?? "-"],
    ["schema", payload.schema ?? "-"],
    ["guide", payload.guide ?? "-"],
  ];
  if (payload.assetsRoot) facts.push(["assets", payload.assetsRoot]);
  if (payload.brand) facts.push(["brand", `${payload.brand.name}@${payload.brand.version} (from "${payload.brand.ref}", embedded under ${payload.brand.root}/)`]);
  for (const [key, value] of facts) out.push(`  ${pad(key, 9)}${value}`);

  out.push("", heading("layouts", payload.layouts.length));
  out.push(
    ...table(
      payload.layouts.map((l) => ({
        id: l.id,
        role: l.role ?? "-",
        flow: l.flow ? "yes" : "no",
        budget: l.bodyBudget === null ? "-" : String(l.bodyBudget),
        props: propList(l.props),
      })),
      [
        { key: "id", header: "id" },
        { key: "role", header: "role" },
        { key: "flow", header: "flow" },
        { key: "budget", header: "budget", align: "right" },
        { key: "props", header: "props", flex: true },
      ],
      width,
    ),
  );
  for (const layout of payload.layouts) {
    if (layout.useWhen) out.push(...wrap(`${layout.id}: ${layout.useWhen}`, width - 4, "    "));
  }

  out.push("", heading("blocks", payload.blocks.length));
  out.push(
    ...table(
      payload.blocks.map((b) => ({
        type: b.type,
        props: propList(b.props),
        wrap: b.wrap === false ? "no" : "yes",
        fig: b.figure ? "yes" : "-",
        dense: b.dense ? "yes" : "-",
        useWhen: b.useWhen ?? "",
      })),
      [
        { key: "type", header: "type" },
        { key: "props", header: "props", flex: true, weight: 2 },
        { key: "wrap", header: "wrap" },
        { key: "fig", header: "fig" },
        { key: "dense", header: "dense" },
        { key: "useWhen", header: "use when", flex: true, weight: 3 },
      ],
      width,
    ),
  );
  for (const block of payload.blocks) {
    if (block.constraints) out.push(...wrap(`${block.type}: ${block.constraints}`, width - 4, "    "));
  }

  out.push("", heading("locales", payload.locales.length));
  for (const locale of payload.locales) {
    const marks = [locale.default ? "default" : null, `${locale.keys} key${locale.keys === 1 ? "" : "s"}`]
      .filter(Boolean)
      .join(", ");
    out.push(`  ${pad(locale.code, 9)}${marks} · ${locale.labels ?? "-"}`);
  }

  out.push("", heading("presets", payload.presets.length));
  for (const preset of payload.presets) {
    const pages = preset.pages === null ? "" : ` · ${preset.pages} pages`;
    out.push(`  ${pad(preset.id, 22)}${preset.displayName ?? ""}${pages}`);
    if (preset.description) out.push(...wrap(preset.description, width - 6, "      "));
  }

  if (payload.editorial.length) {
    out.push("", heading("editorial", payload.editorial.length));
    for (const rule of payload.editorial) {
      const scope = (rule.appliesTo ?? []).join(", ");
      out.push(`  ${pad(rule.id, 18)}${pad(rule.type ?? "boolean", 9)}${rule.rule ?? ""}`);
      if (rule.question) out.push(...wrap(rule.question, width - 29, " ".repeat(29)));
      const extra = [
        rule.criteria ? rule.criteria.join(" | ") : null,
        rule.threshold !== undefined ? `threshold ${rule.threshold}` : null,
        scope ? `applies to ${scope}` : null,
      ].filter(Boolean);
      if (extra.length) out.push(`${" ".repeat(29)}${extra.join(" · ")}`);
    }
  }

  if (payload.changes) {
    const against = payload.changes.against ?? {};
    out.push("", `changes vs ${against.version ?? path.basename(against.file ?? "?")} — ${payload.changes.kind}`);
    out.push(
      ...table(
        payload.changes.changes.map((c) => ({
          kind: c.kind,
          what: c.what,
          id: String(c.id ?? ""),
          detail: c.detail ?? "",
        })),
        [
          { key: "kind", header: "kind" },
          { key: "what", header: "what" },
          { key: "id", header: "id", flex: true, weight: 2 },
          { key: "detail", header: "detail", flex: true, weight: 2 },
        ],
        width,
      ),
    );
  }

  return out.join("\n");
}

function layoutsOf(manifest, schema, page) {
  return (manifest.layouts ?? []).map((layout) => {
    const def = schema?.$defs?.layouts?.[layout.id] ?? null;
    return {
      id: layout.id,
      role: layout.role ?? null,
      flow: Boolean(layout.flow),
      displayName: layout.displayName ?? null,
      description: layout.description ?? null,
      useWhen: layout.useWhen ?? null,
      toc: Boolean(layout.toc),
      blocks: Boolean(layout.blocks),
      capabilities: layout.capabilities ?? null,
      body: bodyBox(layout, manifest.page),
      bodyBudget: budgetOf(layout, manifest.page, page),
      props: propsOf(def),
    };
  });
}

function blocksOf(schema) {
  const defs = schema?.$defs?.blocks;
  if (!defs || typeof defs !== "object") return [];
  return Object.keys(defs)
    .sort()
    .map((type) => {
      const def = defs[type];
      const vx = def?.vx ?? {};
      return {
        type,
        props: propsOf(def).filter((p) => p.name !== "type"),
        useWhen: vx.useWhen ?? null,
        constraints: vx.constraints ?? null,
        wrap: vx.wrap === undefined ? true : Boolean(vx.wrap),
        figure: Boolean(vx.figure),
        dense: Boolean(vx.dense),
      };
    });
}

function localesOf(manifest, entries) {
  return (manifest.locales ?? []).map((locale) => ({
    code: locale.code ?? null,
    default: Boolean(locale.default),
    labels: locale.labels ?? null,
    keys: countKeys(readJson(entries, locale.labels)),
  }));
}

function presetsOf(manifest, entries) {
  return (manifest.presets ?? []).map((preset) => {
    const spec = readJson(entries, preset.file);
    return {
      id: preset.id ?? null,
      displayName: preset.displayName ?? null,
      description: preset.description ?? null,
      file: preset.file ?? null,
      locale: spec?.locale ?? null,
      pages: Array.isArray(spec?.pages) ? spec.pages.length : null,
    };
  });
}

function labelsOf(manifest, entries) {
  const out = {};
  for (const locale of manifest.locales ?? []) {
    if (!locale?.code) continue;
    out[locale.code] = readJson(entries, locale.labels) ?? {};
  }
  return out;
}

function propsOf(def) {
  if (!def || typeof def !== "object") return [];
  const required = new Set(def.required ?? []);
  return Object.entries(def.properties ?? {}).map(([name, prop]) => ({
    name,
    type: typeName(prop),
    required: required.has(name),
    range: rangeOf(prop),
    describe: prop?.description ?? prop?.vx?.describe ?? null,
    derived: prop?.vx?.derived === true,
    text: prop?.vx?.text === true,
  }));
}

function typeName(prop) {
  if (!prop || typeof prop !== "object") return "any";
  if (prop.const !== undefined) return JSON.stringify(prop.const);
  if (Array.isArray(prop.enum)) return prop.enum.map((v) => String(v)).join("|");
  if (prop.$ref) return refName(prop.$ref);
  if (prop.type === "array") {
    const items = prop.items ?? {};
    if (items.$ref) return `${refName(items.$ref)}[]`;
    if (Array.isArray(items.enum)) return `(${items.enum.join("|")})[]`;
    return `${items.type ?? "any"}[]`;
  }
  if (Array.isArray(prop.type)) return prop.type.join("|");
  return prop.type ?? (prop.properties ? "object" : "any");
}

const refName = (ref) => String(ref).split("/").pop();

function rangeOf(prop) {
  if (!prop || typeof prop !== "object") return null;
  const parts = [];
  const span = (min, max, unit) => {
    if (min === undefined && max === undefined) return;
    if (min !== undefined && max !== undefined) parts.push(`${min}-${max} ${unit}`);
    else if (min !== undefined) parts.push(`min ${min} ${unit}`);
    else parts.push(`max ${max} ${unit}`);
  };
  span(prop.minLength, prop.maxLength, "chars");
  span(prop.minItems, prop.maxItems, "items");
  span(prop.minimum, prop.maximum, "");
  if (prop.pattern) parts.push(`/${prop.pattern}/`);
  return parts.length ? parts.join(", ").replace(/\s+/g, " ").trim() : null;
}

function resolvePage(page) {
  const size = page?.size ?? "A4";
  const dims =
    typeof size === "string"
      ? (PAGE_SIZES[size] ?? PAGE_SIZES.A4)
      : { w: Number(size?.w ?? 0), h: Number(size?.h ?? 0) };
  return {
    size: typeof size === "string" ? size : "custom",
    w: round(dims.w),
    h: round(dims.h),
    margin: page?.margin ?? null,
    bodyTop: page?.bodyTop ?? null,
    bodyBottom: page?.bodyBottom ?? null,
    bodyBudget: round(dims.h - num(page?.bodyTop, page?.margin) - num(page?.bodyBottom, page?.margin)),
  };
}

function bodyBox(layout, page) {
  return {
    top: num(layout?.body?.top, page?.bodyTop, page?.margin),
    bottom: num(layout?.body?.bottom, page?.bodyBottom, page?.margin),
  };
}

function budgetOf(layout, page, resolved) {
  const box = bodyBox(layout, page);
  const budget = resolved.h - box.top - box.bottom;
  return Number.isFinite(budget) ? round(budget) : null;
}

function num(...candidates) {
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return 0;
}

const round = (n) => Math.round(n * 100) / 100;

function readJson(entries, relPath) {
  if (!relPath) return null;
  const data = entries.get(relPath);
  if (!data) return null;
  try {
    return JSON.parse(decode(data));
  } catch {
    return null;
  }
}

function countKeys(labels, seen = { n: 0 }) {
  if (!labels || typeof labels !== "object") return seen.n;
  for (const value of Object.values(labels)) {
    if (value && typeof value === "object" && !Array.isArray(value)) countKeys(value, seen);
    else seen.n += 1;
  }
  return seen.n;
}

function pageLine(page) {
  const box =
    page.bodyTop === null && page.bodyBottom === null ? "" : ` · body ${page.bodyTop ?? "-"}/${page.bodyBottom ?? "-"}`;
  const margin = page.margin === null ? "" : ` · margin ${page.margin}`;
  return `${page.size} ${page.w} x ${page.h} pt${margin}${box} · budget ${page.bodyBudget} pt`;
}

function propList(props) {
  return (props ?? []).map((p) => `${p.name}${p.required ? "*" : ""}`).join(" ");
}

const heading = (label, count) => `${label.toUpperCase()} (${count})`;

function pad(value, n) {
  const s = String(value ?? "");
  return s.length >= n ? `${s} ` : s + " ".repeat(n - s.length);
}

function truncate(value, n) {
  const s = String(value ?? "");
  if (n <= 1) return s.slice(0, n);
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}

function wrap(text, width, indent = "") {
  const words = String(text ?? "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    if (!line.length) line = word;
    else if (line.length + 1 + word.length <= width) line += ` ${word}`;
    else {
      lines.push(indent + line);
      line = word;
    }
  }
  if (line.length) lines.push(indent + line);
  return lines;
}

/** Fixed columns keep their natural width; flexible ones share what is left, by weight. */
function table(rows, columns, width) {
  if (!rows.length) return ["  (none)"];
  const gap = 2;
  const indent = 2;
  const natural = columns.map((col) =>
    Math.max(col.header.length, ...rows.map((row) => String(row[col.key] ?? "").length)),
  );

  const fixed = columns.reduce((sum, col, i) => sum + (col.flex ? 0 : natural[i]), 0);
  const gaps = gap * (columns.length - 1) + indent;
  let spare = width - fixed - gaps;
  const flexIndexes = columns.map((col, i) => (col.flex ? i : -1)).filter((i) => i >= 0);
  const widths = natural.slice();

  let remaining = flexIndexes.reduce((sum, i) => sum + (columns[i].weight ?? 1), 0);
  for (const i of flexIndexes) {
    const weight = columns[i].weight ?? 1;
    widths[i] = Math.min(natural[i], Math.max(8, Math.floor((spare * weight) / remaining)));
    spare -= widths[i];
    remaining -= weight;
  }

  const line = (cells) =>
    cells
      .map((cell, i) => (columns[i].align === "right" ? String(cell).padStart(widths[i]) : truncate(cell, widths[i]).padEnd(widths[i])))
      .join(" ".repeat(gap))
      .trimEnd();

  const out = [`  ${line(columns.map((col) => col.header))}`];
  for (const row of rows) out.push(`  ${line(columns.map((col) => row[col.key] ?? ""))}`);
  return out;
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return "-";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${n} B`;
}
