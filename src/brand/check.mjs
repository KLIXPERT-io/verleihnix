// vx brand check: everything that can be known about a brand source directory before it is
// packed — the JSON against its schema, every file it names, every colour reference and contrast
// pair, every font file as the renderer will read it, every logo as the renderer will draw it,
// and the voice files for placeholders, parity and unsourced proof. The compiled brand comes out
// of the same pass, so what check passes is exactly what pack writes.
import { readFileSync } from "node:fs";
import path from "node:path";
import { BRAND_STRICT_PROMOTES, diag, exitCodeFor, sortDiagnostics } from "../core/diagnostics.mjs";
import { UsageError } from "../core/errors.mjs";
import { parseColor, toHex } from "./color.mjs";
import { glyphsFor, inspectFont, isBuiltinFace } from "./fonts.mjs";
import {
  BRAND_FORMAT,
  BRAND_SOURCE,
  compileTokens,
  inside,
  isFile,
  isPlaceholder,
  readBrandSource,
  strings,
  voiceShape,
} from "./model.mjs";
import { readSvg } from "./svg.mjs";

/**
 * @returns {Promise<{ diagnostics: object[], summary: object, manifest: object|null,
 *   files: string[], logos: Map<string, object> }>} the compiled brand (no checksums yet), the
 *   relative paths pack puts in the archive, and the parsed SVGs by logo id.
 */
