import fs from "node:fs";
import path from "node:path";
import semver from "semver";
import { UsageError } from "../core/errors.mjs";
import { diag } from "../core/diagnostics.mjs";
import { readManifest } from "../pkg/load.mjs";
import { KINDS, pickStoreFirst, scanFiles, shadowFields, storeDir } from "../store/store.mjs";
import { CONFIG_FILENAME, configPathOf, lmSection, readConfig, resolveDirs } from "./config.mjs";

/** @returns {{ kind: "path"|"name", ref: string, file: string|null, name: string|null, range: string|null }} */
export function parseTemplateRef(ref) {
  if (typeof ref !== "string" || ref.trim() === "") {
    throw new UsageError("no template reference given", {
      hint: "Set `lm.template` in vx.config.json, or pass --template <file.lm|name@range>.",
    });
  }
  const value = ref.trim();
  if (value.toLowerCase().endsWith(".lm")) {
    return { kind: "path", ref: value, file: value, name: null, range: null };
  }
  const at = value.lastIndexOf("@");
  const name = at > 0 ? value.slice(0, at) : value;
  const range = at > 0 ? value.slice(at + 1) : "*";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new UsageError(`template reference "${value}" is not "<customer>/<template>@<range>" or a path to a .lm`, {
      hint: 'Write it as "acme/guide@^1.0", or point at the packed file: "../dist/acme-guide-1.0.0.lm".',
    });
  }
  if (range !== "*" && semver.validRange(range) === null) {
    throw new UsageError(`"${range}" is not a semver range (in "${value}")`, {
      hint: "Use a range npm would take: ^1.0, ~1.2.0, >=1 <2, or an exact version.",
    });
  }
  return { kind: "name", ref: value, file: null, name, range };
}

/** Walks up for vx.config.json. Throws with the init hint when there is none. */
export function findWorkspace(cwd = process.cwd()) {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(configPathOf(dir))) {
      const config = readConfig(dir);
      return { root: dir, config, configPath: configPathOf(dir), dirs: resolveDirs(dir, config), lm: lmSection(config) };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new UsageError(`no ${CONFIG_FILENAME} in ${path.resolve(cwd)} or any parent directory`, {
    path: path.resolve(cwd),
    hint: "Run `vx lm init --template <name@range|file.lm>` here, or `vx lm new <slug> --template <name@range>` to do both at once (`vx list` shows the templates). Or pass --cwd <workspace-dir>.",
  });
}

async function describe(entry) {
  try {
    const manifest = await readManifest(entry.file);
    return { ...entry, manifest, name: manifest.name, version: manifest.version, error: null };
  } catch (error) {
    return { ...entry, manifest: null, name: null, error };
  }
}

/**
 * Every package in the given directories, read; one that cannot be read carries its `error`.
 * @param {{ dir: string, origin: string }[]} dirs
 */
export async function scanPackages(dirs) {
  return Promise.all(scanFiles("template", dirs).map(describe));
}

/** The shared folder, then the workspace's own directories. */
function searchDirs(root, config, env) {
  const { packagesDir } = resolveDirs(root, config);
  const own = [...new Set([packagesDir, path.resolve(root, "dist")])];
  return [{ dir: storeDir("template", env), origin: "store" }, ...own.map((dir) => ({ dir, origin: "workspace" }))];
}

/** LM-W020 when the shared folder won over a nearby package that is newer or differs, else nothing. */
export function shadowDiagnostics(resolved) {
  return resolved?.shadowed ? [diag(KINDS.template.shadowCode, shadowFields("template", resolved))] : [];
}

/**
 * FR-033. An explicit path wins; otherwise the shared folder's highest version inside the range,
 * and only when it has none the highest in packagesDir and <root>/dist.
 *
 * @returns {Promise<{ file: string, manifest: object, name: string, version: string,
 *                     satisfied: string|null, ref: string, from: "path"|"range",
 *                     origin: "path"|"store"|"workspace", shadowed: object|null }>}
 */
