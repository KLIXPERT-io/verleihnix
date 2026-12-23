// The small vx brand commands: install, list, inspect. Each opens a brand through one resolver
// (src/brand/resolve.mjs), so "acme@^1", a .brand file and a source directory work everywhere.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { UsageError } from "../core/errors.mjs";
import { BRAND_SOURCE, isFile } from "./model.mjs";
import { brandHome, installBrandFile, listBrands, openBrand } from "./resolve.mjs";

/**
 * The brand a command means when none is named: the workspace's (vx.config.json "brand"), else
 * the brand source directory the command runs in.
 * @returns {{ ref: string, base: string, extraDirs: string[] }}
 */
export function defaultBrandRef(cwd) {
  const workspace = workspaceConfig(cwd);
  if (workspace && typeof workspace.brand?.package === "string") {
    return { ref: workspace.brand.package, base: workspace.dir, extraDirs: workspace.extraDirs };
  }
  if (isFile(path.join(cwd, BRAND_SOURCE))) return { ref: ".", base: cwd, extraDirs: workspace?.extraDirs ?? [] };
  throw new UsageError("which brand? none was named, the workspace names none, and there is no brand.json here", {
    hint: "Pass one — vx brand inspect acme@^1, a .brand file or a brand directory — or set \"brand\": { \"package\": \"acme@^1\" } in vx.config.json.",
  });
}

/** The brand a command was given, or the default one. */
export function brandRefFrom(ctx) {
  const given = ctx.args.positionals[0];
  if (given) return { ref: given, base: ctx.cwd, extraDirs: workspaceDirs(ctx.cwd) };
  return defaultBrandRef(ctx.cwd);
}

/** The directories the nearest workspace adds to a search, or none. */
export function workspaceDirs(cwd) {
  return workspaceConfig(cwd)?.extraDirs ?? [];
}

/**
 * The nearest vx.config.json: its brand section, and the directories it adds to the search —
 * brand.packagesDir, then lm.packagesDir (a workspace often keeps both kinds in one dist/).
 */
