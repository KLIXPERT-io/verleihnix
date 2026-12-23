// The asset inventory: inventory.json, beside template.json in a template source directory.
//
// A design carries more art than whoever ports it notices. The second end-to-end run built a
// template around the three assets the agent happened to see; the skills then asked for a written
// list, but nothing checked one. The inventory is that list as a file: where the design lives,
// then every image, icon, vector and logo in it, each ticked off against the file it became or
// recorded as left behind with the reason. `vx lm template check` holds the template to it in both
// directions — an entry whose file is not on disk, and a file under the assets root that no entry
// names — and `vx lm pack`, which runs the same lint, refuses to write a package while an entry is
// broken.
//
// Three decisions, made here once:
// - No inventory is a warning (LM-W014), not an error, so a template from before the rule packs.
// - Fonts may be listed (kind "font") and are checked like any entry, but only the assets root is
//   scanned for unlisted files: fonts are already held to the manifest's `fonts[]` (LM-E112).
// - The file records the port; it is not part of the brand. `pack` leaves it out of the .lm, so
//   an author never sees it and an unpacked package has none.
import fs from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";

import { diag } from "../core/diagnostics.mjs";

const Ajv = Ajv2020.default ?? Ajv2020;

export const INVENTORY_FILE = "inventory.json";

const SCHEMA_URL = new URL("../../schema/inventory.schema.json", import.meta.url);

// The directories `pack` never walks into (PRUNED_DIRS in src/pkg/pack.mjs). Kept in step by hand:
// pack imports the lint and the lint imports this module.
const PRUNED_DIRS = new Set(["node_modules", ".git", "dist", "out"]);

let compiled = null;

// Compiled on first use, like the manifest's: importing this module must not touch the disk.
// strictRequired is off because the file/omitted rule is a `oneOf` of two `required` lists whose
// properties are declared on the entry, not inside the branches.
function validator() {
  if (compiled) return compiled;
  const schema = JSON.parse(fs.readFileSync(SCHEMA_URL, "utf8"));
  const ajv = new Ajv({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true, unicodeRegExp: true });
  compiled = ajv.compile(schema);
  return compiled;
}

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** A diagnostic path into the inventory: `inventory.json#/assets/3/file`. */
const at = (pointer = "") => (pointer ? `${INVENTORY_FILE}#${pointer}` : INVENTORY_FILE);

function pointer(instancePath, key) {
  if (key == null) return instancePath;
  return `${instancePath}/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`;
}

// `/assets/3/kind` reads better as `assets[3].kind` in a message addressed to a person.
function fieldName(jsonPointer) {
  let out = "";
  for (const raw of jsonPointer.split("/").filter(Boolean)) {
    const seg = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (/^\d+$/.test(seg)) out += `[${seg}]`;
    else out += out ? `.${seg}` : seg;
  }
  return out || "(root)";
}

const article = (type) => (type === "object" ? "an object" : type === "array" ? "an array" : `a ${type}`);

// The file/omitted rule is in the schema, so an editor flags it as you type. The lint reports it
// as LM-E113 with a message that names the entry, and drops ajv's wording of the same thing.
function isPairRule(err) {
  if (err.schemaPath.includes("/oneOf")) return true;
  return /^\/assets\/\d+\/omitted$/.test(err.instancePath) && (err.keyword === "minLength" || err.keyword === "pattern");
}

