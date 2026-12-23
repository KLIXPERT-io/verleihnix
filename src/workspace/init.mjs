import fs from "node:fs";
import path from "node:path";
import semver from "semver";
import { CheckError, UsageError } from "../core/errors.mjs";
import { loadPackage, readManifest } from "../pkg/load.mjs";
import { generateSkill } from "../skill/generate.mjs";
import { installSkill } from "../skill/install.mjs";
import { describeManifest, pickStoreFirst, refOf, sameContents, storeDir } from "../store/store.mjs";
import { CONFIG_FILENAME, LM_DEFAULTS, configPathOf, defaultConfig, resolveDirs, writeConfig } from "./config.mjs";
import { resolveLocale, resolveTemplate, scanPackages, shadowDiagnostics } from "./resolve.mjs";

const NOOP = { step() {}, info() {}, warn() {} };

function rel(root, target) {
  const r = path.relative(root, target);
  return r === "" ? "." : r.split(path.sep).join("/");
}

function isInside(root, target) {
  const r = path.relative(root, target);
  return r !== "" && !r.startsWith("..") && !path.isAbsolute(r);
}

function packageSlug(name) {
  return name.replace(/\//g, "-");
}

function presetIdOf(manifest) {
  const presets = Array.isArray(manifest.presets) ? manifest.presets : [];
  return (presets.find((p) => p.default) ?? presets[0])?.id ?? null;
}

/** Where init looks for a template after the shared folder; resolveTemplate always looks there first. */
function candidateDirs(root) {
  return [path.resolve(root, "dist"), path.resolve(root, "..", "dist"), path.resolve(root, "packages")];
}

/** A stored package needs no packagesDir: every workspace looks in the shared folder. */
const packagesDirFor = (root, { file, origin }) => (origin === "store" ? undefined : rel(root, path.dirname(file)));

async function fromPath(root, cwd, ref, env) {
  const file = path.resolve(cwd, ref);
  if (!fs.existsSync(file)) {
    throw new UsageError(`template package not found: ${file}`, {
      path: file,
      hint: "Pack it first: `vx lm pack templates/<customer>/<template>`.",
    });
  }
  const manifest = await readManifest(file);
  if (isInside(root, file)) {
    return { file, manifest, ref: rel(root, file), packagesDir: rel(root, path.dirname(file)) };
  }
  const range = `${manifest.name}@^${semver.major(manifest.version)}`;
  const packagesDir = rel(root, path.dirname(file));
  // The file that was named is the one to use. When the range would not find it — the shared folder
  // answers with another package, or the file goes by another name — the workspace pins the path.
  const won = await resolveTemplate({ version: 1, lm: { template: range, packagesDir } }, { cwd: root, root, env }).catch(() => null);
  const pinned = won === null || (won.origin === "store" && !sameContents(won.file, file));
  return { file, manifest, ref: pinned ? rel(root, file) : range, packagesDir };
}

async function fromRange(root, ref, env) {
  const tried = [];
  for (const dir of candidateDirs(root)) {
    const config = { version: 1, lm: { template: ref, packagesDir: rel(root, dir) } };
    try {
      const resolved = await resolveTemplate(config, { cwd: root, root, env });
      return { file: resolved.file, manifest: resolved.manifest, ref: ref.includes("@") ? ref : refOf(resolved), packagesDir: packagesDirFor(root, resolved), resolved };
    } catch (error) {
      tried.push(error);
    }
  }
  throw tried[0];
}

async function discover(root, env) {
  const store = storeDir("template", env);
  const nearby = candidateDirs(root);
  const found = (await scanPackages([{ dir: store, origin: "store" }, ...nearby.map((dir) => ({ dir, origin: "workspace" }))]))
    .filter((c) => c.manifest && semver.valid(c.version));
  if (found.length === 0) {
    throw new UsageError(`no template package found in the shared folder (${store}) or in ${nearby.map((d) => rel(root, d)).join(", ")}`, {
      path: root,
      hint: "Pass --template <file.lm|name@range>, or store a template first: `vx store templates/<customer>/<template>`.",
    });
  }
  const names = [...new Set(found.map((c) => c.name))];
  if (names.length > 1) {
    const lines = names.map((name) => {
      const { best } = pickStoreFirst(found.filter((c) => c.name === name));
      const { title, purpose } = describeManifest("template", best.manifest);
      return `  ${name}@${best.version}  ${title}${purpose ? ` — ${purpose}` : ""}`;
    });
    throw new UsageError(`several templates available:\n${lines.join("\n")}`, {
      hint: "Pass --template <name@range> or --template <file.lm> to say which one this workspace uses. `vx list` says more about each.",
    });
  }
  const { best, shadowed } = pickStoreFirst(found);
  return { file: best.file, manifest: best.manifest, ref: refOf(best), packagesDir: packagesDirFor(root, best), resolved: { ...best, shadowed } };
}

function ensureGitignore(root, outRel) {
  const file = path.join(root, ".gitignore");
  const entry = `${outRel.replace(/\/+$/, "")}/`;
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, ["# vx", entry, "node_modules/", ".DS_Store", ""].join("\n"), "utf8");
    return { file, created: true };
  }
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.trim());
  if (lines.includes(entry) || lines.includes(entry.slice(0, -1))) return { file, created: false };
  fs.appendFileSync(file, `\n# vx\n${entry}\n`, "utf8");
  return { file, created: false, appended: true };
}

