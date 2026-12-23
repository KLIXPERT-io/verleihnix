// A template's brand: template.json says "brand": "acme@^1" (or a .brand file, or a brand
// directory), and vx lm pack resolves it once and embeds the brand's files under _brand/ in the
// .lm. The package then builds anywhere — no shared folder, no network, no folder beside it — and
// the version it was packed with is the version every magnet renders with until the next pack.
import path from "node:path";
import { CheckError, VxError } from "../core/errors.mjs";
import { diag } from "../core/diagnostics.mjs";
import { sha256 } from "../pkg/archive.mjs";
import { readBrandFile, resolveBrandRef, shadowDiagnostics } from "./resolve.mjs";

export const EMBED_ROOT = "_brand";

const toDiag = (err, at) => {
  if (err instanceof VxError && typeof err.code === "string" && err.code.startsWith("BR-")) {
    return diag(err.code, { path: at, message: err.message, ...(err.hint ? { hint: err.hint } : {}) });
  }
  throw err;
};

/**
 * @returns {Promise<{ ref: object|null, entries: { path: string, data: Uint8Array }[], diagnostics: object[] }>}
 *   ref is what the packed manifest records: { ref, name, version, digest, root }
 */
export async function embedBrand(templateRoot, reference, { extraDirs = [], env = process.env } = {}) {
  const at = "template.json#/brand";
  const diagnostics = [];
  let resolved;
  try {
    resolved = resolveBrandRef(reference, { base: templateRoot, extraDirs, env });
  } catch (err) {
    return { ref: null, entries: [], diagnostics: [toDiag(err, at)] };
  }
  diagnostics.push(...shadowDiagnostics(resolved, { path: at }));
  let manifest;
  let entries;
  if (resolved.kind === "dir") {
    const { checkBrand } = await import("./check.mjs");
    const { brandArchiveEntries } = await import("./pack.mjs");
    const checked = await checkBrand(resolved.dir);
    const errors = checked.diagnostics.filter((d) => d.severity === "error");
    if (errors.length > 0 || !checked.manifest) {
      diagnostics.push(diag("BR-E010", {
        path: at,
        message: `the brand at ${resolved.dir} does not check: ${errors.slice(0, 2).map((d) => `${d.code} ${d.message}`).join("; ")}${errors.length > 2 ? ` and ${errors.length - 2} more` : ""}`,
        hint: `Run ` + "`" + `vx brand check ${resolved.dir}` + "`" + ` and fix what it names, then pack again.`,
      }));
      return { ref: null, entries: [], diagnostics };
    }
    ({ manifest, entries } = brandArchiveEntries(resolved.dir, checked));
  } else {
    try {
      const read = await readBrandFile(resolved.file);
      manifest = read.manifest;
      entries = [...read.entries].map(([p, data]) => ({ path: p, data }));
    } catch (err) {
      return { ref: null, entries: [], diagnostics: [toDiag(err, at)] };
    }
  }
  const manifestEntry = entries.find((e) => e.path === "manifest.json");
  return {
    ref: {
      ref: String(reference),
      name: manifest.name,
      version: manifest.version,
      digest: sha256(manifestEntry.data),
      root: EMBED_ROOT,
    },
    entries: entries.map((e) => ({ path: path.posix.join(EMBED_ROOT, e.path), data: e.data })),
    diagnostics,
  };
}

/** A packed manifest's brand, or null; a malformed one is the package's fault, not the data's. */
export function embeddedRef(manifest) {
  const b = manifest?.brand;
  if (b === undefined || b === null) return null;
  if (typeof b === "object" && typeof b.root === "string") return b;
  throw new CheckError("the package names a brand it did not embed", {
    code: "BR-E011",
    path: "manifest.json#/brand",
    hint: "Template coder: pack the template with vx lm pack, which resolves template.json's brand and embeds it.",
  });
}
