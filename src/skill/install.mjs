// Installing the emitted skill. One folder per package, one file in it, overwritten in place:
// an agent runtime discovers skills by directory, and a stale sibling would be loaded too.

import fs from "node:fs";
import path from "node:path";

import { UsageError } from "../core/errors.mjs";
import { atomicWrite, mkdirp } from "../core/fsx.mjs";

const DEFAULT_FILENAME = "SKILL.md";

/** `acme/guide` → `acme-guide`, the directory the skill is installed under. */
export function skillFolder(packageName) {
  const name = String(packageName ?? "").trim();
  const folder = name.replace(/\//g, "-");
  if (folder === "" || folder === "." || folder === ".." || /[\\/]|^\.{1,2}$/.test(folder)) {
    throw new UsageError(`"${name}" is not a package name`, {
      hint: "Pass the package's `name` from its manifest, for example acme/guide.",
    });
  }
  return folder;
}

export function skillPath(dir, packageName, { filename = DEFAULT_FILENAME } = {}) {
  if (typeof dir !== "string" || dir.trim() === "") {
    throw new UsageError("no directory to install the skill into", {
      hint: "Pass --install <dir>, or set `lm.skillDir` in vx.config.json.",
    });
  }
  return path.resolve(dir, skillFolder(packageName), filename);
}

/**
 * @param {string} markdown the emitted skill
 * @param {{ dir: string, packageName: string, filename?: string }} options
 * @returns {Promise<string>} the absolute path written
 */
export async function installSkill(markdown, { dir, packageName, filename = DEFAULT_FILENAME } = {}) {
  if (typeof markdown !== "string" || markdown === "") {
    throw new UsageError("refusing to install an empty skill", {
      hint: "Generate it with `generateSkill(pkg)` first; an empty file would silently disable the skill.",
    });
  }
  const file = skillPath(dir, packageName, { filename });
  await mkdirp(path.dirname(file));
  await atomicWrite(file, markdown);
  return file;
}

/** The installed copy, or null when there is none. */
export function readInstalledSkill(dir, packageName, { filename = DEFAULT_FILENAME } = {}) {
  try {
    return fs.readFileSync(skillPath(dir, packageName, { filename }), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

// Byte-identical up to line endings and the trailing newline: a CRLF checkout is not drift,
// and nothing else is forgiven (FR-043).
const canonical = (text) => String(text).replace(/\r\n/g, "\n").replace(/\n+$/, "");

export function sameSkill(a, b) {
  return canonical(a) === canonical(b);
}

/**
 * FR-043: is the installed skill the one this package emits?
 * @returns {boolean} false when nothing is installed
 */
export function skillIsCurrent(dir, packageName, markdown, { filename = DEFAULT_FILENAME } = {}) {
  const installed = readInstalledSkill(dir, packageName, { filename });
  return installed !== null && sameSkill(installed, markdown);
}