/**
 * FR-010. Creates vx.config.json, content/, out/, assets/ and installs the authoring skill.
 * Refuses an initialised directory unless `force`.
 */
export async function initWorkspace(dir, { template = null, locale = null, force = false, cwd = dir, env = process.env, reporter = NOOP } = {}) {
  const root = path.resolve(dir);
  const configFile = configPathOf(root);
  if (fs.existsSync(configFile) && !force) {
    throw new CheckError(`already initialised: ${CONFIG_FILENAME} exists in ${root}`, {
      exitCode: 1,
      path: configFile,
      hint: "Edit it, or pass --force to overwrite this workspace's configuration.",
    });
  }

  reporter.step(`resolving template in ${root}`);
  const chosen = template
    ? template.toLowerCase().endsWith(".lm")
      ? await fromPath(root, cwd, template, env)
      : await fromRange(root, template, env)
    : await discover(root, env);

  const { manifest } = chosen;
  const loc = resolveLocale(manifest, locale);
  if (loc.diagnostics.length > 0) {
    const [d] = loc.diagnostics;
    throw new UsageError(d.message, { code: d.code, hint: d.hint });
  }

  const config = defaultConfig({
    template: chosen.ref,
    locale: loc.code,
    packagesDir: chosen.packagesDir,
  });
  fs.mkdirSync(root, { recursive: true });
  writeConfig(root, config);

  const dirs = resolveDirs(root, config);
  fs.mkdirSync(dirs.contentDir, { recursive: true });
  fs.mkdirSync(dirs.outDir, { recursive: true });
  fs.mkdirSync(dirs.assetsDir, { recursive: true });
  const gitignore = ensureGitignore(root, rel(root, dirs.outDir));

  reporter.step(`installing skill for ${manifest.name}@${manifest.version}`);
  const pkg = await loadPackage(chosen.file, { extract: true, verify: true });
  let skillFile;
  try {
    const markdown = await generateSkill(pkg, { format: "skill" });
    skillFile = await installSkill(markdown, { dir: dirs.skillDir, packageName: packageSlug(manifest.name) });
  } finally {
    pkg.dispose();
  }

  const presetId = presetIdOf(manifest);
  const next = [
    `vx lm new my-first-magnet${presetId ? ` --preset ${presetId}` : ""}`,
    "vx lm check --all",
    "vx lm build --all",
  ];

  reporter.info(`workspace ready in ${root}`);
  reporter.info(`  template  ${manifest.name}@${manifest.version}  (${chosen.ref})`);
  reporter.info(`  config    ${rel(root, configFile)}`);
  reporter.info(`  content   ${rel(root, dirs.contentDir)}/`);
  reporter.info(`  output    ${rel(root, dirs.outDir)}/  (git-ignored)`);
  reporter.info(`  assets    ${rel(root, dirs.assetsDir)}/  (the magnets' own imagery; the package carries the brand's)`);
  reporter.info(`  skill     ${rel(root, skillFile)}`);
  reporter.info("");
  reporter.info("next:");
  for (const line of next) reporter.info(`  ${line}`);

  return {
    root,
    config: configFile,
    template: { name: manifest.name, version: manifest.version, ref: chosen.ref, file: chosen.file },
    locale: loc.code,
    contentDir: dirs.contentDir,
    outDir: dirs.outDir,
    assetsDir: dirs.assetsDir,
    packagesDir: chosen.packagesDir ?? LM_DEFAULTS.packagesDir,
    skill: skillFile,
    gitignore: gitignore.file,
    next,
    diagnostics: shadowDiagnostics(chosen.resolved),
  };
}

/** @param {{ args: { values: object, positionals: string[] }, reporter: object, cwd: string }} ctx */
export async function cmdInit(ctx) {
  const { values, positionals } = ctx.args;
  const dir = path.resolve(ctx.cwd, positionals[0] ?? ".");
  const { diagnostics, ...payload } = await initWorkspace(dir, {
    template: values.template ?? null,
    locale: values.locale ?? null,
    force: Boolean(values.force),
    cwd: ctx.cwd,
    env: ctx.env ?? process.env,
    reporter: ctx.reporter ?? NOOP,
  });
  return { exitCode: 0, payload, diagnostics };
}
