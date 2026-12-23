// Template scaffold — the minimum viable port of LEAD-MAGNET-SYSTEM.md §10,
// written out as a working template source directory.
//
// What it writes packs and builds clean at the chosen page size: four layouts, six
// blocks, one locale, one preset that exercises every block, an inventory.json that
// accounts for its own placeholder art, and no fonts at all — the scaffold relies on
// the renderer's built-in Helvetica so it carries no binary assets. The README says
// so out loud; listing the brand's art and registering real fonts come first.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { UsageError } from "../core/errors.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILES_ROOT = path.join(HERE, "scaffold-files");

const NAME_RE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

export const PAGE_PRESETS = {
  A4: { size: "A4", w: 595.28, h: 841.89, margin: 56, bodyTop: 90, bodyBottom: 76 },
  Letter: { size: "Letter", w: 612, h: 792, margin: 54, bodyTop: 88, bodyBottom: 74 },
};

function resolvePage(page) {
  const key = Object.keys(PAGE_PRESETS).find((k) => k.toLowerCase() === String(page).toLowerCase());
  if (!key) {
    throw new UsageError(`unknown page size "${page}"`, {
      exitCode: 2,
      hint: `Pass --page A4 or --page Letter. A custom trim is a manual edit of template.json's page.size to { "w": …, "h": … } in points.`,
    });
  }
  return PAGE_PRESETS[key];
}

const titleCase = (s) =>
  s
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");

function substitute(text, vars, file) {
  return text.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (!(key in vars)) {
      throw new UsageError(`scaffold template ${file} references unknown placeholder {{${key}}}`, {
        exitCode: 2,
        hint: "This is an engine bug — report it; the scaffold sources are shipped inside the package.",
      });
    }
    return String(vars[key]);
  });
}

async function collect(dir, base = "") {
  const out = [];
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await collect(path.join(dir, entry.name), rel)));
    else out.push(rel);
  }
  return out.sort();
}

/**
 * Write a complete, working template source directory.
 * @param {string} name `<customer>/<template>`
 * @returns {Promise<{ dir: string, files: string[], name: string, page: object }>}
 */
export async function scaffoldTemplate(name, { page = "A4", outDir = "templates", force = false, brand = null } = {}) {
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    throw new UsageError(`"${name}" is not a template name`, {
      exitCode: 2,
      hint: "Use <customer>/<template>, lowercase, hyphens allowed — for example acme/guide.",
    });
  }
  const geom = resolvePage(page);
  const [customer, template] = name.split("/");
  const dir = path.resolve(outDir, customer, template);

  if (fs.existsSync(dir)) {
    const existing = await fsp.readdir(dir);
    if (existing.length > 0 && !force) {
      throw new UsageError(`${dir} already exists and is not empty`, {
        exitCode: 2,
        path: dir,
        hint: "Pick another name, delete the directory, or pass --force to overwrite the files the scaffold owns.",
      });
    }
  }

  const customerTitle = titleCase(customer);
  const templateTitle = titleCase(template);
  const vars = {
    name,
    customer,
    slug: template,
    customerTitle,
    templateTitle,
    displayName: `${customerTitle} — ${templateTitle}`,
    skillName: `${customer}-${template}`,
    pageSize: geom.size,
    margin: geom.margin,
    bodyTop: geom.bodyTop,
    bodyBottom: geom.bodyBottom,
    // template.json's brand reference; lib.mjs's themeFor() draws in it when it is there.
    brandLine: brand ? `\n  "brand": ${JSON.stringify(brand)},` : "",
  };

  const sources = await collect(FILES_ROOT);
  const written = [];
  for (const rel of sources) {
    const from = path.join(FILES_ROOT, rel);
    const target = rel.endsWith(".tmpl") ? rel.slice(0, -".tmpl".length) : rel;
    const to = path.join(dir, target);
    await fsp.mkdir(path.dirname(to), { recursive: true });
    if (rel.endsWith(".tmpl")) {
      await fsp.writeFile(to, substitute(await fsp.readFile(from, "utf8"), vars, rel), "utf8");
    } else {
      await fsp.copyFile(from, to);
    }
    written.push(target);
  }

  return { dir, files: written.sort(), name, page: { ...geom } };
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdTemplateNew(ctx) {
  const { args, reporter, cwd } = ctx;
  const name = args.positionals[0];
  if (!name) {
    throw new UsageError("vx lm template new needs a template name", {
      exitCode: 2,
      hint: "Run `vx lm template new <customer>/<name> [--page A4|Letter]` — for example `vx lm template new acme/guide --page Letter`.",
    });
  }
  const base = cwd ?? process.cwd();
  const outDir = path.resolve(base, args.values.out ?? "templates");
  // A brand path typed relative to here is stored relative to the template, where pack resolves it.
  let brand = null;
  let brandNote = null;
  if (args.values.brand) {
    const { parseBrandRef, resolveBrandRef } = await import("../brand/resolve.mjs");
    const parsed = parseBrandRef(args.values.brand);
    const [customer, template] = String(name).split("/");
    const templateDir = path.resolve(outDir, customer ?? "", template ?? "");
    brand = parsed.kind === "name" ? parsed.ref : path.relative(templateDir, path.resolve(base, parsed.ref)).split(path.sep).join("/");
    try {
      const found = resolveBrandRef(args.values.brand, { base, env: ctx.env ?? process.env });
      brandNote = found.kind === "dir" ? `brand: ${brand} (source directory)` : `brand: ${brand} → ${found.name ?? path.basename(found.file)}${found.version ? `@${found.version}` : ""} (${found.origin})`;
    } catch (err) {
      brandNote = `brand: ${brand} does not resolve yet (${err.code ?? "BR-E010"}): pack and install it before \`vx lm pack\``;
    }
  }
  const result = await scaffoldTemplate(name, {
    page: args.values.page ?? "A4",
    outDir,
    force: Boolean(args.values.force),
    brand,
  });

  const shown = path.relative(base, result.dir) || result.dir;
  if (!reporter.isJson) {
    reporter.info(`${result.name} — ${result.files.length} files at ${shown}`);
    for (const file of result.files) reporter.step(`  ${file}`);
    reporter.info(`page ${result.page.size} (${result.page.w} × ${result.page.h} pt), body budget ${(result.page.h - result.page.bodyTop - result.page.bodyBottom).toFixed(2)} pt`);
    if (brandNote) reporter.info(`${brandNote}. ctx.brand carries its colours, faces, logos and voice; lib.mjs's themeFor() draws in them.`);
    else reporter.info("no fonts are registered: the scaffold uses the renderer's built-in Helvetica. See the README before you ship it, or scaffold with --brand <name@range>.");
    reporter.info("");
    reporter.info(`next: vx lm template check ${shown}`);
  }

  return {
    exitCode: 0,
    diagnostics: [],
    payload: {
      name: result.name,
      dir: result.dir,
      page: result.page,
      files: result.files,
      brand,
      next: [`vx lm template check ${shown}`, `vx lm pack ${shown}`],
    },
  };
}