export async function checkBrand(dir, { strict = false } = {}) {
  const source = readBrandSource(dir);
  const { root, brand } = source;
  const out = [];
  const add = (code, fields) => out.push(diag(code, fields));
  const checks = [];
  const summary = {
    dir: root,
    name: brand?.name ?? null,
    version: brand?.version ?? null,
    displayName: brand?.displayName ?? null,
    colors: 0,
    themes: [],
    fonts: [],
    logos: 0,
    assets: 0,
    locales: [],
    docs: 0,
    contrast: { pairs: 0, failing: 0 },
    checks,
    errors: 0,
    warnings: 0,
  };
  const logos = new Map();
  const files = new Set();

  const step = async (id, title, fn) => {
    const at = out.length;
    await fn();
    const produced = out.slice(at);
    checks.push({
      id,
      title,
      ok: !produced.some((d) => d.severity === "error"),
      errors: produced.filter((d) => d.severity === "error").length,
      warnings: produced.filter((d) => d.severity === "warning").length,
    });
  };

  await step("source", "brand.json, tokens.json and the voice files validate", async () => {
    out.push(...source.diagnostics);
  });
  if (!brand) return finish(out, summary, strict, { manifest: null, files: [], logos });

  // Each named file, once: missing is BR-E002, outside the directory BR-E001.
  const need = (rel, pointer, what) => {
    if (typeof rel !== "string" || rel === "") return null;
    const abs = inside(root, rel);
    if (!abs) {
      add("BR-E001", { path: `${BRAND_SOURCE}#${pointer}`, message: `${what} "${rel}" points outside the brand directory`, hint: "Paths in brand.json are relative to the brand directory and never use .. or a leading /." });
      return null;
    }
    if (!isFile(abs)) {
      add("BR-E002", { path: `${BRAND_SOURCE}#${pointer}`, message: `${what} "${rel}" does not exist` });
      return null;
    }
    files.add(rel.split(path.sep).join("/"));
    return abs;
  };

  await step("files", "every file brand.json names exists", async () => {
    files.add(BRAND_SOURCE);
    need(typeof brand.tokens === "string" ? brand.tokens : "tokens.json", "/tokens", "tokens file");
    (brand.fonts ?? []).forEach((f, i) => {
      need(f?.file, `/fonts/${i}/file`, `font file for ${f?.family} ${f?.weight}`);
      if (f?.license) need(f.license, `/fonts/${i}/license`, `licence of ${f?.family}`);
    });
    (brand.logos ?? []).forEach((l, i) => need(l?.file, `/logos/${i}/file`, `logo "${l?.id}"`));
    (brand.assets ?? []).forEach((a, i) => need(a?.file, `/assets/${i}/file`, `asset "${a?.id}"`));
    (brand.locales ?? []).forEach((l, i) => need(l?.voice, `/locales/${i}/voice`, `voice file for "${l?.code}"`));
    (brand.docs ?? []).forEach((d, i) => need(d?.file, `/docs/${i}/file`, `doc "${d?.id}"`));
    if (isFile(path.join(root, "README.md"))) files.add("README.md");
  });

  await step("ids", "ids, codes and faces are unique; one default locale", async () => {
    const dupes = (list, key, what, pointer) => {
      const seen = new Map();
      (list ?? []).forEach((item, i) => {
        const k = typeof key === "function" ? key(item) : item?.[key];
        if (k === undefined || k === null) return;
        if (seen.has(k)) {
          add("BR-E008", { path: `${BRAND_SOURCE}#/${pointer}/${i}`, message: `${what} ${JSON.stringify(k)} appears twice (${pointer}/${seen.get(k)} and ${pointer}/${i})` });
        } else seen.set(k, i);
      });
    };
    dupes(brand.logos, "id", "logo id", "logos");
    dupes(brand.assets, "id", "asset id", "assets");
    dupes(brand.docs, "id", "doc id", "docs");
    dupes(brand.locales, "code", "locale", "locales");
    dupes(brand.fonts, (f) => `${f?.family} ${f?.weight} ${f?.style ?? "normal"}`, "face", "fonts");
    const defaults = (brand.locales ?? []).filter((l) => l?.default === true);
    if ((brand.locales ?? []).length > 1 && defaults.length !== 1) {
      add("BR-E008", {
        path: `${BRAND_SOURCE}#/locales`,
        message: defaults.length === 0 ? "several locales and none is marked default: true" : `${defaults.length} locales are marked default: true`,
      });
    }
  });

  let tokens = null;
  await step("tokens", "colours resolve, every contrast pair passes", async () => {
    if (!source.tokens) return;
    const compiled = compileTokens(source.tokens, { file: typeof brand.tokens === "string" ? brand.tokens : "tokens.json" });
    out.push(...compiled.diagnostics);
    tokens = compiled.tokens;
    summary.colors = Object.keys(tokens.color).length;
    summary.themes = Object.keys(tokens.theme).filter((k) => k !== "default");
    summary.contrast = { pairs: tokens.contrast.length, failing: tokens.contrast.filter((p) => !p.pass).length };
  });

  const faces = [];
  await step("fonts", "every face opens; every type role has one", async () => {
    for (const [i, entry] of (brand.fonts ?? []).entries()) {
      const abs = entry?.file ? inside(root, entry.file) : null;
      if (!abs || !isFile(abs)) continue;
      const info = await inspectFont(abs);
      if (!info.ok) {
        add("BR-E005", { path: `${BRAND_SOURCE}#/fonts/${i}/file`, message: `${entry.file} is not a font the renderer can read: ${info.error}` });
        continue;
      }
      if (info.variable.length > 0) {
        add("BR-W002", {
          path: `${BRAND_SOURCE}#/fonts/${i}/file`,
          message: `${entry.file} is a variable font (${info.variable.join(", ")}); PDFs get its default instance only, whatever weight is asked for`,
        });
      }
      if (!entry.license) {
        add("BR-W004", { path: `${BRAND_SOURCE}#/fonts/${i}`, message: `${entry.family} ${entry.weight} (${entry.file}) names no licence file` });
      }
      faces.push({ ...entry, style: entry.style ?? "normal", info, index: i });
    }
    const families = new Set(faces.map((f) => f.family));
    for (const [role, family] of Object.entries(source.tokens?.font ?? {})) {
      if (families.has(family)) continue;
      if (isBuiltinFace(family)) {
        add("BR-W005", { path: `tokens.json#/font/${role}`, message: `font role "${role}" uses the built-in PDF face ${family}, not a face of the brand's own` });
        continue;
      }
      add("BR-E006", {
        path: `tokens.json#/font/${role}`,
        message: `font role "${role}" names "${family}", but brand.json's fonts carry ${families.size ? [...families].map((f) => `"${f}"`).join(", ") : "no family"}`,
      });
    }
    // Glyph coverage per type role and locale, reported once per family and locale.
    const locales = (brand.locales ?? []).map((l) => l?.code).filter(Boolean);
    const usedFamilies = new Set(Object.values(source.tokens?.font ?? {}));
    for (const family of usedFamilies) {
      const own = faces.filter((f) => f.family === family);
      if (own.length === 0) continue;
      for (const code of locales.length ? locales : ["en"]) {
        const missing = new Set();
        for (const face of own) for (const ch of face.info.missing(glyphsFor(code))) missing.add(ch);
        if (missing.size > 0) {
          add("BR-W003", {
            path: `${BRAND_SOURCE}#/fonts`,
            message: `${family} lacks characters ${code} text needs: ${[...missing].join(" ")}`,
            meta: { family, locale: code, missing: [...missing] },
          });
        }
      }
    }
    summary.fonts = [...new Set(faces.map((f) => f.family))].map((family) => ({
      family,
      faces: faces.filter((f) => f.family === family).map((f) => `${f.weight}${f.style === "italic" ? "i" : ""}`),
    }));
  });

  await step("logos", "every logo is drawable vector art", async () => {
    for (const [i, logo] of (brand.logos ?? []).entries()) {
      const abs = logo?.file ? inside(root, logo.file) : null;
      if (!abs || !isFile(abs)) continue;
      const read = readSvg(readFileSync(abs, "utf8"));
      logos.set(logo.id, read);
      if (logo.background !== undefined && resolveColour(logo.background, source.tokens) === null) {
        add("BR-E003", { path: `${BRAND_SOURCE}#/logos/${i}/background`, message: `logo "${logo.id}" sits on "${logo.background}", which is neither a colour of tokens.json nor a colour value` });
      }
      if (!read.ok) {
        add("BR-E007", { path: `${BRAND_SOURCE}#/logos/${i}/file`, message: `logo "${logo.id}" (${logo.file}) has ${read.problems.join("; ")}` });
      }
    }
    summary.logos = (brand.logos ?? []).length;
    const grounds = new Set((brand.logos ?? []).map((l) => l?.ground ?? "light"));
    const themes = Object.keys(source.tokens?.theme ?? {}).filter((k) => k !== "default");
    if ((brand.logos ?? []).length === 0) {
      add("BR-W008", { path: `${BRAND_SOURCE}#/logos`, message: "the brand has no logo at all", hint: "Add the lockup and the mark as SVG files under logo/ and list them in brand.json's logos." });
    } else if (!grounds.has("current")) {
      for (const kind of themes) {
        if (grounds.has(kind)) continue;
        add("BR-W008", { path: `${BRAND_SOURCE}#/logos`, message: `no logo is drawn for the "${kind}" theme's ground` });
      }
    }
  });

  await step("voice", "no placeholders; locales say the same things; proof has a source", async () => {
    // One warning per file, not per field: a fresh scaffold has dozens, and a list of sixty
    // identical lines hides the one warning that is not a placeholder.
    const scan = (value, file, base = "") => {
      const found = strings(value, base).filter(({ value: text }) => isPlaceholder(text));
      if (found.length === 0) return;
      const quote = (text) => JSON.stringify(text.length > 60 ? `${text.slice(0, 57)}…` : text);
      const shown = found.slice(0, 4).map((f) => f.pointer).join(", ");
      add("BR-W001", {
        path: `${file}#${found[0].pointer}`,
        message: found.length === 1
          ? `placeholder at ${found[0].pointer}: ${quote(found[0].value)}`
          : `${found.length} placeholders: ${shown}${found.length > 4 ? ` and ${found.length - 4} more` : ""}`,
        meta: { pointers: found.map((f) => f.pointer) },
      });
    };
    scan({ displayName: brand.displayName, description: brand.description, purpose: brand.purpose, identity: brand.identity }, BRAND_SOURCE);
    // The brand's own words against its own faces: a letter the text uses and the face lacks
    // prints as nothing (or a box) in every document that quotes it.
    const families = [...new Set(Object.values(source.tokens?.font ?? {}))];
    const textGlyphs = (value, file) => {
      const used = new Map();
      for (const { pointer, value: text } of strings(value)) {
        for (const ch of text) if (/[\p{L}\p{N}\p{Sc}]/u.test(ch) && !used.has(ch)) used.set(ch, pointer);
      }
      for (const family of families) {
        const own = faces.filter((f) => f.family === family && f.style === "normal");
        if (own.length === 0) continue;
        const regular = own.reduce((a, f) => (Math.abs(f.weight - 400) < Math.abs(a.weight - 400) ? f : a));
        const missing = regular.info.missing([...used.keys()].join(""));
        if (missing.length === 0) continue;
        add("BR-W003", {
          path: `${file}#${used.get(missing[0])}`,
          message: `${family} has no glyph for ${missing.join(" ")}, which ${file} uses (first at ${used.get(missing[0])})`,
          meta: { family, file, missing },
        });
      }
    };
    textGlyphs({ displayName: brand.displayName, description: brand.description, purpose: brand.purpose, identity: brand.identity }, BRAND_SOURCE);
    const shapes = {};
    for (const [code, voice] of Object.entries(source.voices)) {
      const rel = (brand.locales ?? []).find((l) => l?.code === code)?.voice ?? `voice/${code}.json`;
      scan(voice, rel);
      textGlyphs(voice, rel);
      shapes[code] = voiceShape(voice);
      for (const [i, p] of (voice?.messaging?.proofPoints ?? []).entries()) {
        if (p?.status === "confirmed" && !(typeof p.source === "string" && p.source.trim())) {
          add("BR-W007", { path: `${rel}#/messaging/proofPoints/${i}`, message: `proof point "${String(p.claim).slice(0, 60)}" is confirmed but names no source` });
        }
      }
    }
    const codes = Object.keys(shapes);
    if (codes.length > 1) {
      const keys = new Set(codes.flatMap((c) => Object.keys(shapes[c])));
      for (const key of [...keys].sort()) {
        const seen = codes.map((c) => shapes[c][key] ?? "—");
        if (new Set(seen).size > 1) {
          add("BR-W006", {
            path: `voice#/${key.replaceAll(".", "/")}`,
            message: `${key}: ${codes.map((c, i) => `${c} ${seen[i] === "text" ? "has it" : seen[i] === "—" ? "lacks it" : seen[i]}`).join(", ")}`,
          });
        }
      }
    }
    summary.locales = codes;
  });

  summary.assets = (brand.assets ?? []).length;
  summary.docs = (brand.docs ?? []).length;

  const manifest = tokens ? compileManifest(brand, tokens, source.voices, faces, logos) : null;
  return finish(out, summary, strict, { manifest, files: [...files].sort(), logos });
}