export async function resolveTemplate(config, { cwd = process.cwd(), root = cwd, override = null, env = process.env } = {}) {
  const lm = lmSection(config);
  const parsed = parseTemplateRef(override ?? lm.template);

  if (parsed.kind === "path") {
    const file = path.resolve(override ? cwd : root, parsed.file);
    if (!fs.existsSync(file)) {
      throw new UsageError(`template package not found: ${file}`, {
        path: file,
        hint: "Pack it first (`vx lm pack templates/<customer>/<template>`) or fix `lm.template` in vx.config.json.",
      });
    }
    const manifest = await readManifest(file);
    return {
      file,
      manifest,
      name: manifest.name,
      version: manifest.version,
      satisfied: null,
      ref: parsed.ref,
      from: "path",
      origin: "path",
      shadowed: null,
    };
  }

  const dirs = searchDirs(root, config, env);
  const all = scanFiles("template", dirs);
  const prefix = parsed.name.replace(/\//g, "-");
  const likely = await Promise.all(all.filter((f) => f.prefix === prefix).map(describe));
  const matches = likely.filter(
    (c) => c.manifest && c.name === parsed.name && semver.valid(c.version) && semver.satisfies(c.version, parsed.range, { includePrerelease: true }),
  );

  const { best, shadowed } = pickStoreFirst(matches);
  if (best) {
    return {
      file: best.file,
      manifest: best.manifest,
      name: best.name,
      version: best.version,
      satisfied: parsed.range,
      ref: parsed.ref,
      from: "range",
      origin: best.origin,
      shadowed,
    };
  }

  // A range that matches nothing is only cheap to fix when the message says what is on disk.
  raise(parsed, dirs, await Promise.all(all.map(describe)));
}

function raise(parsed, dirs, found) {
  const lines = [`no template package matches ${parsed.name}@${parsed.range}`, "searched:"];
  for (const { dir, origin } of dirs) {
    const notes = [origin === "store" ? "shared folder" : null, fs.existsSync(dir) ? null : "does not exist"].filter(Boolean);
    lines.push(`  ${dir}${notes.length ? `  (${notes.join(", ")})` : ""}`);
  }
  if (found.length === 0) {
    lines.push("found: no .lm packages at all");
  } else {
    lines.push("found:");
    for (const c of found) {
      const label = c.manifest ? `${c.name}@${c.version}` : `unreadable (${c.error?.code ?? c.error?.message ?? "error"})`;
      lines.push(`  ${label}  ${c.file}`);
    }
  }
  throw new UsageError(lines.join("\n"), {
    path: dirs[0].dir,
    hint: `Store the version you need (\`vx store templates/${parsed.name}\`, or \`vx store <file.lm>\`), widen the range in ${CONFIG_FILENAME}, or point \`lm.packagesDir\` at the directory holding the .lm files. \`vx list\` shows what is there.`,
  });
}

export function localesOf(manifest) {
  return Array.isArray(manifest?.locales) ? manifest.locales : [];
}

export function defaultLocale(manifest) {
  const locales = localesOf(manifest);
  return (locales.find((l) => l.default) ?? locales[0])?.code ?? "en";
}

/**
 * FR-012, LM-E202. Returns the locale entry plus the diagnostics of asking for one the template
 * does not carry.
 */
export function resolveLocale(manifest, locale, { path: pointer = "/locale" } = {}) {
  const locales = localesOf(manifest);
  const code = locale ?? defaultLocale(manifest);
  const entry = locales.find((l) => l.code === code) ?? null;
  if (entry || locales.length === 0) return { code, entry, diagnostics: [] };
  const available = locales.map((l) => l.code).join(", ");
  return {
    code,
    entry: null,
    diagnostics: [
      diag("LM-E202", {
        path: pointer,
        message: `locale "${code}" not supported by template (${available})`,
        hint: `Set "locale" to one of ${available}, or ask the template coder for a ${code} label file.`,
      }),
    ],
  };
}

/**
 * FR-012, LM-E009. Compares a data file's template reference with the package that was resolved.
 */
export function checkTemplateRef(ref, manifest, { path: pointer = "/template" } = {}) {
  let parsed;
  try {
    parsed = parseTemplateRef(ref);
  } catch (error) {
    return [
      diag("LM-E009", {
        path: pointer,
        message: error.message,
        hint: 'Write the reference as "<customer>/<template>@<range>", for example "acme/guide@^1.0".',
      }),
    ];
  }
  if (parsed.kind === "path") return [];
  if (parsed.name !== manifest.name) {
    return [
      diag("LM-E009", {
        path: pointer,
        message: `file asks for template "${parsed.name}", the workspace resolves "${manifest.name}"`,
        hint: `Set "template" to "${manifest.name}@^${semver.major(manifest.version)}", or move the file to a workspace built on ${parsed.name}.`,
      }),
    ];
  }
  if (!semver.satisfies(manifest.version, parsed.range, { includePrerelease: true })) {
    return [
      diag("LM-E009", {
        path: pointer,
        message: `template ${manifest.name}@${manifest.version} does not satisfy "${parsed.range}"`,
        hint: `Run \`vx lm inspect --changes\` to see what moved, then either set "template" to "${manifest.name}@^${semver.major(manifest.version)}" or pin the older package in vx.config.json.`,
        meta: { resolved: manifest.version, range: parsed.range },
      }),
    ];
  }
  return [];
}
