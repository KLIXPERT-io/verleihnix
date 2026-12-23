import fs from "node:fs";
import path from "node:path";
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { UsageError } from "../core/errors.mjs";

export const CONFIG_FILENAME = "vx.config.json";
export const CONFIG_VERSION = 1;

/** The family key this module owns. A later family adds a sibling key, never a nested one. */
export const FAMILY = "lm";

export const LM_DEFAULTS = Object.freeze({
  packagesDir: "dist",
  contentDir: "content",
  outDir: "out",
  assetsDir: "assets",
  locale: "en",
  skillDir: ".claude/skills",
});

const SCHEMA_URL = new URL("../../schema/config.schema.json", import.meta.url);

let validator = null;

function compile() {
  if (validator) return validator;
  const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
  addFormats(ajv);
  ajv.addKeyword({ keyword: "vx" });
  validator = ajv.compile(JSON.parse(fs.readFileSync(SCHEMA_URL, "utf8")));
  return validator;
}

/**
 * The config a fresh workspace gets. Only the keys that differ from the defaults are written,
 * so the file stays readable and a later default change reaches existing workspaces.
 */
export function defaultConfig({ template, locale, packagesDir, contentDir, outDir, assetsDir, skillDir } = {}) {
  const lm = { template };
  if (packagesDir && packagesDir !== LM_DEFAULTS.packagesDir) lm.packagesDir = packagesDir;
  if (contentDir && contentDir !== LM_DEFAULTS.contentDir) lm.contentDir = contentDir;
  if (outDir && outDir !== LM_DEFAULTS.outDir) lm.outDir = outDir;
  if (assetsDir && assetsDir !== LM_DEFAULTS.assetsDir) lm.assetsDir = assetsDir;
  if (locale) lm.locale = locale;
  if (skillDir && skillDir !== LM_DEFAULTS.skillDir) lm.skillDir = skillDir;
  return {
    $schema: "./node_modules/verleihnix/schema/config.schema.json",
    version: CONFIG_VERSION,
    lm,
  };
}

/** @returns {{ ok: boolean, errors: Array<{ path: string, message: string }> }} */
export function validateConfig(config) {
  const validate = compile();
  if (validate(config)) return { ok: true, errors: [] };
  const errors = (validate.errors ?? []).map((e) => ({
    path: e.instancePath || "/",
    message: e.keyword === "additionalProperties"
      ? `unknown key "${e.params.additionalProperty}"`
      : `${e.message}${e.params?.allowedValues ? ` (${e.params.allowedValues.join(", ")})` : ""}`,
  }));
  return { ok: false, errors };
}

export function configPathOf(root) {
  return path.join(root, CONFIG_FILENAME);
}

/** Reads and validates `<root>/vx.config.json`. Throws a UsageError the author can act on. */
export function readConfig(root) {
  const file = configPathOf(root);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (cause) {
    throw new UsageError(`no ${CONFIG_FILENAME} in ${root}`, {
      path: file,
      hint: "Run `vx lm init --template <file.lm>` in this directory.",
      cause,
    });
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch (cause) {
    throw new UsageError(`${CONFIG_FILENAME} is not valid JSON: ${cause.message}`, {
      path: file,
      hint: "Fix the JSON syntax, or delete the file and run `vx lm init` again.",
      cause,
    });
  }
  const { ok, errors } = validateConfig(config);
  if (!ok) {
    const lines = errors.map((e) => `  ${e.path} ${e.message}`).join("\n");
    throw new UsageError(`${CONFIG_FILENAME} is invalid:\n${lines}`, {
      path: file,
      hint: "Compare with schema/config.schema.json; every lead-magnet key lives under \"lm\".",
    });
  }
  return config;
}

/** Writes the config with a trailing newline. Returns the path. */
export function writeConfig(root, config) {
  const file = configPathOf(root);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return file;
}

/** The `lm` section with defaults filled in. */
export function lmSection(config) {
  return { ...LM_DEFAULTS, ...(config?.lm ?? {}) };
}

/**
 * @returns {{ contentDir: string, outDir: string, assetsDir: string, packagesDir: string,
 *             skillDir: string }} absolute. `assetsDir` is the workspace asset root: a magnet's own
 * imagery lives there and a data file names it by a path relative to that directory.
 */
export function resolveDirs(root, config) {
  const lm = lmSection(config);
  return {
    contentDir: path.resolve(root, lm.contentDir),
    outDir: path.resolve(root, lm.outDir),
    assetsDir: path.resolve(root, lm.assetsDir),
    packagesDir: path.resolve(root, lm.packagesDir),
    skillDir: path.resolve(root, lm.skillDir),
  };
}