/** A colour name of tokens.json or a literal colour, as upper-case hex; null when it is neither. */
function resolveColour(value, tokens) {
  const named = tokens?.color?.[value];
  const raw = typeof named === "string" ? named : named?.value ?? value;
  const parsed = parseColor(raw);
  return parsed ? toHex(parsed) : null;
}

function compileManifest(brand, tokens, voices, faces, logos) {
  const stripSchema = (v) => {
    if (!v || typeof v !== "object") return v;
    const { $schema: _ignored, ...rest } = v;
    return rest;
  };
  const locales = (brand.locales ?? []).map((l) => ({ code: l.code, displayName: l.displayName ?? l.code, default: l.default === true || (brand.locales.length === 1) }));
  if (locales.length > 0 && !locales.some((l) => l.default)) locales[0].default = true;
  const voice = {};
  for (const l of locales) voice[l.code] = stripSchema(voices[l.code] ?? {});
  return {
    brand: BRAND_FORMAT,
    name: brand.name,
    version: brand.version,
    displayName: brand.displayName,
    description: brand.description ?? "",
    ...(brand.customer ? { customer: brand.customer } : {}),
    ...(brand.purpose ? { purpose: brand.purpose } : {}),
    engine: brand.engine ?? ">=0.1.0",
    identity: brand.identity ?? { name: brand.displayName },
    tokens,
    // Only faces the check could open: a renderer given an unreadable file fails the whole document.
    fonts: (brand.fonts ?? []).flatMap((f) => {
      const face = faces.find((x) => x.file === f.file && x.family === f.family && x.weight === f.weight);
      if (!face) return [];
      return [{
        family: f.family,
        weight: f.weight,
        style: f.style ?? "normal",
        file: f.file,
        license: f.license ?? null,
        variable: face.info.variable,
      }];
    }),
    logos: (brand.logos ?? []).map((l) => {
      const read = logos.get(l.id);
      return {
        id: l.id,
        kind: l.kind ?? l.id.replace(/-(light|dark|white|black|current)$/, ""),
        ground: l.ground ?? "light",
        file: l.file,
        description: l.description ?? null,
        minWidth: l.minWidth ?? null,
        background: l.background !== undefined ? resolveColour(l.background, { color: Object.fromEntries(Object.entries(tokens.color).map(([n, c]) => [n, c.value])) }) : null,
        viewBox: read?.viewBox ?? null,
        width: read?.width ?? null,
        height: read?.height ?? null,
        colors: read?.colors ?? [],
      };
    }),
    assets: (brand.assets ?? []).map((a) => ({ id: a.id, kind: a.kind ?? null, file: a.file, description: a.description ?? null, credit: a.credit ?? null })),
    locales,
    voice,
    docs: (brand.docs ?? []).map((d) => ({ id: d.id, title: d.title ?? d.id, file: d.file })),
  };
}