function schemaDiagnostic(err) {
  const target = err.keyword === "required"
    ? pointer(err.instancePath, err.params.missingProperty)
    : err.keyword === "additionalProperties"
      ? pointer(err.instancePath, err.params.additionalProperty)
      : err.instancePath;
  const where = fieldName(target);
  let message;
  let hint;
  switch (err.keyword) {
    case "required":
      message = `${INVENTORY_FILE} is missing \`${where}\``;
      hint = target === "/source"
        ? 'Add "source": where the design lives — "figma:<fileKey>", or the path of the renderer being ported.'
        : target === "/assets"
          ? 'Add "assets": [ … ] with one entry per image, icon, vector and logo in the design.'
          : `Add \`${where}\`: every entry carries an id, a name and a kind.`;
      break;
    case "additionalProperties":
      message = `unknown field \`${where}\` in ${INVENTORY_FILE}`;
      hint = "Remove the field or fix its spelling. The file takes `source` and `assets`; an entry takes `id`, `name`, `kind`, `usedIn`, and one of `file` or `omitted`.";
      break;
    case "enum":
      message = `\`${where}\` must be one of: ${err.params.allowedValues.join(", ")}`;
      hint = `Pick the kind that fits: ${err.params.allowedValues.join(", ")}. A photograph is photo, any other bitmap raster; a drawn mark is logo.`;
      break;
    case "type":
      message = `\`${where}\` must be ${article(err.params.type)}`;
      hint = target.startsWith("/assets/")
        ? 'Write each entry as { "id", "name", "kind", "file" } — or "omitted" with the reason in place of "file".'
        : "Correct the field; schema/inventory.schema.json describes the file.";
      break;
    case "minLength":
    case "pattern":
      message = `\`${where}\` is empty`;
      hint = target === "/source"
        ? 'Say where the design lives: "figma:<fileKey>", or the path of the renderer being ported.'
        : `Fill in \`${where}\`.`;
      break;
    default:
      message = `\`${where}\` ${err.message}`;
      hint = "Correct the field; schema/inventory.schema.json describes the file.";
  }
  return diag("LM-E002", { path: at(target), message, hint });
}

const labelOf = (entry, i) => (typeof entry.id === "string" && entry.id !== "" ? JSON.stringify(entry.id) : `#${i}`);

/** LM-E113: exactly one of `file` and `omitted`, and a reason that says something. */
function pairDiagnostic(entry, i) {
  const label = labelOf(entry, i);
  const hasFile = Object.hasOwn(entry, "file");
  const hasOmitted = Object.hasOwn(entry, "omitted");
  if (hasFile && hasOmitted) {
    return diag("LM-E113", {
      path: at(`/assets/${i}`),
      message: `inventory entry ${label} names the file it became and also a reason it was left behind`,
      hint: "Template coder: keep one. `file` if it shipped; `omitted` and the reason if it did not. An asset cannot be both on disk and left behind.",
    });
  }
  if (!hasFile && !hasOmitted) {
    return diag("LM-E113", {
      path: at(`/assets/${i}`),
      message: `inventory entry ${label} names neither the file it became nor why it was left behind`,
      hint: 'Template coder: add `file` — the path in the template directory it became, e.g. "assets/backdrops/plate.jpg" — or `omitted` with the reason it was not taken. Not taking an asset is a decision you record.',
    });
  }
  if (hasOmitted && typeof entry.omitted === "string" && entry.omitted.trim() === "") {
    return diag("LM-E113", {
      path: at(`/assets/${i}/omitted`),
      message: `inventory entry ${label} is left behind without a reason`,
      hint: 'Template coder: say why in a sentence a reviewer can check — "a blur react-pdf cannot draw", "a 1.7 MB hero-compositor input" — or, if it shipped, replace `omitted` with `file`.',
    });
  }
  return null;
}

