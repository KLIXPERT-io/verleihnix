// vx store and vx list: put a template or a brand in the machine's shared folder, and see what is
// there to choose from. One pair of commands for both kinds; src/store/store.mjs has the rules.
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import semver from "semver";
import { CheckError, UsageError } from "../core/errors.mjs";
import { exitCodeFor } from "../core/diagnostics.mjs";
import { workspaceDirs } from "../brand/commands.mjs";
import { storeBrandFile } from "../brand/resolve.mjs";
import { readPackageEntries, verifyChecksums } from "../pkg/load.mjs";
import { KINDS, copyToStore, describeManifest, kindOfDir, kindOfFile, nearbyDirs, refOf, scanFiles, sizeOf, storeDir, storeRoot } from "./store.mjs";

/**
 * Verify a packed .lm or .brand and copy it into the shared folder.
 * @returns {Promise<{ kind: string, name: string, version: string, ref: string, title: string,
 *   customer: string, purpose: string|null, description: string|null, locales: string[],
 *   missing: string[], file: string, status: "stored"|"replaced"|"unchanged" }>}
 */
export async function storePackage(file, { env = process.env } = {}) {
  const kind = kindOfFile(file);
  if (!kind) {
    throw new UsageError(`${file} is not a package`, {
      path: file,
      hint: "Pass a .lm (template) or .brand file, or the source directory holding template.json or brand.json.",
    });
  }
  const { manifest, ...stored } = kind === "brand" ? await storeBrandFile(file, { env }) : await storeTemplateFile(file, { env });
  return { kind, name: stored.name, version: stored.version, ref: refOf(stored), ...describeManifest(kind, manifest), file: stored.file, status: stored.status };
}

async function storeTemplateFile(file, { env }) {
  const { manifest, entries, raw } = await readPackageEntries(file);
  if (manifest?.lm !== 1) {
    throw new CheckError(`${path.basename(file)} is not a template package (manifest.json has no "lm": 1)`, {
      code: "LM-E101",
      path: path.resolve(file),
      hint: "Pass a file written by `vx lm pack`.",
    });
  }
  verifyChecksums(entries, manifest);
  return { ...copyToStore({ kind: "template", file, manifest, raw, env }), manifest };
}

/** Pack a source directory straight into the shared folder: the same gates as pack, nothing left in dist/. */
async function storeSource(dir, { env, reporter, allowBreaking }) {
  const kind = kindOfDir(dir);
  if (!kind) {
    const packed = [dir, path.join(dir, "dist")].flatMap((d) => Object.keys(KINDS).flatMap((k) => scanFiles(k, [{ dir: d, origin: "dist" }]))).map((c) => c.file);
    throw new UsageError(`nothing to store in ${dir}: it has no template.json and no brand.json`, {
      path: dir,
      hint: packed.length > 0
        ? `Name a package: ${packed.slice(0, 4).map((f) => `\`vx store ${f}\``).join(", ")}${packed.length > 4 ? ` (and ${packed.length - 4} more)` : ""}.`
        : "Pass a .lm or .brand file, or a source directory (templates/<customer>/<template>, brands/<name>).",
    });
  }
  const staging = mkdtempSync(path.join(os.tmpdir(), "vx-store-"));
  try {
    // Consumers read the shared folder, so the semver policy compares with the version in it.
    const options = { outDir: staging, previousIn: [storeDir(kind, env)], deterministic: true, allowBreaking, reporter };
    const result = kind === "brand"
      ? await (await import("../brand/pack.mjs")).packBrand(dir, { ...options, env })
      : await (await import("../pkg/pack.mjs")).packTemplate(dir, options);
    return { stored: result.file ? await storePackage(result.file, { env }) : null, diagnostics: result.diagnostics };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdStore(ctx) {
  const { args, reporter, cwd } = ctx;
  const env = ctx.env ?? process.env;
  const targets = (args.positionals.length ? args.positionals : ["."]).map((p) => path.resolve(cwd, p));
  for (const target of targets) {
    if (!existsSync(target)) {
      throw new UsageError(`there is nothing at ${target}`, {
        path: target,
        hint: "Pass a .lm or .brand file, or the source directory of a template or a brand.",
      });
    }
  }
  const stored = [];
  const failed = [];
  const diagnostics = [];
  for (const target of targets) {
    if (!statSync(target).isDirectory()) {
      stored.push({ ...(await storePackage(target, { env })), from: target });
      continue;
    }
    const result = await storeSource(target, { env, reporter, allowBreaking: Boolean(args.values["allow-breaking"] ?? args.values.allowBreaking) });
    diagnostics.push(...result.diagnostics);
    if (result.stored) stored.push({ ...result.stored, from: target });
    else failed.push(target);
  }
  return {
    exitCode: failed.length > 0 ? 1 : exitCodeFor(diagnostics),
    diagnostics,
    payload: {
      store: storeRoot(env),
      stored,
      failed,
      humanSummary: (out) => {
        for (const item of stored) printStored(out, item);
        for (const dir of failed) out.info(`not stored: ${out.path(dir)} did not pack cleanly`);
      },
    },
  };
}

/** What was stored, what it will be chosen by, and the line that uses it. Shared with pack --store. */
export function printStored(out, item) {
  out.info(`${item.status.padEnd(9)} ${item.name}@${item.version}  ${out.path(item.file)}`);
  printMeta(out, item);
  if (item.missing.length > 0) {
    const fields = item.missing.map((f) => `"${f}"`).join(" and ");
    out.warn(`${item.name} has no ${item.missing.join(" and no ")}: set ${fields} in its ${KINDS[item.kind].source} and store it again, so \`vx list\` can say when to pick it`);
  }
  out.info(`  use it    ${useLine(item)}`);
}