function finish(diagnostics, summary, strict, extra) {
  const seen = new Set();
  let list = diagnostics.filter((d) => {
    const key = JSON.stringify([d.code, d.path ?? null, d.message]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (strict) list = list.map((d) => (d.severity === "warning" && BRAND_STRICT_PROMOTES.has(d.code) ? { ...d, severity: "error" } : d));
  list = sortDiagnostics(list);
  summary.errors = list.filter((d) => d.severity === "error").length;
  summary.warnings = list.filter((d) => d.severity === "warning").length;
  return { diagnostics: list, summary, ...extra };
}

/** Human lines shared by check and pack. */
export function printCheckSummary(reporter, summary) {
  const label = summary.name ? `${summary.name}@${summary.version ?? "?"}` : path.basename(summary.dir);
  reporter.info("");
  reporter.info(`${label} — ${summary.errors} error${summary.errors === 1 ? "" : "s"}, ${summary.warnings} warning${summary.warnings === 1 ? "" : "s"}`);
  for (const check of summary.checks) reporter.info(`  ${check.ok ? (check.warnings ? "warn" : "ok  ") : "fail"}  ${check.id.padEnd(7)} ${check.title}`);
  const fonts = summary.fonts.map((f) => `${f.family} (${f.faces.join(", ")})`).join("; ");
  reporter.info(`  ${summary.colors} colours, ${summary.themes.length} theme${summary.themes.length === 1 ? "" : "s"} (${summary.themes.join(", ") || "none"}), contrast ${summary.contrast.pairs - summary.contrast.failing}/${summary.contrast.pairs} pass`);
  reporter.info(`  fonts: ${fonts || "none of its own"}`);
  reporter.info(`  ${summary.logos} logo${summary.logos === 1 ? "" : "s"}, ${summary.assets} asset${summary.assets === 1 ? "" : "s"}, ${summary.docs} doc${summary.docs === 1 ? "" : "s"}, locales ${summary.locales.join(", ") || "none"}`);
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdBrandCheck(ctx) {
  const { args, reporter, cwd } = ctx;
  const dir = path.resolve(cwd ?? process.cwd(), args.positionals[0] ?? ".");
  const strict = Boolean(args.values.strict);
  const result = await checkBrand(dir, { strict });
  const exitCode = exitCodeFor(result.diagnostics);
  if (!reporter.isJson) {
    printCheckSummary(reporter, result.summary);
    reporter.info("");
    const shown = path.relative(cwd ?? process.cwd(), dir) || ".";
    reporter.info(exitCode === 0
      ? `clean. next: vx brand preview ${shown}   then   vx brand pack ${shown}`
      : "fix the errors above, then run `vx brand check` again.");
  }
  return {
    exitCode,
    diagnostics: result.diagnostics,
    payload: { ...result.summary, ok: exitCode === 0 },
  };
}

export function assertBrandDir(dir) {
  if (!isFile(path.join(dir, BRAND_SOURCE))) {
    throw new UsageError(`no brand.json in ${dir}`, {
      path: dir,
      hint: "Pass the brand source directory, or create one with `vx brand new <name>`.",
    });
  }
}
