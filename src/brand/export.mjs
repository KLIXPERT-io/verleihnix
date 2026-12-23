// vx brand export: the brand as plain files for everything that is not a vx template — a website,
// an app theme, a slide master, an agent's context. The compiled manifest is the one source, so a
// website and a PDF built from the same brand version cannot disagree on a colour or a claim.
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { UsageError } from "../core/errors.mjs";
import { brandRefFrom } from "./commands.mjs";
import { inside, isFile } from "./model.mjs";
import { openBrand } from "./resolve.mjs";

export const EXPORT_PARTS = Object.freeze(["css", "json", "md", "fonts", "logos", "assets", "docs"]);

const kebab = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/[^A-Za-z0-9-]+/g, "-").toLowerCase();

/** Custom properties: every colour, the default theme on :root, each theme under [data-theme]. */
export function brandCss(manifest) {
  const t = manifest.tokens ?? {};
  const p = t.prefix ? `--${kebab(t.prefix)}-` : "--";
  const lines = [`/* ${manifest.displayName} ${manifest.version} — written by vx brand export; edit the brand, not this file. */`, ":root {"];
  for (const [name, c] of Object.entries(t.color ?? {})) lines.push(`  ${p}color-${kebab(name)}: ${c.value};`);
  for (const [role, family] of Object.entries(t.font ?? {})) lines.push(`  ${p}font-${kebab(role)}: "${family}"${role === "mono" ? ", ui-monospace, monospace" : ", system-ui, sans-serif"};`);
  for (const [name, s] of Object.entries(t.type ?? {})) {
    // Sizes are points; at the browser's 16 px root, 1 rem = 12 pt.
    lines.push(`  ${p}type-${kebab(name)}-size: ${Math.round((s.size / 12) * 10000) / 10000}rem;`);
    if (s.line) lines.push(`  ${p}type-${kebab(name)}-line: ${Math.round((s.line / s.size) * 1000) / 1000};`);
    lines.push(`  ${p}type-${kebab(name)}-weight: ${s.weight ?? 400};`);
    if (s.track) lines.push(`  ${p}type-${kebab(name)}-track: ${s.track}em;`);
  }
  for (const group of ["radius", "space", "grid"]) {
    for (const [name, value] of Object.entries(t[group] ?? {})) {
      if (typeof value === "number") lines.push(`  ${p}${group}-${kebab(name)}: ${group === "grid" && name === "columns" ? value : `${value}px`};`);
    }
  }
  const themes = Object.entries(t.theme ?? {}).filter(([k]) => k !== "default");
  const def = t.theme?.default;
  const roles = (r) => Object.entries(r).map(([role, value]) => `  ${p}${kebab(role)}: ${value};`);
  const defRoles = themes.find(([k]) => k === def)?.[1];
  if (defRoles) lines.push(...roles(defRoles));
  lines.push("}");
  for (const [kind, r] of themes) {
    lines.push("", `[data-theme="${kind}"] {`, ...roles(r), "}");
  }
  const dark = themes.find(([k]) => k === "dark");
  if (dark && def !== "dark") {
    lines.push("", "@media (prefers-color-scheme: dark) {", '  :root:not([data-theme]) {', ...roles(dark[1]).map((l) => `  ${l}`), "  }", "}");
  }
  const faces = (manifest.fonts ?? []).map((f) => [
    "@font-face {",
    `  font-family: "${f.family}";`,
    `  src: url("./${f.file}");`,
    `  font-weight: ${f.variable?.includes("wght") ? "100 900" : f.weight};`,
    `  font-style: ${f.style};`,
    "  font-display: swap;",
    "}",
  ].join("\n"));
  return [...faces, faces.length ? "" : null, ...lines].filter((l) => l !== null).join("\n") + "\n";
}

