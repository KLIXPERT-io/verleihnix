import { mkdir, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { CheckError, UsageError } from "../core/errors.mjs";
import { readPackageEntries, verifyChecksums } from "./load.mjs";

export async function cmdUnpack(ctx) {
  const { args, reporter, cwd } = ctx;
  const [fileArg, dirArg] = args.positionals ?? [];
  if (!fileArg || !dirArg) {
    throw new UsageError("vx lm unpack needs a package and a target directory", {
      hint: "Run `vx lm unpack <file.lm> <dir>`; add `--force` to write into a non-empty directory.",
    });
  }
  const values = args.values ?? {};
  const file = path.resolve(cwd, fileArg);
  const dir = path.resolve(cwd, dirArg);
  const result = await unpackPackage(file, dir, { force: Boolean(values.force) });
  const where = path.relative(cwd, dir) || ".";
  reporter.step(`verified ${result.verified} checksums`);

  return {
    exitCode: 0,
    payload: {
      file,
      dir,
      name: result.name,
      version: result.version,
      files: result.files,
      bytes: result.bytes,
      humanSummary: (out) => {
        out.info(`unpacked ${result.name} ${result.version} to ${where} (${result.files.length} files)`);
        out.info(`the manifest is at ${path.join(where, "template.json")}, without the checksums pack recomputes`);
        out.info(`\`vx lm pack ${where} --deterministic\` re-packs it byte for byte`);
      },
    },
    diagnostics: [],
  };
}

/** FR-007: the directory must re-pack byte-identically, so every entry is written verbatim and
 *  the manifest goes back as `template.json` without the checksum block that `pack` recomputes. */
export async function unpackPackage(file, dir, { force = false } = {}) {
  const { entries, manifest, bytes } = await readPackageEntries(file);
  const verified = verifyChecksums(entries, manifest);

  const target = path.resolve(dir);
  if (!force && (await hasContent(target))) {
    throw new CheckError(`${target} is not empty`, {
      code: null,
      path: target,
      hint: "Pick an empty directory, or pass --force to write into this one.",
    });
  }

  const written = [];
  await mkdir(target, { recursive: true });
  for (const relPath of [...entries.keys()].sort()) {
    if (relPath === "manifest.json") continue;
    const out = safeJoin(target, relPath);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, entries.get(relPath));
    written.push(relPath);
  }

  const { files: _checksums, ...source } = manifest;
  await writeFile(path.join(target, "template.json"), `${JSON.stringify(source, null, 2)}\n`);
  written.push("template.json");
  written.sort();

  return {
    dir: target,
    verified,
    name: manifest.name ?? null,
    version: manifest.version ?? null,
    files: written,
    bytes,
    manifest: source,
  };
}

async function hasContent(dir) {
  try {
    return (await readdir(dir)).length > 0;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

function safeJoin(root, relPath) {
  const out = path.resolve(root, relPath);
  if (
    path.isAbsolute(relPath) ||
    relPath.includes("\\") ||
    relPath.split("/").includes("..") ||
    (out !== root && !out.startsWith(root + path.sep))
  ) {
    throw new CheckError(`unsafe archive entry ${relPath}`, {
      code: "LM-E101",
      path: relPath,
      hint: "Re-pack the template from source with `vx lm pack`.",
    });
  }
  return out;
}
