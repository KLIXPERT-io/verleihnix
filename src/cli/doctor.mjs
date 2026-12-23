// `vx doctor` answers one question: will a build work here, and if not, what do I type next.
// Everything it touches is optional, so every probe is wrapped: doctor must run inside a broken
// workspace, outside a workspace, and on a machine with no poppler.
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { createRequire } from "node:module";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { EXIT } from "../core/errors.mjs";
import { engineVersion } from "./help.mjs";

const run = promisify(execFile);
const require = createRequire(import.meta.url);

const NODE_FLOOR = 24;
const RENDERER_MAJOR = 4;

const STATUS_COLOUR = { ok: "green", warn: "yellow", fail: "red" };

function check(id, label, status, detail, hint = null) {
  return { id, label, status, detail, hint };
}

/** Version and location of an installed dependency, or null when it is not there. */
function packageInfo(name) {
  let entry;
  try {
    entry = require.resolve(name);
  } catch {
    try {
      entry = require.resolve(`${name}/package.json`);
    } catch {
      return null;
    }
  }
  let dir = path.dirname(entry);
  for (let depth = 0; depth < 16; depth += 1) {
    const file = path.join(dir, "package.json");
    if (fs.existsSync(file)) {
      try {
        const json = JSON.parse(fs.readFileSync(file, "utf8"));
        if (json.name === name) return { version: String(json.version ?? "0.0.0"), dir, file };
      } catch {
        // an unreadable package.json higher up is not this package's
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { version: "unknown", dir, file: null };
}

async function pdftoppmVersion() {
  try {
    const { stdout, stderr } = await run("pdftoppm", ["-v"], { timeout: 5000 });
    return firstLine(stderr || stdout);
  } catch (err) {
    const text = err?.stderr || err?.stdout;
    if (text) return firstLine(text);
    return null;
  }
}

function firstLine(text) {
  return String(text).split("\n")[0].trim();
}

/**
 * The asset toolchain the skills name: one tool per job, so a template built here is a template
 * that builds on the next machine. Missing tools never fail doctor — the engine itself touches no
 * image — but an authoring box that lacks them will improvise, which is the thing being prevented.
 */
const ASSET_TOOLS = [
  { id: "sharp", kind: "module", name: "sharp", job: "rasters: resize, crop, convert, composite, mask, metadata", install: "npm install sharp" },
  { id: "svgo", kind: "module-or-bin", name: "svgo", job: "SVG cleanup before reading path data", install: "npm install svgo" },
  { id: "pdfimages", kind: "bin", name: "pdfimages", job: "images out of a PDF", install: "apt install poppler-utils / brew install poppler" },
  { id: "pdfinfo", kind: "bin", name: "pdfinfo", job: "a PDF's page geometry", install: "apt install poppler-utils / brew install poppler" },
];

function onPath(name) {
  const dirs = String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? String(process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.join(dir, name + ext.toLowerCase());
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {
        // not here, or not executable by us
      }
    }
  }
  return null;
}

/** A module as the authoring directory would resolve it, then as the engine would. */
function moduleFrom(cwd, name) {
  try {
    const req = createRequire(path.join(path.resolve(cwd), "__vx_doctor__.mjs"));
    req.resolve(name);
    return true;
  } catch {
    return Boolean(packageInfo(name));
  }
}

function toolchainCheck(cwd) {
  const found = [];
  const missing = [];
  const lines = [];
  for (const tool of ASSET_TOOLS) {
    const present = tool.kind === "bin"
      ? Boolean(onPath(tool.name))
      : moduleFrom(cwd, tool.name) || (tool.kind === "module-or-bin" && Boolean(onPath(tool.name)));
    (present ? found : missing).push(tool);
    lines.push(`${present ? "  " : "! "}${tool.name.padEnd(11)}${tool.job}`);
  }
  const head = missing.length === 0
    ? `all ${found.length} present (with pdftoppm above, this is the whole asset toolchain)`
    : `missing: ${missing.map((t) => t.name).join(", ")}`;
  return check(
    "toolchain",
    "asset tools",
    missing.length === 0 ? "ok" : "warn",
    [head, ...lines].join("\n"),
    missing.length === 0
      ? null
      : `Needed only when preparing a template's imagery, but then they are the *only* tools allowed — no ImageMagick, no Pillow. Install: ${[...new Set(missing.map((t) => t.install))].join("; ")}.`,
  );
}

function nearestExisting(dir) {
  let current = path.resolve(dir);
  for (let depth = 0; depth < 64; depth += 1) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

function skillFolder(name) {
  return String(name).replace(/\//g, "-");
}

async function workspaceChecks(cwd) {
  const checks = [];
  let workspace = null;

  try {
    const { findWorkspace } = await import("../workspace/resolve.mjs");
    workspace = findWorkspace(cwd);
    checks.push(
      check("workspace", "workspace", "ok", workspace.configPath ?? path.join(workspace.root, "vx.config.json")),
    );
  } catch (err) {
    checks.push(
      check("workspace", "workspace", "warn", `none found from ${cwd}`, `Run \`vx lm init\` here, or pass --cwd <workspace>. (${err?.message ?? err})`),
    );
    return { checks, workspace: null, template: null };
  }

  let template = null;
  const reference = workspace.config?.lm?.template ?? "(none)";
  try {
    const { resolveTemplate, shadowDiagnostics } = await import("../workspace/resolve.mjs");
    template = await resolveTemplate(workspace.config, { cwd: workspace.root });
    const where = `${template.name}@${template.version} -> ${template.file}`;
    const [shadow] = shadowDiagnostics(template);
    checks.push(
      shadow
        ? check("template", "template", "warn", `${where}\n${shadow.message}: ${shadow.path}`, shadow.hint)
        : check("template", "template", "ok", where),
    );
  } catch (err) {
    checks.push(
      check(
        "template",
        "template",
        "fail",
        `${reference} does not resolve: ${err?.message ?? err}`,
        err?.hint ?? "Store the template (`vx store <template-dir>`) or fix `lm.template` and `lm.packagesDir` in vx.config.json.",
      ),
    );
  }

  return { checks, workspace, template };
}

async function skillCheck(workspace, template) {
  const skillDir = workspace.config?.lm?.skillDir ?? ".claude/skills";
  const folder = skillFolder(template.name);
  const installed = path.resolve(workspace.root, skillDir, folder, "SKILL.md");
  const reinstall = `vx lm skill --install ${skillDir}`;

  let expected;
  let pkg = null;
  try {
    const { loadPackage } = await import("../pkg/load.mjs");
    const { generateSkill } = await import("../skill/generate.mjs");
    pkg = await loadPackage(template.file, { extract: true, verify: true });
    expected = await generateSkill(pkg, { format: "skill" });
  } catch (err) {
    return check("skill", "skill", "warn", `cannot be generated: ${err?.message ?? err}`, `Run \`${reinstall}\` to see the full error.`);
  } finally {
    try {
      pkg?.dispose?.();
    } catch {
      // a temp directory that will not go away is not worth failing doctor over
    }
  }

  let have;
  try {
    have = await fsp.readFile(installed, "utf8");
  } catch {
    return check("skill", "skill", "warn", `not installed at ${installed}`, `Run \`${reinstall}\`.`);
  }
  if (have.trim() !== String(expected).trim()) {
    return check("skill", "skill", "warn", `out of date at ${installed}`, `Run \`${reinstall}\` to match \`vx lm skill --print\`.`);
  }
  return check("skill", "skill", "ok", `up to date at ${installed}`);
}

/**
 * vx's own skills in Claude Code's skills directory. Not installed at all is fine (not every machine
 * runs an agent); installed but behind this vx is a warning, because an agent would follow an old
 * skill against a new engine.
 */
async function bundledSkillsCheck(env) {
  try {
    const { bundledSkills, checkSkills, defaultSkillsDir } = await import("../skill/bundled.mjs");
    const dir = defaultSkillsDir(env);
    const results = await checkSkills(await bundledSkills(), dir);
    if (results.length === 0) return check("skills", "vx skills", "warn", "this vx carries no skills", "Reinstall verleihnix: its package ships a skills/ directory.");
    const names = results.map((item) => item.name).join(", ");
    if (results.every((item) => item.status === "missing")) {
      return check("skills", "vx skills", "ok", `not installed in ${dir} (optional)`, `Run \`vx skills install\` so agents on this machine load ${names}.`);
    }
    const behind = results.filter((item) => item.status !== "current");
    if (behind.length === 0) return check("skills", "vx skills", "ok", `${names} up to date in ${dir}`);
    return check(
      "skills",
      "vx skills",
      "warn",
      `${behind.map((item) => `${item.name} ${item.status}`).join(", ")} in ${dir}`,
      `Run \`vx skills install\` to match this vx${behind.some((item) => item.status === "differs") ? " (--force for a folder or link vx did not write)" : ""}.`,
    );
  } catch (err) {
    return check("skills", "vx skills", "warn", `cannot be checked: ${err?.message ?? err}`, "Run `vx skills install --check` to see the full error.");
  }
}

/** The shared folder every template and brand is looked up in first, and how much is in it. */
async function storeCheck(env) {
  const { KINDS, scanFiles, storeDir, storeRoot } = await import("../store/store.mjs");
  const counts = Object.keys(KINDS).map((kind) => {
    const n = scanFiles(kind, [{ dir: storeDir(kind, env), origin: "store" }]).length;
    return `${n} ${kind}${n === 1 ? "" : "s"}`;
  });
  return check("store", "shared folder", "ok", `${storeRoot(env)}  (${counts.join(", ")})`, "`vx store <file|dir>` adds a template or a brand, `vx list` shows them. Set VX_STORE_DIR to move it.");
}

/** The workspace's asset root exists, or the author learns what to create before the first LM-E003. */
function assetsDirCheck(workspace) {
  const dir = workspace?.dirs?.assetsDir;
  if (typeof dir !== "string") return null;
  if (fs.existsSync(dir)) return check("assetsdir", "assets dir", "ok", dir);
  return check("assetsdir", "assets dir", "warn", `${dir} does not exist`, `Create it (\`mkdir -p ${path.relative(workspace.root, dir) || "assets"}\`); a magnet's own imagery goes there, named by its path under it.`);
}

const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Common directory of the manifest's font files, as the package spells it. */
function fontDirOf(manifest) {
  const files = (Array.isArray(manifest?.fonts) ? manifest.fonts : [])
    .map((f) => (typeof f?.file === "string" ? f.file : null))
    .filter(Boolean);
  if (files.length === 0) return null;
  const dirs = [...new Set(files.map((f) => path.posix.dirname(f.replace(/\\/g, "/"))))];
  return dirs.length === 1 ? dirs[0] : dirs.join(", ");
}

/**
 * A.1: the roots a build resolves against, one line each, so "may a data file reference X" is
 * answered by doctor and never by reading the source. Every field is null when it does not apply.
 */
function rootsOf(workspace, template) {
  const manifest = template?.manifest ?? null;
  const assetsRoot = typeof manifest?.assetsRoot === "string" && manifest.assetsRoot !== "" ? manifest.assetsRoot : (manifest ? "assets" : null);
  return {
    engine: ENGINE_ROOT,
    workspace: workspace?.root ?? null,
    package: template
      ? { file: template.file ?? null, assetsRoot, fonts: fontDirOf(manifest) }
      : null,
    content: workspace?.dirs?.contentDir ?? null,
    out: workspace?.dirs?.outDir ?? null,
    assets: workspace?.dirs?.assetsDir ?? null,
    packages: workspace?.dirs?.packagesDir ?? null,
  };
}

function rootLines(roots) {
  const none = "none";
  const pkg = roots.package;
  return [
    ["engine", roots.engine],
    ["workspace", roots.workspace ?? `${none} (run \`vx lm init\`)`],
    ["package", pkg?.file ?? `${none} (the template did not resolve)`],
    ["pkg assets", pkg ? `${pkg.assetsRoot}/  (inside the package; brand imagery)` : none],
    ["pkg fonts", pkg ? (pkg.fonts ? `${pkg.fonts}/  (inside the package)` : "none (built-in fonts)") : none],
    ["content", roots.content ?? none],
    ["out", roots.out ?? none],
    ["assets", roots.assets ? `${roots.assets}  (this workspace's own imagery; ctx.asset() looks here after the package)` : none],
    ["packages", roots.packages ?? none],
  ];
}

function outDirCheck(workspace, cwd) {
  const configured = workspace?.config?.lm?.outDir ?? "out";
  const outDir = path.resolve(workspace?.root ?? cwd, configured);
  const probe = nearestExisting(outDir);
  try {
    fs.accessSync(probe, fs.constants.W_OK);
  } catch {
    return check("outdir", "out dir", "fail", `${outDir} is not writable`, `Give yourself write access to ${probe}, or set lm.outDir in vx.config.json.`);
  }
  const detail = probe === outDir ? outDir : `${outDir} (will be created)`;
  return check("outdir", "out dir", "ok", detail);
}

/** @param {{ args: object, reporter: object, cwd: string, env: object }} ctx */
export async function cmdDoctor(ctx) {
  const { reporter, cwd } = ctx;
  reporter.step(`checking from ${cwd}`);
  const showAllHints = Boolean(ctx.args?.values?.fixHints ?? ctx.args?.values?.["fix-hints"]);
  const checks = [];

  const nodeMajor = Number(String(process.versions.node).split(".")[0]);
  checks.push(
    nodeMajor >= NODE_FLOOR
      ? check("node", "node", "ok", `v${process.versions.node}`)
      : check("node", "node", "fail", `v${process.versions.node}`, `verleihnix needs Node ${NODE_FLOOR} or newer. Install it (nvm install ${NODE_FLOOR}) and run vx again.`),
  );

  checks.push(check("engine", "verleihnix", "ok", `v${engineVersion()}`, isSea() ? "`vx update --check` asks GitHub whether there is a newer release; doctor stays offline." : null));

  // The single binary runs the engine from a tree it unpacked into its cache
  // (scripts/binary/launcher.cjs): the engine root is that tree, and its parent is the cache.
  if (isSea()) {
    checks.push(
      check(
        "binary",
        "binary",
        "ok",
        `single executable ${process.execPath}\ncache ${path.dirname(ENGINE_ROOT)} (this version: ${path.basename(ENGINE_ROOT)})`,
        "Set VX_CACHE_DIR to move the cache. Delete an old version's directory in it while no vx runs.",
      ),
    );
  }

  const renderer = packageInfo("@react-pdf/renderer");
  if (!renderer) {
    checks.push(check("renderer", "renderer", "fail", "@react-pdf/renderer is not installed", "Reinstall verleihnix with its dependencies (npm install)."));
  } else {
    const major = Number(renderer.version.split(".")[0]);
    checks.push(
      major === RENDERER_MAJOR
        ? check("renderer", "renderer", "ok", `@react-pdf/renderer ${renderer.version} (major ${major})`)
        : check(
            "renderer",
            "renderer",
            "warn",
            `@react-pdf/renderer ${renderer.version} (major ${major}, templates declare ${RENDERER_MAJOR})`,
            `Templates pin renderer major ${RENDERER_MAJOR}. Install @react-pdf/renderer@${RENDERER_MAJOR} or re-pack the templates against this major.`,
          ),
    );
  }

  const pdfjs = packageInfo("pdfjs-dist");
  checks.push(
    pdfjs
      ? check("pdfjs", "pdfjs-dist", "ok", `pdfjs-dist ${pdfjs.version}`)
      : check("pdfjs", "pdfjs-dist", "fail", "not installed", "Reinstall verleihnix with its dependencies; --verify and the pdfjs rasteriser need it."),
  );

  const poppler = await pdftoppmVersion();
  checks.push(
    poppler
      ? check("pdftoppm", "pdftoppm", "ok", poppler)
      : check("pdftoppm", "pdftoppm", "warn", "not on PATH (optional)", "Install poppler-utils for the fastest previews, or run `vx lm preview --renderer pdfjs`."),
  );

  const canvas = packageInfo("@napi-rs/canvas");
  if (canvas) {
    checks.push(check("canvas", "canvas", "ok", `@napi-rs/canvas ${canvas.version} (pdfjs rasteriser available)`));
  } else if (poppler) {
    checks.push(check("canvas", "canvas", "ok", "not installed (not needed: pdftoppm is available)"));
  } else {
    checks.push(
      check("canvas", "canvas", "warn", "not installed, and pdftoppm is missing: no rasteriser (LM-X001)", "Install poppler-utils, or `npm install @napi-rs/canvas` for the pure-JS fallback."),
    );
  }

  checks.push(toolchainCheck(cwd));

  const workspace = await workspaceChecks(cwd);
  checks.push(...workspace.checks);

  if (workspace.workspace && workspace.template) {
    checks.push(await skillCheck(workspace.workspace, workspace.template));
  } else if (workspace.workspace) {
    checks.push(check("skill", "skill", "warn", "not checked: the template did not resolve", "Fix the template reference, then run `vx doctor` again."));
  }

  checks.push(await storeCheck(ctx.env ?? process.env));
  checks.push(await bundledSkillsCheck(ctx.env ?? process.env));
  checks.push(outDirCheck(workspace.workspace, cwd));
  const assetsDir = assetsDirCheck(workspace.workspace);
  if (assetsDir) checks.push(assetsDir);

  let roots;
  try {
    roots = rootsOf(workspace.workspace, workspace.template);
  } catch {
    roots = rootsOf(null, null);
  }

  const failed = checks.filter((item) => item.status === "fail");
  const warned = checks.filter((item) => item.status === "warn");
  const ok = failed.length === 0;
  const width = Math.max(...checks.map((item) => item.label.length)) + 2;

  const humanSummary = (rep) => {
    const indent = " ".repeat(6 + width);
    for (const item of checks) {
      const paint = rep.colour?.[STATUS_COLOUR[item.status]] ?? ((text) => text);
      const [head, ...more] = String(item.detail).split("\n");
      rep.info(`${paint(item.status.padEnd(5))} ${item.label.padEnd(width)}${head}`);
      for (const line of more) rep.info(`${indent}${line}`);
      if (item.hint && (showAllHints || item.status !== "ok")) {
        rep.info(`${indent}hint: ${item.hint}`);
      }
    }
    rep.info("");
    rep.info("roots:");
    const lines = rootLines(roots);
    const rootWidth = Math.max(...lines.map(([label]) => label.length)) + 2;
    for (const [label, value] of lines) rep.info(`  ${label.padEnd(rootWidth)}${value}`);
    rep.info("");
    if (!ok) {
      rep.warn(`${failed.length} check${failed.length === 1 ? "" : "s"} failed; fix ${failed.length === 1 ? "it" : "them"} in the order above.`);
    }
    else if (warned.length > 0) rep.info(`Everything required passes; ${warned.length} warning${warned.length === 1 ? "" : "s"}.`);
    else rep.info("Everything passes.");
  };

  return {
    exitCode: ok ? EXIT.OK : EXIT.ENV,
    payload: { ok, checks, roots, humanSummary },
    diagnostics: [],
  };
}