const insideDir = (dir, p) => p.startsWith(dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`);

/** Why `rel` is not a file inside `root`, or null when it is one. */
function fileProblem(root, rel) {
  if (path.isAbsolute(rel) || path.win32.isAbsolute(rel)) return "outside";
  const abs = path.resolve(root, rel);
  if (!insideDir(root, abs)) return "outside";
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return "missing";
  }
  if (!stat.isFile()) return "not a file";
  // A symlink can point anywhere; a package only ever carries what is really inside the directory.
  try {
    if (!insideDir(fs.realpathSync(root), fs.realpathSync(abs))) return "outside";
  } catch {
    return "missing";
  }
  return null;
}

/** LM-E114: the file an entry names is a file, inside the template directory. */
function fileDiagnostic(root, assetsRoot, entry, i) {
  if (typeof entry.file !== "string" || entry.file === "") return null;
  const problem = fileProblem(root, entry.file);
  if (!problem) return null;
  const label = labelOf(entry, i);
  const shown = JSON.stringify(entry.file);
  if (problem === "outside") {
    return diag("LM-E114", {
      path: at(`/assets/${i}/file`),
      message: `inventory entry ${label} names ${shown}, which is outside the template directory`,
      hint: 'Template coder: name the file by its path relative to the template directory ("assets/…", "template/lib.mjs"). A package can only carry what is inside it.',
    });
  }
  if (problem === "not a file") {
    return diag("LM-E114", {
      path: at(`/assets/${i}/file`),
      message: `inventory entry ${label} names ${shown}, which is a directory, not a file`,
      hint: "Template coder: give each file its own entry, and name the file itself.",
    });
  }
  // ctx.asset() takes a path under the assets root, so that spelling is the easy mistake to make.
  const underAssets = assetsRoot ? path.posix.join(assetsRoot, entry.file) : null;
  const meant = underAssets && !fileProblem(root, underAssets) ? underAssets : null;
  return diag("LM-E114", {
    path: at(`/assets/${i}/file`),
    message: `inventory entry ${label} names ${shown}, which is not in the template directory`,
    hint: meant
      ? `Template coder: \`file\` is relative to the template directory, not to the assets root — write "${meant}".`
      : "Template coder: pull the asset to that path or correct the path; if it was deliberately not taken, replace `file` with `omitted` and the reason.",
    meta: meant ? { meant } : undefined,
  });
}

/**
 * The files `pack` would carry from the assets root (its `walk` in src/pkg/pack.mjs), minus the
 * Markdown: dotfiles, symlinks and pruned directories are never packed, and a README or a note is
 * not art. Template-relative POSIX paths, sorted.
 */
function shippedAssets(root, assetsRoot) {
  const out = [];
  const visit = (rel) => {
    let items;
    try {
      items = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (item.name.startsWith(".") || PRUNED_DIRS.has(item.name) || item.isSymbolicLink()) continue;
      const relPath = `${rel}/${item.name}`;
      if (item.isDirectory()) visit(relPath);
      else if (item.isFile() && !/\.(md|lm)$/i.test(item.name)) out.push(relPath);
    }
  };
  visit(assetsRoot);
  return out;
}

/** The manifest's assetsRoot as a template-relative POSIX path, or null when it is unusable. */
function assetsRootOf(root, manifest) {
  const declared = typeof manifest?.assetsRoot === "string" && manifest.assetsRoot !== "" ? manifest.assetsRoot : "assets";
  const rel = path.posix.normalize(declared.split(path.sep).join("/")).replace(/\/+$/, "");
  if (rel === "." || path.isAbsolute(rel) || !insideDir(root, path.resolve(root, rel))) return null;
  return rel;
}

/**
 * Validate a parsed inventory: the schema (LM-E002, with a pointer into the file), unique ids
 * (LM-E002) and the file/omitted rule (LM-E113). Pure — nothing here touches the disk but the
 * schema itself, on first use.
 * @returns {import("../core/diagnostics.mjs").Diagnostic[]}
 */
