// vx's own agent skills (skills/verleihnix, skills/verleihnix-template, skills/verleihnix-brand),
// copied into an agent's skills directory by `vx skills install`. They ship in the npm package and
// inside the single binary's payload, so the copy always matches the engine that wrote it, and the
// command works on a machine with no checkout of this repo.
//
// vx owns a folder it installed: an update replaces the folder whole, so a reference file dropped
// from a skill does not linger beside the new one. Ownership is the marker file below. A folder
// without it (someone's own skill of the same name) or a symlink (a checkout linked in by hand) is
// never replaced without --force, and a symlink is never written *through*: --force replaces the
// link itself and leaves what it pointed at alone.
//
// "Current" means the same files with the same bytes, not the same vx version: a patch release that
// does not touch a skill leaves its installed copy current.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EnvError, UsageError } from "../core/errors.mjs";
import { copyDir, mkdirp, walk } from "../core/fsx.mjs";

/** Where the skills sit in this engine: the repo, the npm install, or the binary's unpacked tree. */
export const SKILLS_ROOT = fileURLToPath(new URL("../../skills/", import.meta.url));

/** The file that marks an installed folder as vx's. Never part of the skill's content. */
export const MARKER = ".vx-skill.json";

// Read here rather than imported from src/cli/help.mjs: nothing imports src/cli/.
function engineVersion() {
  try {
    return JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** The skills this vx carries, by name: every folder of SKILLS_ROOT with a SKILL.md. */
export async function bundledSkills(root = SKILLS_ROOT) {
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    if (fs.existsSync(path.join(dir, "SKILL.md"))) skills.push({ name: entry.name, dir });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/**
 * Claude Code's personal skills directory: $CLAUDE_CONFIG_DIR/skills when that is set (Claude Code
 * then keeps its whole configuration there), else ~/.claude/skills.
 */
export function defaultSkillsDir(env = process.env) {
  if (env.CLAUDE_CONFIG_DIR) return path.resolve(env.CLAUDE_CONFIG_DIR, "skills");
  return path.join(env.HOME || os.homedir(), ".claude", "skills");
}

/** One hash over a folder's relative paths and bytes, the marker left out; null when unreadable. */
async function treeHash(dir) {
  try {
    const hash = createHash("sha256");
    let files = 0;
    for await (const rel of walk(dir)) {
      if (rel === MARKER) continue;
      const bytes = await fsp.readFile(path.join(dir, rel));
      hash.update(rel).update("\0").update(createHash("sha256").update(bytes).digest()).update("\0");
      files += 1;
    }
    return files === 0 ? null : `sha256:${hash.digest("hex")}`;
  } catch {
    return null;
  }
}

async function readMarker(dir) {
  try {
    const marker = JSON.parse(await fsp.readFile(path.join(dir, MARKER), "utf8"));
    return marker && typeof marker === "object" ? marker : null;
  } catch {
    return null;
  }
}

/**
 * What sits at `target` now.
 * @returns {Promise<{ kind: "missing"|"owned"|"foreign"|"link"|"file", same: boolean, marker?: object|null, real?: string|null }>}
 */
async function targetState(target, sourceHash) {
  let stat;
  try {
    stat = await fsp.lstat(target);
  } catch (error) {
    if (error?.code === "ENOENT") return { kind: "missing", same: false };
    throw new EnvError(`cannot read ${target}`, { path: target, hint: "Check the permissions of the skills directory." });
  }
  if (stat.isSymbolicLink()) {
    const real = await fsp.realpath(target).catch(() => null);
    return { kind: "link", real, same: real !== null && (await treeHash(target)) === sourceHash };
  }
  if (!stat.isDirectory()) return { kind: "file", same: false };
  const marker = await readMarker(target);
  return { kind: marker ? "owned" : "foreign", marker, same: (await treeHash(target)) === sourceHash };
}

/** Lay the skill out beside the target, then swap it in: an agent never reads a half-copied skill. */
async function writeSkill(skill, target, { version, tree }) {
  const parent = path.dirname(target);
  await mkdirp(parent);
  const tag = randomBytes(6).toString("hex");
  const staging = path.join(parent, `.${skill.name}.${tag}.tmp`);
  const old = path.join(parent, `.${skill.name}.${tag}.old`);
  let moved = false;
  try {
    await copyDir(skill.dir, staging, { filter: (rel) => rel !== MARKER });
    const marker = {
      skill: skill.name,
      vx: version,
      tree,
      note: "Written by `vx skills install`. vx replaces this whole folder on update; keep your own files elsewhere.",
    };
    await fsp.writeFile(path.join(staging, MARKER), `${JSON.stringify(marker, null, 2)}\n`);
    if (await fsp.lstat(target).then(() => true, () => false)) {
      await fsp.rename(target, old); // a symlink is renamed as a link: its target is never touched
      moved = true;
    }
    await fsp.rename(staging, target);
  } catch (error) {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    if (moved && !(await fsp.lstat(target).then(() => true, () => false))) await fsp.rename(old, target).catch(() => {});
    throw new EnvError(`cannot install the ${skill.name} skill into ${parent}: ${error?.message ?? error}`, {
      path: target,
      hint: "Check that the skills directory is writable, or pass --dir <dir>.",
    });
  }
  if (moved) {
    const wasLink = (await fsp.lstat(old)).isSymbolicLink();
    if (wasLink) await fsp.unlink(old);
    else await fsp.rm(old, { recursive: true, force: true });
  }
}

/** Pick skills by name; an unknown name is a usage error that lists the real ones. */
export function selectSkills(all, only) {
  if (!only || only.length === 0) return all;
  const names = all.map((skill) => skill.name);
  const unknown = only.filter((name) => !names.includes(name));
  if (unknown.length > 0) {
    throw new UsageError(`vx carries no skill named ${unknown.map((name) => `"${name}"`).join(", ")}`, {
      hint: `It carries ${names.join(", ")}.`,
    });
  }
  return all.filter((skill) => only.includes(skill.name));
}

/**
 * Is each skill installed in `dir` with exactly this vx's files? Writes nothing.
 * status: current | missing | stale (vx's folder, older files) | differs (a folder, file or link vx did not write)
 */
export async function checkSkills(skills, dir) {
  const results = [];
  for (const skill of skills) {
    const target = path.join(dir, skill.name);
    const state = await targetState(target, await treeHash(skill.dir));
    const status = state.same ? "current" : state.kind === "missing" ? "missing" : state.kind === "owned" ? "stale" : "differs";
    results.push({ name: skill.name, path: target, status, kind: state.kind, ...(state.marker?.vx ? { installedBy: state.marker.vx } : {}) });
  }
  return results;
}

/**
 * Install or update each skill in `dir`.
 * status: installed | updated | unchanged | linked (a symlink to the same files, left alone) |
 *         adopted (a copy with the same files, now marked as vx's) | replaced (--force) | refused
 */
export async function installSkills(skills, dir, { force = false, version = engineVersion() } = {}) {
  const results = [];
  for (const skill of skills) {
    const target = path.join(dir, skill.name);
    const tree = await treeHash(skill.dir);
    if (tree === null) throw new EnvError(`cannot read the ${skill.name} skill this vx carries`, { path: skill.dir, hint: "Reinstall verleihnix." });
    const state = await targetState(target, tree);
    const result = { name: skill.name, path: target };
    if (state.same && state.kind === "link") result.status = "linked";
    else if (state.same && state.kind === "foreign") {
      await fsp.writeFile(path.join(target, MARKER), `${JSON.stringify({ skill: skill.name, vx: version, tree }, null, 2)}\n`);
      result.status = "adopted";
    } else if (state.same) result.status = "unchanged";
    else if (state.kind === "missing") {
      await writeSkill(skill, target, { version, tree });
      result.status = "installed";
    } else if (state.kind === "owned") {
      await writeSkill(skill, target, { version, tree });
      result.status = "updated";
      if (state.marker?.vx) result.previous = state.marker.vx;
    } else if (force) {
      await writeSkill(skill, target, { version, tree });
      result.status = "replaced";
      result.was = state.kind === "link" ? `a symlink to ${state.real ?? "a missing path"}` : state.kind === "file" ? "a file" : "a folder vx did not write";
    } else {
      result.status = "refused";
      result.reason = state.kind === "link"
        ? `a symlink to ${state.real ?? "a missing path"} with other files`
        : state.kind === "file" ? "a file is in the way" : "a folder vx did not write, with other files";
    }
    results.push(result);
  }
  return results;
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdSkillsInstall(ctx) {
  const { args, reporter, cwd, env } = ctx;
  const values = args.values ?? {};
  const dir = values.dir ? path.resolve(cwd, values.dir) : defaultSkillsDir(env);
  const all = await bundledSkills();
  if (all.length === 0) {
    throw new EnvError("this vx carries no skills", { path: SKILLS_ROOT, hint: "Reinstall verleihnix: its package ships a skills/ directory." });
  }
  const skills = selectSkills(all, values.only);
  const version = engineVersion();
  const show = (p) => (p.startsWith(cwd + path.sep) ? reporter.path(p) : p);
  const nameWidth = Math.max(...skills.map((skill) => skill.name.length)) + 2;

  if (values.check) {
    const results = await checkSkills(skills, dir);
    const behind = results.filter((item) => item.status !== "current");
    if (!reporter.isJson) {
      for (const item of results) reporter.info(`${item.status.padEnd(9)} ${item.name.padEnd(nameWidth)}${show(item.path)}`);
      reporter.info("");
      reporter.info(behind.length === 0
        ? `every skill matches vx ${version}.`
        : `${behind.length} of ${results.length} not current. Run \`vx skills install${values.dir ? ` --dir ${values.dir}` : ""}\`${behind.some((item) => item.status === "differs") ? " (--force for a folder or link vx did not write)" : ""}.`);
    }
    return { exitCode: behind.length === 0 ? 0 : 1, diagnostics: [], payload: { dir, version, check: true, skills: results } };
  }

  const results = await installSkills(skills, dir, { force: Boolean(values.force), version });
  const refused = results.filter((item) => item.status === "refused");
  if (!reporter.isJson) {
    const width = Math.max(...results.map((item) => item.status.length)) + 1;
    for (const item of results) {
      const extra = item.previous ? `  (was vx ${item.previous})` : item.was ? `  (was ${item.was})` : item.reason ? `  (${item.reason})` : "";
      reporter.info(`${item.status.padEnd(width)} ${item.name.padEnd(nameWidth)}${show(item.path)}${extra}`);
    }
    reporter.info("");
    if (refused.length > 0) {
      reporter.warn(`${refused.length} refused: vx replaces only folders it wrote. --force replaces ${refused.length === 1 ? "it" : "them"} (a symlink is replaced, never written through).`);
    } else {
      reporter.info(`agents that read ${dir} load ${results.length === 1 ? "it" : "them"} from their next session.`);
    }
  }
  return { exitCode: refused.length === 0 ? 0 : 1, diagnostics: [], payload: { dir, version, skills: results } };
}