function workspaceConfig(cwd) {
  let dir = path.resolve(cwd);
  for (let i = 0; i < 32; i += 1) {
    const config = path.join(dir, "vx.config.json");
    if (existsSync(config)) {
      let parsed = null;
      try {
        parsed = JSON.parse(readFileSync(config, "utf8"));
      } catch {
        return null;
      }
      const brand = parsed?.brand && typeof parsed.brand === "object" ? parsed.brand : null;
      const extraDirs = [brand?.packagesDir, parsed?.lm?.packagesDir].filter((d) => typeof d === "string").map((d) => path.resolve(dir, d));
      return { dir, brand, extraDirs };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdBrandInstall(ctx) {
  const { args, reporter, cwd, env } = ctx;
  const files = args.positionals;
  if (files.length === 0) {
    throw new UsageError("vx brand install needs a .brand file", {
      hint: "Run `vx store dist/acme-1.0.0.brand`, or pack and store in one go with `vx store brands/acme`.",
    });
  }
  const installed = [];
  for (const file of files) installed.push(await installBrandFile(path.resolve(cwd, file), { env }));
  if (!reporter.isJson) {
    for (const item of installed) reporter.info(`${item.status.padEnd(9)} ${item.name}@${item.version}  ${item.file}`);
    reporter.info("");
    reporter.info(`every template and workspace on this machine can now say "${installed[0].name}@^${installed[0].version.split(".")[0]}"`);
  }
  return { exitCode: 0, diagnostics: [], payload: { home: brandHome(env), installed } };
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdBrandList(ctx) {
  const { reporter, cwd, env } = ctx;
  const result = await listBrands({ base: cwd, extraDirs: workspaceDirs(cwd), env });
  if (!reporter.isJson) {
    reporter.info(`shared folder: ${result.home}`);
    if (result.brands.length === 0) {
      reporter.info("no brands found. Pack and store one with `vx store brands/<name>`.");
    } else {
      reporter.info("");
      reporter.table(result.brands.map((b) => ({
        brand: `${b.name}@${b.version}`,
        name: b.displayName ?? "",
        customer: b.customer ?? "",
        locales: b.locales.join(","),
        where: b.origin,
        file: reporter.path(b.file),
      })), ["brand", "name", "customer", "locales", "where", "file"]);
    }
  }
  return { exitCode: 0, diagnostics: [], payload: result };
}

/** A dot path into the compiled brand: "voice.en.messaging.taglines", "tokens.color.ink". */
export function getPath(value, dotted) {
  let cur = value;
  for (const key of String(dotted).split(".").filter(Boolean)) {
    if (cur === null || cur === undefined) return undefined;
    cur = Array.isArray(cur) && /^\d+$/.test(key) ? cur[Number(key)] : Object.hasOwn(Object(cur), key) ? cur[key] : undefined;
  }
  return cur;
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdBrandInspect(ctx) {
  const { args, reporter, env } = ctx;
  const { ref, base, extraDirs } = brandRefFrom(ctx);
  const brand = await openBrand(ref, { base, extraDirs, env });
  try {
    const { files: _checksums, ...manifest } = brand.manifest;
    // From a file these say that a nearer brand was passed over; a source directory's are vx brand check's.
    const notes = brand.source === "file" ? brand.diagnostics : [];
    const getter = args.values.get;
    if (getter) {
      const value = getPath(manifest, getter);
      if (value === undefined) {
        throw new UsageError(`${manifest.name}@${manifest.version} has nothing at "${getter}"`, {
          hint: "Top-level keys: identity, tokens, fonts, logos, assets, locales, voice, docs. Example: --get voice.en.messaging.taglines",
        });
      }
      if (!reporter.isJson) (ctx.stdout ?? process.stdout).write(typeof value === "string" ? `${value}\n` : `${JSON.stringify(value, null, 2)}\n`);
      return { exitCode: 0, diagnostics: notes, payload: { name: manifest.name, version: manifest.version, path: getter, value, humanSummary: "" } };
    }
    if (!reporter.isJson) printBrand(reporter, manifest, brand);
    return {
      exitCode: 0,
      diagnostics: notes,
      payload: { file: brand.file, root: brand.source === "dir" ? brand.root : null, origin: brand.origin, brand: manifest },
    };
  } finally {
    brand.dispose();
  }
}

function printBrand(reporter, m, brand) {
  const { colour } = reporter;
  const t = m.tokens ?? {};
  reporter.info(`${colour.bold(m.displayName)}  ${m.name}@${m.version}  (${brand.file ? reporter.path(brand.file) : `source ${reporter.path(brand.root)}`})`);
  if (m.identity?.line) reporter.info(`  ${m.identity.line}`);
  if (m.description && m.description !== m.identity?.line) reporter.info(`  ${m.description}`);
  if (m.purpose) reporter.info(`  ${m.purpose}`);
  reporter.info("");
  reporter.info(colour.dim("identity"));
  for (const key of ["name", "legalName", "domain"]) if (m.identity?.[key]) reporter.info(`  ${key.padEnd(10)} ${m.identity[key]}`);
  for (const [k, v] of Object.entries(m.identity?.contact ?? {})) reporter.info(`  ${k.padEnd(10)} ${v}`);
  reporter.info("");
  reporter.info(colour.dim("colour"));
  for (const [name, c] of Object.entries(t.color ?? {})) reporter.info(`  ${name.padEnd(14)} ${c.value.padEnd(9)} ${c.group ?? ""}${c.use ? ` · ${c.use}` : ""}`);
  for (const [kind, roles] of Object.entries(t.theme ?? {})) {
    if (kind === "default") continue;
    reporter.info(`  theme ${kind}${t.theme.default === kind ? " (default)" : ""}: ${Object.entries(roles).map(([r, v]) => `${r} ${v}`).join(", ")}`);
  }
  const failing = (t.contrast ?? []).filter((p) => !p.pass);
  reporter.info(`  contrast: ${(t.contrast ?? []).length - failing.length}/${(t.contrast ?? []).length} pairs pass`);
  reporter.info("");
  reporter.info(colour.dim("type"));
  for (const [role, family] of Object.entries(t.font ?? {})) {
    const faces = (m.fonts ?? []).filter((f) => f.family === family).map((f) => `${f.weight}${f.style === "italic" ? "i" : ""}`);
    reporter.info(`  ${role.padEnd(10)} ${family}${faces.length ? ` (${faces.join(", ")})` : " (built-in)"}`);
  }
  for (const [name, s] of Object.entries(t.type ?? {})) reporter.info(`  ${name.padEnd(10)} ${s.family ?? s.font} ${s.weight} · ${s.size}${s.line ? `/${s.line}` : ""}${s.track ? ` · ${s.track}em` : ""}${s.case && s.case !== "none" ? ` · ${s.case}` : ""}`);
  reporter.info("");
  reporter.info(colour.dim("logos"));
  for (const l of m.logos ?? []) reporter.info(`  ${l.id.padEnd(18)} ${(l.kind ?? "").padEnd(10)} on ${(l.ground ?? "").padEnd(8)} ${l.file}`);
  if ((m.assets ?? []).length) {
    reporter.info("");
    reporter.info(colour.dim("assets"));
    for (const a of m.assets) reporter.info(`  ${a.id.padEnd(18)} ${(a.kind ?? "").padEnd(10)} ${a.file}`);
  }
  for (const locale of m.locales ?? []) {
    const v = m.voice?.[locale.code] ?? {};
    reporter.info("");
    reporter.info(colour.dim(`voice and messaging · ${locale.code}${locale.default ? " (default)" : ""}`));
    if (v.voice?.summary) reporter.info(`  voice      ${v.voice.summary}`);
    if (v.messaging?.positioning) reporter.info(`  position   ${v.messaging.positioning}`);
    for (const tl of v.messaging?.taglines ?? []) reporter.info(`  tagline    ${tl.text}${tl.role ? colour.dim(`  (${tl.role})`) : ""}`);
    for (const c of v.messaging?.claims ?? []) reporter.info(`  claim      ${c.claim}`);
    for (const p of v.messaging?.proofPoints ?? []) reporter.info(`  proof      ${p.claim}  ${colour.dim(`[${p.status}]`)}`);
    for (const cta of v.messaging?.ctas ?? []) reporter.info(`  cta        ${cta}`);
  }
  reporter.info("");
  reporter.info(colour.dim("one value: vx brand inspect <brand> --get voice.<locale>.messaging.taglines   all of it: --json"));
}