export function validateInventory(inventory) {
  if (!isRecord(inventory)) {
    return [diag("LM-E002", {
      path: at(),
      message: `${INVENTORY_FILE} must be a JSON object`,
      hint: 'Write it as { "source": "…", "assets": [ … ] }.',
    })];
  }
  const out = [];
  const validate = validator();
  if (!validate(inventory)) {
    const seen = new Set();
    for (const err of validate.errors ?? []) {
      if (isPairRule(err)) continue;
      const d = schemaDiagnostic(err);
      const key = `${d.path}\n${d.message}`;
      if (seen.has(key)) continue; // minLength and pattern say the same thing about an empty string
      seen.add(key);
      out.push(d);
    }
  }
  const entries = Array.isArray(inventory.assets) ? inventory.assets : [];
  const ids = new Map();
  entries.forEach((entry, i) => {
    if (!isRecord(entry)) return;
    if (typeof entry.id === "string" && entry.id !== "") {
      if (ids.has(entry.id)) {
        out.push(diag("LM-E002", {
          path: at(`/assets/${i}/id`),
          message: `inventory entries ${ids.get(entry.id)} and ${i} share the id ${JSON.stringify(entry.id)}`,
          hint: "Give every entry its own id — the design's node id, or the asset's path in the source — so each one is ticked off once.",
        }));
      } else {
        ids.set(entry.id, i);
      }
    }
    const pair = pairDiagnostic(entry, i);
    if (pair) out.push(pair);
  });
  return out;
}

/**
 * Hold a template source directory to its inventory.json.
 * @param {string} root      the template source directory
 * @param {object} manifest  its parsed template.json; only `assetsRoot` is read
 * @returns {{ diagnostics: import("../core/diagnostics.mjs").Diagnostic[], summary: object|null }}
 *   `summary` is null when there is no inventory to summarise.
 */
export function checkInventory(root, manifest) {
  const dir = path.resolve(root);
  const file = path.join(dir, INVENTORY_FILE);
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch {
    // absent: reported below
  }
  if (!stat?.isFile()) {
    return {
      diagnostics: [diag("LM-W014", {
        path: INVENTORY_FILE,
        message: `the template has no ${INVENTORY_FILE}, so nothing records which of the design's assets it carries`,
        hint: 'Template coder: write inventory.json beside template.json — "source" (where the design lives) and one "assets" entry per image, icon, vector and logo in it, each with the "file" it became or the reason it was "omitted". `vx lm explain LM-W014` shows the shape.',
      })],
      summary: null,
    };
  }

  let inventory;
  try {
    inventory = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    return {
      diagnostics: [diag("LM-E002", {
        path: INVENTORY_FILE,
        message: `${INVENTORY_FILE} is not valid JSON: ${err.message}`,
        hint: "Fix the JSON syntax the message points at — a trailing comma or an unquoted key, usually.",
      })],
      summary: null,
    };
  }

  const out = validateInventory(inventory);
  // Without an `assets` list (LM-E002 above) there is nothing to tick files off against, and
  // calling every asset unlisted would bury the one finding that matters.
  const listed = isRecord(inventory) && Array.isArray(inventory.assets);
  const entries = listed ? inventory.assets : [];
  const assetsRoot = assetsRootOf(dir, manifest);

  entries.forEach((entry, i) => {
    if (!isRecord(entry)) return;
    const d = fileDiagnostic(dir, assetsRoot, entry, i);
    if (d) out.push(d);
  });

  // The other direction: everything the package will carry as an asset is on the list.
  const named = new Set(entries
    .filter((entry) => isRecord(entry) && typeof entry.file === "string" && entry.file !== "")
    .map((entry) => path.posix.normalize(entry.file)));
  const unlisted = listed && assetsRoot ? shippedAssets(dir, assetsRoot).filter((rel) => !named.has(rel)) : [];
  for (const rel of unlisted) {
    out.push(diag("LM-W015", {
      path: rel,
      message: `${rel} is under the assets root, but no inventory entry names it`,
      hint: `Template coder: add { "id", "name", "kind", "file": "${rel}" } to inventory.json, or delete the file if no layout or block uses it. An asset the list does not account for is one the design never had or one nobody checked.`,
      meta: { file: rel },
    }));
  }

  const records = entries.filter(isRecord);
  return {
    diagnostics: out,
    summary: {
      file: INVENTORY_FILE,
      source: isRecord(inventory) && typeof inventory.source === "string" ? inventory.source : null,
      entries: entries.length,
      files: records.filter((entry) => typeof entry.file === "string").length,
      omitted: records.filter((entry) => typeof entry.omitted === "string").length,
      unlisted: unlisted.length,
    },
  };
}
