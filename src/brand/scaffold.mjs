// vx brand new: a brand source directory that checks and packs from minute one. Every value is a
// placeholder the check lists (BR-W001) and the type is the renderer's built-in Helvetica and
// Courier (BR-W005), so the warnings are the to-do list. --from-kit imports a brand kit built with
// the brand-identity skill instead (src/brand/kit.mjs).
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { UsageError } from "../core/errors.mjs";
import { NAME_RE } from "./model.mjs";

const titleCase = (s) => s.split(/[-_]/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

const MARK = (fill, accent) => `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" role="img" aria-label="placeholder mark">
  <path fill="${fill}" d="M0 0H24V24H0ZM2 2V22H22V2Z"/>
  <path fill="${accent}" d="M7 7H17V17H7Z"/>
</svg>
`;

const LOCALE_NAMES = { en: "English", de: "Deutsch", fr: "Français", es: "Español", it: "Italiano", nl: "Nederlands", pt: "Português", pl: "Polski" };

export function placeholderVoice(name) {
  return {
    $schema: "../../../schema/brand.schema.json#/$defs/voiceFile",
    voice: {
      summary: "[The voice in one line.]",
      model: `[${name} writes the way a person the buyer trusts does something specific.]`,
      reader: "[Who reads: what they have seen too often, what they trust, what they distrust.]",
      traits: ["[trait, as behaviour]", "[trait, as behaviour]"],
      examples: ["[A line from the product or the site that already sounds right.]"],
      rules: [
        { rule: "[Rule.]", detail: "[What it means.]", do: "[right example]", dont: "[wrong example]" },
        { rule: "Stay calm.", detail: "No hype, no superlatives, no urgency, no exclamation marks, no emoji." },
      ],
      rewrites: [{ moment: "Error", not: "Oops! Something went wrong.", this: "[what happened, what still works, what to do]" }],
      say: ["[the domain's own words, the product's verbs]"],
      avoid: ["revolutionary", "game-changing", "seamless", "leverage", "unlock", "world-class"],
      mechanics: {
        case: "Sentence case everywhere, buttons included.",
        person: `"you" is the reader, "we" is ${name}.`,
        name: `[How the name is written, and how never.]`,
      },
    },
    messaging: {
      positioning: `[For <audience> who <need>, ${name} is the <category> that <difference>. Unlike <alternative>, <proof>.]`,
      reasonToBelieve: "[The one fact that makes the positioning credible.]",
      enemy: "[The situation the buyer wants out of.]",
      taglines: [
        { text: "[Brand line]", role: "brand line", use: "Covers, footers, the end of a film" },
        { text: "[Call to action]", role: "cta", use: "Buttons, e-mail" },
      ],
      claims: [{ pain: "[the pain, concretely]", claim: "[the claim, provable]" }],
      audiences: [{ name: "[Audience]", line: "[their line]", detail: "[their situation, in their words]" }],
      proofPoints: [{ claim: "[claim]", status: "target", wording: "[the safe wording until it is confirmed]", source: "[report, measurement or owner]" }],
      ctas: ["[a verb that names the next step]"],
      boilerplate: {
        short: `[${name} in one sentence, for a bio or a footer.]`,
        long: `[${name} in one paragraph, for a press page or the back of a document.]`,
      },
    },
  };
}

/**
 * Write a placeholder brand.
 * @returns {{ dir: string, files: string[], name: string }}
 */
export function scaffoldBrand(name, { outDir, locales = ["en"], force = false, displayName = null } = {}) {
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    throw new UsageError(`"${name}" is not a brand name`, {
      hint: "Use lowercase letters, digits and hyphens, for example acme or klixpert-crm.",
    });
  }
  const dir = path.resolve(outDir, name);
  if (existsSync(dir) && readdirSync(dir).length > 0 && !force) {
    throw new UsageError(`${dir} already exists and is not empty`, {
      path: dir,
      hint: "Pick another name or --out, delete the directory, or pass --force to overwrite the files the scaffold owns.",
    });
  }
  const title = displayName ?? titleCase(name);
  const codes = locales.length ? locales : ["en"];
  const files = {};

  files["brand.json"] = json({
    $schema: "../../schema/brand.schema.json",
    brand: 1,
    name,
    version: "0.1.0",
    displayName: title,
    description: `[Who ${title} serves, and what it stands for, in one paragraph.]`,
    purpose: "[When to pick this brand: which products, markets or channels it is for.]",
    engine: ">=0.1.0",
    identity: {
      name: title,
      line: "[One sentence that says what this brand makes possible.]",
      legalName: `[${title} GmbH]`,
      domain: `${name}.com`,
      domainConfirmed: false,
      wrongForms: [],
      logoOwner: "",
      contact: { email: `[hello@${name}.com]`, web: `[https://${name}.com]` },
    },
    tokens: "tokens.json",
    fonts: [],
    logos: [
      { id: "mark", kind: "mark", ground: "light", file: `logo/${name}-mark.svg`, description: "Placeholder: replace with the brand's mark, as plain filled paths." },
      { id: "mark-dark", kind: "mark", ground: "dark", file: `logo/${name}-mark-dark.svg`, description: "Placeholder: the mark for dark grounds." },
    ],
    assets: [],
    locales: codes.map((code, i) => ({ code, voice: `voice/${code}.json`, displayName: LOCALE_NAMES[code] ?? code, default: i === 0 })),
    docs: [],
  });

  files["tokens.json"] = json({
    $schema: "../../schema/brand.schema.json#/$defs/tokens",
    prefix: name.replace(/[^a-z0-9]/g, "").slice(0, 3) || "br",
    color: {
      paper: { value: "#F5F5F4", group: "ground", use: "canvas on light" },
      sheet: { value: "#FFFFFF", group: "ground", use: "cards, the page of a document" },
      rule: { value: "#D9D9D6", group: "ground", use: "hairlines and borders" },
      stone: { value: "#5F5F5C", group: "ground", use: "secondary text on light" },
      ink: { value: "#141414", group: "ground", use: "text and mark on light" },
      night: { value: "#141414", group: "ground", use: "canvas on dark" },
      carbon: { value: "#1E1E1E", group: "ground", use: "cards on dark" },
      smoke: { value: "#2E2E2C", group: "ground", use: "hairlines on dark" },
      ash: { value: "#A3A3A0", group: "ground", use: "secondary text on dark" },
      chalk: { value: "#F2F2F0", group: "ground", use: "text and mark on dark" },
      signal: { value: "#2F5BEA", group: "signal", use: "the one accent on light" },
      signalOnDark: { value: "#8EA8FF", group: "signal", use: "the one accent on dark" },
    },
    theme: {
      default: "light",
      light: { bg: "paper", surface: "sheet", border: "rule", text: "ink", textMuted: "stone", accent: "signal", accentInk: "sheet", signal: "signal" },
      dark: { bg: "night", surface: "carbon", border: "smoke", text: "chalk", textMuted: "ash", accent: "signalOnDark", accentInk: "night", signal: "signalOnDark" },
    },
    contrast: [
      { text: "ink", ground: "paper", min: 4.5 },
      { text: "stone", ground: "sheet", min: 4.5 },
      { text: "signal", ground: "paper", min: 4.5 },
      { text: "chalk", ground: "night", min: 4.5 },
      { text: "ash", ground: "night", min: 4.5 },
    ],
    font: { display: "Helvetica", sans: "Helvetica", mono: "Courier" },
    type: {
      display: { font: "display", weight: 700, size: 40, line: 44, track: -0.02 },
      title: { font: "sans", weight: 700, size: 22, line: 28, track: -0.01 },
      lead: { font: "sans", weight: 400, size: 14, line: 21 },
      body: { font: "sans", weight: 400, size: 10.5, line: 15.5 },
      caption: { font: "sans", weight: 400, size: 8.5, line: 12 },
      label: { font: "mono", weight: 400, size: 7.5, line: 10, track: 0.12, case: "upper" },
    },
    grid: { base: 8, columns: 12, gutter: 24 },
    radius: { none: 0, sm: 4, md: 8 },
  });

  for (const code of codes) files[`voice/${code}.json`] = json(placeholderVoice(title));
  files[`logo/${name}-mark.svg`] = MARK("#141414", "#2F5BEA");
  files[`logo/${name}-mark-dark.svg`] = MARK("#F2F2F0", "#8EA8FF");
  files["README.md"] = scaffoldReadme(name, title);

  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return { dir, files: Object.keys(files).sort(), name };
}