/** Identity, voice and messaging as one Markdown file: the brand as an agent or a writer reads it. */
export function brandMarkdown(manifest) {
  const out = [];
  const id = manifest.identity ?? {};
  out.push(`# ${manifest.displayName}`, "");
  if (id.line) out.push(`> ${id.line}`, "");
  if (manifest.description) out.push(manifest.description, "");
  out.push(`Brand ${manifest.name}@${manifest.version}. Written by vx brand export from the compiled brand; edit the brand source, not this file.`, "");
  out.push("## Identity", "");
  for (const [k, v] of Object.entries({ name: id.name, "legal name": id.legalName, domain: id.domain, "logo owner": id.logoOwner })) if (v) out.push(`- **${k}:** ${v}`);
  if (id.wrongForms?.length) out.push(`- **never written as:** ${id.wrongForms.join(", ")}`);
  for (const [k, v] of Object.entries(id.contact ?? {})) out.push(`- **${k}:** ${v}`);
  out.push("");
  const t = manifest.tokens ?? {};
  out.push("## Colour", "", "| Name | Value | Group | Use |", "|---|---|---|---|");
  for (const [name, c] of Object.entries(t.color ?? {})) out.push(`| ${name} | ` + "`" + `${c.value}` + "`" + ` | ${c.group ?? ""} | ${c.use ?? ""} |`);
  out.push("", "## Type", "");
  for (const [role, family] of Object.entries(t.font ?? {})) out.push(`- **${role}:** ${family}`);
  out.push("");
  for (const locale of manifest.locales ?? []) {
    const v = manifest.voice?.[locale.code]?.voice ?? {};
    const m = manifest.voice?.[locale.code]?.messaging ?? {};
    out.push(`## Voice (${locale.code})`, "");
    if (v.summary) out.push(v.summary, "");
    if (v.model) out.push(`**Model:** ${v.model}`, "");
    if (v.reader) out.push(`**Reader:** ${v.reader}`, "");
    if (v.traits?.length) out.push(`**Traits:** ${v.traits.join(" · ")}`, "");
    if (v.rules?.length) {
      out.push("### Rules", "");
      for (const r of v.rules) out.push(`- **${r.rule}**${r.detail ? ` ${r.detail}` : ""}${r.do ? ` Do: "${r.do}".` : ""}${r.dont ? ` Not: "${r.dont}".` : ""}`);
      out.push("");
    }
    if (v.rewrites?.length) {
      out.push("### Rewrites", "", "| Moment | Not this | This |", "|---|---|---|");
      for (const r of v.rewrites) out.push(`| ${r.moment ?? ""} | ${r.not ?? ""} | ${r.this ?? ""} |`);
      out.push("");
    }
    if (v.say?.length) out.push(`**Say:** ${v.say.join(", ")}`, "");
    if (v.avoid?.length) out.push(`**Avoid:** ${v.avoid.join(", ")}`, "");
    if (Object.keys(v.mechanics ?? {}).length) {
      out.push("### Mechanics", "");
      for (const [k, text] of Object.entries(v.mechanics)) out.push(`- **${k}:** ${text}`);
      out.push("");
    }
    out.push(`## Messaging (${locale.code})`, "");
    if (m.positioning) out.push(`> ${m.positioning}`, "");
    if (m.reasonToBelieve) out.push(`**Reason to believe:** ${m.reasonToBelieve}`, "");
    if (m.enemy) out.push(`**The enemy:** ${m.enemy}`, "");
    if (m.taglines?.length) {
      out.push("### Taglines", "", "| Line | Role | Use |", "|---|---|---|");
      for (const tl of m.taglines) out.push(`| ${tl.text} | ${tl.role ?? ""} | ${tl.use ?? ""} |`);
      out.push("");
    }
    if (m.claims?.length) {
      out.push("### Core claims", "", "| # | The pain | The claim |", "|---|---|---|");
      m.claims.forEach((c, i) => out.push(`| ${i + 1} | ${c.pain ?? ""} | ${c.claim} |`));
      out.push("");
    }
    if (m.audiences?.length) {
      out.push("### Audiences", "");
      for (const a of m.audiences) out.push(`- **${a.name}**${a.line ? ` — ${a.line}` : ""}${a.detail ? ` ${a.detail}` : ""}`);
      out.push("");
    }
    if (m.proofPoints?.length) {
      out.push("### Proof points", "", "| Proof point | Status | Write until confirmed | Source |", "|---|---|---|---|");
      for (const pp of m.proofPoints) out.push(`| ${pp.claim} | ${pp.status ?? ""} | ${pp.wording ?? ""} | ${pp.source ?? ""} |`);
      out.push("");
    }
    if (m.ctas?.length) out.push(`**Calls to action:** ${m.ctas.join(" · ")}`, "");
    for (const k of ["short", "medium", "long"]) if (m.boilerplate?.[k]) out.push(`**Boilerplate (${k}):** ${m.boilerplate[k]}`, "");
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * @returns {{ dir: string, written: string[] }}
 */
export function exportBrand(manifest, root, { outDir, only = EXPORT_PARTS, force = false } = {}) {
  if (existsSync(outDir) && readdirSync(outDir).length > 0 && !force) {
    throw new UsageError(`${outDir} already has files`, {
      path: outDir,
      hint: "Pass --force to overwrite what the export writes, or pick another --out.",
    });
  }
  const parts = new Set(only);
  const written = [];
  const put = (rel, data) => {
    const abs = path.join(outDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, data);
    written.push(rel);
  };
  const copy = (rel) => {
    const src = inside(root, rel);
    if (!src || !isFile(src)) return;
    const abs = path.join(outDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    copyFileSync(src, abs);
    written.push(rel);
  };
  const { files: _checksums, ...compiled } = manifest;
  if (parts.has("css")) put("tokens.css", brandCss(manifest));
  if (parts.has("json")) {
    put("tokens.json", `${JSON.stringify(manifest.tokens, null, 2)}\n`);
    put("brand.json", `${JSON.stringify(compiled, null, 2)}\n`);
  }
  if (parts.has("md")) put("BRAND.md", brandMarkdown(manifest));
  if (parts.has("fonts")) for (const f of manifest.fonts ?? []) { copy(f.file); if (f.license) copy(f.license); }
  if (parts.has("logos")) for (const l of manifest.logos ?? []) copy(l.file);
  if (parts.has("assets")) for (const a of manifest.assets ?? []) copy(a.file);
  if (parts.has("docs")) for (const d of manifest.docs ?? []) copy(d.file);
  return { dir: outDir, written: [...new Set(written)].sort() };
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdBrandExport(ctx) {
  const { args, reporter, cwd, env } = ctx;
  const { ref, base, extraDirs } = brandRefFrom(ctx);
  const brand = await openBrand(ref, { base, extraDirs, env });
  try {
    const outDir = path.resolve(cwd, args.values.out ?? path.join("brand", brand.manifest.name));
    const result = exportBrand(brand.manifest, brand.root, { outDir, only: args.values.only?.length ? args.values.only : EXPORT_PARTS, force: Boolean(args.values.force) });
    return {
      exitCode: 0,
      diagnostics: brand.source === "file" ? brand.diagnostics : [],
      payload: {
        name: brand.manifest.name,
        version: brand.manifest.version,
        dir: result.dir,
        written: result.written,
        humanSummary: (out) => {
          out.info(`${brand.manifest.name}@${brand.manifest.version} — ${result.written.length} files in ${out.path(result.dir)}`);
          for (const f of result.written.filter((f) => !f.includes("/"))) out.info(`  ${f}`);
          const dirs = new Map();
          for (const f of result.written.filter((f) => f.includes("/"))) dirs.set(f.split("/")[0], (dirs.get(f.split("/")[0]) ?? 0) + 1);
          for (const [d, n] of dirs) out.info(`  ${d}/  (${n} file${n === 1 ? "" : "s"})`);
        },
      },
    };
  } finally {
    brand.dispose();
  }
}
