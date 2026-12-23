// The workspace asset root. A template package carries a brand; a magnet's own imagery lives
// in the workspace's `assets/` (config `lm.assetsDir`), and a data file names it by a path
// relative to that directory. `check` and `build` both resolve through this module so the two
// can never disagree on what "in the workspace" means.
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {{ dir: string, label: string }} WorkspaceAssets
 *   `dir` absolute; `label` the directory as the author sees it, e.g. "assets".
 */

/** @returns {WorkspaceAssets|null} null outside a workspace (pack, template check). */
export function workspaceAssetsOf(workspace) {
  const dir = workspace?.dirs?.assetsDir;
  if (typeof dir !== "string" || dir === "") return null;
  return describeWorkspaceAssets(dir, workspace.root ?? null);
}

/** @returns {WorkspaceAssets|null} */
export function describeWorkspaceAssets(dir, root = null) {
  if (typeof dir !== "string" || dir === "") return null;
  const abs = path.resolve(dir);
  const label = (root ? path.relative(path.resolve(root), abs) : "") || path.basename(abs);
  return { dir: abs, label: label.split(path.sep).join("/") };
}

/** A relative path that stays under `base`. Absolute paths and `..` climbs do not. */
export function staysUnder(base, rel) {
  if (typeof rel !== "string" || rel === "" || path.isAbsolute(rel)) return false;
  const limit = path.resolve(base);
  const target = path.resolve(limit, rel);
  return target === limit || target.startsWith(limit + path.sep);
}

/**
 * The candidate paths one reference may mean under a root whose author-facing name is `label`:
 * the path as written, and — when it carries the `assets/` prefix — the path under it.
 */
export function candidatesUnder(label, rel) {
  if (typeof rel !== "string") return [];
  const clean = rel.replace(/^\.\//, "");
  const out = [clean];
  const prefix = typeof label === "string" && label !== "" ? `${label.replace(/^\.\//, "").replace(/\/+$/, "")}/` : null;
  if (prefix && clean.startsWith(prefix) && clean.length > prefix.length) out.push(clean.slice(prefix.length));
  return out;
}

/**
 * Where `rel` is under the workspace asset root, or null when it is not there. Never throws;
 * an escaping path is simply not found (the build reports the escape itself).
 * @param {WorkspaceAssets|null} assets
 */
export function findWorkspaceAsset(assets, rel) {
  if (!assets) return null;
  for (const candidate of candidatesUnder(assets.label, rel)) {
    if (!staysUnder(assets.dir, candidate)) continue;
    const target = path.resolve(assets.dir, candidate);
    if (fs.existsSync(target) && fs.statSync(target).isFile()) return target;
  }
  return null;
}