function useLine(item) {
  return item.kind === "brand" ? `vx lm template new <customer>/<name> --brand ${item.ref}` : `vx lm new <slug> --template ${item.ref}`;
}

function printMeta(out, item) {
  const row = (label, value) => {
    if (value) wrap(value, 84).forEach((text, i) => out.info(`  ${(i === 0 ? label : "").padEnd(9)} ${text}`));
  };
  row("title", item.title);
  row("customer", item.customer);
  row("purpose", item.purpose);
  if (item.description !== item.purpose) row("about", item.description);
}

function wrap(text, width) {
  const lines = [""];
  for (const word of String(text).split(/\s+/)) {
    const last = lines[lines.length - 1];
    if (last && last.length + 1 + word.length > width) lines.push(word);
    else lines[lines.length - 1] = last ? `${last} ${word}` : word;
  }
  return lines;
}

/**
 * Every template and brand in the shared folder, then the ones packed nearby that are not in it.
 * @returns {Promise<{ store: string, dirs: Record<string, string>, packages: object[] }>}
 */
export async function listPackages({ cwd = process.cwd(), env = process.env, kinds = Object.keys(KINDS) } = {}) {
  const near = [...new Set([...nearbyDirs(cwd), ...workspaceDirs(cwd)])];
  const packages = [];
  for (const kind of kinds) {
    const files = scanFiles(kind, [{ dir: storeDir(kind, env), origin: "store" }, ...near.map((dir) => ({ dir, origin: "nearby" }))]);
    const read = await Promise.all(files.map((entry) => describeFile(kind, entry)));
    const have = new Set(read.filter((p) => p.stored).map((p) => `${p.name}@${p.version}`));
    const listed = read.filter((p) => p.stored || !have.has(`${p.name}@${p.version}`));
    listed.sort((a, b) =>
      Number(b.stored) - Number(a.stored)
      || String(a.customer).localeCompare(String(b.customer), "en", { sensitivity: "base" })
      || String(a.name).localeCompare(String(b.name), "en")
      || semver.rcompare(a.version ?? "0.0.0", b.version ?? "0.0.0"));
    packages.push(...listed);
  }
  return {
    store: storeRoot(env),
    dirs: Object.fromEntries(kinds.map((kind) => [kind, storeDir(kind, env)])),
    packages,
  };
}

async function describeFile(kind, entry) {
  const at = { file: entry.file, bytes: sizeOf(entry.file), stored: entry.origin === "store" };
  try {
    const { manifest } = await readPackageEntries(entry.file);
    if (!KINDS[kind].name.test(manifest?.name ?? "") || !semver.valid(manifest.version)) throw new Error(`not a ${kind} package`);
    const id = { name: manifest.name, version: manifest.version };
    return { kind, ...id, ref: refOf(id), ...describeManifest(kind, manifest), ...at, error: null };
  } catch (err) {
    const name = entry.prefix ?? entry.filename;
    return { kind, name, version: entry.version, ref: null, title: name, customer: null, purpose: null, description: null, locales: [], missing: [], ...at, error: err?.message ?? String(err) };
  }
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdListPackages(ctx) {
  const { args, reporter, cwd } = ctx;
  const env = ctx.env ?? process.env;
  const only = args.values.kind ?? null;
  const search = args.positionals[0] ?? null;
  const found = await listPackages({ cwd, env, ...(only ? { kinds: [only] } : {}) });
  const packages = search ? found.packages.filter((p) => matches(p, search)) : found.packages;
  if (!reporter.isJson) printList(reporter, { ...found, packages, total: found.packages.length, search });
  return { exitCode: 0, diagnostics: [], payload: { ...found, packages, search } };
}

const matches = (p, search) =>
  search.toLowerCase().split(/\s+/).filter(Boolean)
    .every((word) => [p.name, p.title, p.customer, p.purpose, p.description].some((v) => v?.toLowerCase().includes(word)));

function printList(out, { store, packages, total, search }) {
  const { colour } = out;
  out.info(`shared folder  ${store}`);
  if (packages.length === 0) {
    out.info(total > 0
      ? `none of the ${total} packages matches "${search}"`
      : "nothing stored yet. `vx store <file.lm|file.brand|source-dir>` puts a template or a brand there.");
    return;
  }
  // One block per name: the newest version speaks for it, the older ones are a line.
  const groups = new Map();
  for (const p of packages) {
    const key = `${p.kind} ${p.stored} ${p.name}`;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  let heading = null;
  for (const [newest, ...older] of groups.values()) {
    const title = newest.stored ? `${newest.kind}s` : `${newest.kind}s nearby, not stored`;
    if (title !== heading) out.info(`\n${colour.dim(title)}`);
    else out.info("");
    heading = title;
    out.info(`${colour.bold(`${newest.name}@${newest.version ?? "?"}`)}${older.length ? colour.dim(`  also ${older.map((p) => p.version).join(", ")}`) : ""}`);
    if (newest.error) {
      out.info(`  unreadable  ${newest.error}`);
      continue;
    }
    printMeta(out, newest);
    out.info(`  ${newest.stored ? "use it   " : "store it "} ${newest.stored ? useLine(newest) : `vx store ${out.path(newest.file)}`}`);
  }
}