const BT = String.fromCharCode(96);
const code = (s) => BT + s + BT;
const fence = BT.repeat(3);

/** The README of a brand source directory; "from" names the kit it was imported from. */
export function scaffoldReadme(name, title, { from = null } = {}) {
  return [
    `# ${title} — brand source`,
    "",
    `The source of the ${title} brand package. ${code("vx brand pack")} compiles this directory into one`,
    `file, ${code(`dist/${name}-<version>.brand`)}, that templates, workspaces and websites read.`,
    ...(from ? ["", `Imported from the brand kit at ${from} with \`vx brand new --from-kit\`. The kit stays the place to change the mark and the manual; import it again after a change, or edit this directory and let it lead from now on.`] : []),
    "",
    "| File | Holds |",
    "|---|---|",
    "| brand.json | identity (name, line, legal name, domain, contact) and the files: fonts, logos, assets, locales, docs |",
    "| tokens.json | colours with their jobs, light and dark themes, contrast pairs, type roles and scale, grid, radius |",
    "| voice/<locale>.json | how the brand writes and what it says: voice rules, rewrites, positioning, taglines, claims, proof points, boilerplate |",
    "| fonts/ logo/ assets/ docs/ | the files brand.json names |",
    "",
    `Every value in the scaffold is a placeholder. ${code("vx brand check")} lists each one (BR-W001) until it is`,
    "replaced; the type is the PDF's built-in Helvetica and Courier (BR-W005) until the brand's own font",
    "files are added.",
    "",
    `${fence}bash`,
    `vx brand check brands/${name}             # schema, files, contrast, fonts, logos, voice`,
    `vx brand preview brands/${name}           # the brand sheet: logos, colour, type, voice, messaging`,
    `vx store brands/${name}                   # pack it into the machine's shared folder, where every project finds it`,
    fence,
    "",
    `A template uses it with ${code(`"brand": "${name}@^0.1"`)} in template.json and reads it as ${code("ctx.brand")}.`,
    "",
  ].join("\n");
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdBrandNew(ctx) {
  const { args, reporter, cwd } = ctx;
  const name = args.positionals[0];
  if (!name) {
    throw new UsageError("vx brand new needs a brand name", {
      hint: "Run `vx brand new acme`, or `vx brand new acme --from-kit ../acme-brand` to import a brand kit.",
    });
  }
  const outDir = path.resolve(cwd, args.values.out ?? "brands");
  const locales = (args.values.locale ?? []).flatMap((l) => String(l).split(",")).map((l) => l.trim()).filter(Boolean);
  for (const code of locales) {
    if (!/^[a-z]{2}(?:-[A-Za-z0-9]+)*$/.test(code)) {
      throw new UsageError(`"${code}" is not a locale code`, { hint: "Use codes like en, de or de-AT: --locale en,de." });
    }
  }
  let result;
  let imported = null;
  if (args.values["from-kit"]) {
    const { importKit } = await import("./kit.mjs");
    const kit = path.resolve(cwd, args.values["from-kit"]);
    imported = await importKit(kit, { name, outDir, locale: locales[0] ?? "en", force: Boolean(args.values.force) });
    result = imported;
  } else {
    result = scaffoldBrand(name, { outDir, locales, force: Boolean(args.values.force) });
  }
  const shown = path.relative(cwd, result.dir) || result.dir;
  if (!reporter.isJson) {
    reporter.info(`${result.name} — ${result.files.length} files at ${shown}${imported ? ` (imported from ${path.relative(cwd, imported.kit) || imported.kit})` : ""}`);
    for (const file of result.files) reporter.step(`  ${file}`);
    for (const note of imported?.notes ?? []) reporter.info(`  note: ${note}`);
    reporter.info("");
    reporter.info(`next: vx brand check ${shown}   then   vx brand preview ${shown}`);
  }
  return {
    exitCode: 0,
    diagnostics: [],
    payload: {
      name: result.name,
      dir: result.dir,
      files: result.files,
      ...(imported ? { kit: imported.kit, notes: imported.notes } : {}),
      next: [`vx brand check ${shown}`, `vx brand preview ${shown}`, `vx store ${shown}`],
    },
  };
}
