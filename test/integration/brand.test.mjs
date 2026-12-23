// Brand packages end to end, through the real binary: a brand-identity kit becomes a brand
// source, the source a .brand file, the file an installed brand that inspect, export and preview
// read, and a template that names it prints in its colours and faces. The machine's brand store
// is a temporary directory (VX_BRAND_HOME), so nothing outside the test is read or written.

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const VX = path.join(REPO, "bin", "vx.mjs");
const FIXTURES = path.join(REPO, "test", "fixtures", "brand");

let tmp;
let env;

async function runRaw(args, { cwd = tmp, timeout = 240_000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [VX, ...args], { cwd, env, timeout, maxBuffer: 64 * 1024 * 1024 });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    if (typeof err.code !== "number") throw err;
    return { exitCode: err.code, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

async function runVx(args, opts) {
  const { exitCode, stdout, stderr } = await runRaw([...args, "--json"], opts);
  return { exitCode, json: JSON.parse(stdout), stderr };
}

const codes = (json) => [...(json.diagnostics ?? []).map((d) => d.code), json.error?.code].filter(Boolean);
const sha = async (file) => createHash("sha256").update(await readFile(file)).digest("hex");

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "vx-it-brand-"));
  env = { ...process.env, VX_BRAND_HOME: path.join(tmp, "store"), NO_COLOR: "1" };
  // The kit as the brand-identity skill leaves it: tokens.js, VOICE.md, logo/, fonts/.
  await cp(path.join(FIXTURES, "kit"), path.join(tmp, "kit"), { recursive: true });
  await cp(path.join(FIXTURES, "fonts"), path.join(tmp, "kit", "fonts"), { recursive: true });
});

after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

test("a kit imports into a brand source that checks clean, with its variable face cut into weights", async () => {
  const made = await runVx(["brand", "new", "harbor", "--from-kit", "kit"]);
  assert.equal(made.exitCode, 0, made.stderr);
  assert.ok(made.json.files.includes("voice/en.json"));
  assert.ok(made.json.files.includes("fonts/Inter-600.ttf"), "the display weight is cut from the variable file");
  const brandJson = JSON.parse(await readFile(path.join(tmp, "brands", "harbor", "brand.json"), "utf8"));
  assert.equal(brandJson.version, "1.2.0", "the kit's 1.2 is a semver version");
  assert.ok(brandJson.fonts.every((f) => f.weight !== "100 900"), "brand.json lists static faces only");

  const checked = await runVx(["brand", "check", "brands/harbor"]);
  assert.equal(checked.exitCode, 0);
  assert.equal(checked.json.errors, 0);
  assert.equal(checked.json.warnings, 0, JSON.stringify(checked.json.diagnostics));
  assert.equal(checked.json.displayName, "Harbor Ledger");
  assert.deepEqual(checked.json.themes, ["light", "dark"]);
  assert.equal(checked.json.contrast.failing, 0);
  assert.equal(checked.json.logos, 6);
});

test("pack is deterministic, install puts the file in the store, list and inspect find it there", async () => {
  const one = await runVx(["brand", "pack", "brands/harbor", "--out", "a", "--deterministic"]);
  const two = await runVx(["brand", "pack", "brands/harbor", "--out", "b", "--deterministic"]);
  assert.equal(one.exitCode, 0);
  assert.equal(path.basename(one.json.file), "harbor-1.2.0.brand");
  assert.equal(await sha(one.json.file), await sha(two.json.file));

  const installed = await runVx(["brand", "install", one.json.file]);
  assert.equal(installed.exitCode, 0);
  assert.equal(installed.json.installed[0].status, "installed");
  const again = await runVx(["brand", "install", one.json.file]);
  assert.equal(again.json.installed[0].status, "unchanged");

  const listed = await runVx(["brand", "list"]);
  const stored = listed.json.brands.find((b) => b.origin === "store");
  assert.equal(stored?.name, "harbor");
  assert.equal(stored?.version, "1.2.0");

  const inspected = await runVx(["brand", "inspect", "harbor@^1"]);
  assert.equal(inspected.exitCode, 0);
  assert.equal(inspected.json.origin, "store");
  assert.equal(inspected.json.brand.tokens.color.tide.value, "#0F5C63");
  assert.equal(inspected.json.brand.tokens.theme.dark.accent, "#6FC7C9");
  assert.deepEqual(inspected.json.brand.voice.en.messaging.ctas, ["Book a 20-minute walkthrough"]);

  // --get prints one value for a shell or an agent, nothing else on stdout.
  const line = await runRaw(["brand", "inspect", "harbor@^1", "--get", "voice.en.messaging.taglines.0.text"]);
  assert.equal(line.exitCode, 0);
  assert.equal(line.stdout, "Books that close on the day the ship sails.\n");

  const missing = await runVx(["brand", "inspect", "harbor@^2"]);
  assert.equal(missing.exitCode, 1);
  assert.deepEqual(codes(missing.json), ["BR-E010"]);
  assert.match(missing.json.error.message, /store/);
});

test("export writes CSS custom properties, the compiled JSON, fonts and logos for a website", async () => {
  const out = await runVx(["brand", "export", "harbor@^1", "--out", "site"]);
  assert.equal(out.exitCode, 0);
  for (const f of ["tokens.css", "tokens.json", "brand.json", "BRAND.md", "fonts/Inter-400.ttf", "logo/harbor-lockup.svg"]) {
    assert.ok(out.json.written.includes(f), f);
  }
  const css = await readFile(path.join(tmp, "site", "tokens.css"), "utf8");
  assert.match(css, /--hl-color-tide: #0F5C63;/);
  assert.match(css, /--hl-color-tide-on-dark: #6FC7C9;/);
  assert.match(css, /\[data-theme="dark"\]/);
  assert.match(css, /prefers-color-scheme: dark/);
  assert.match(css, /src: url\("\.\/fonts\/Inter-600\.ttf"\)/);

  const refused = await runVx(["brand", "export", "harbor@^1", "--out", "site"]);
  assert.notEqual(refused.exitCode, 0, "a second export into a filled directory needs --force");
  const forced = await runVx(["brand", "export", "harbor@^1", "--out", "site", "--force", "--only", "css"]);
  assert.equal(forced.exitCode, 0);
  assert.deepEqual(forced.json.written, ["tokens.css"]);
});

test("preview renders the brand sheet: a PDF, a PNG per page and a contact sheet", async () => {
  const shown = await runVx(["brand", "preview", "brands/harbor", "--out", "preview", "--dpi", "40"]);
  assert.equal(shown.exitCode, 0, shown.stderr);
  assert.ok(shown.json.pages >= 8, "cover, logos, colour, themes, type, voice twice, messaging twice");
  assert.equal(shown.json.png.length, shown.json.pages);
  assert.ok((await stat(shown.json.pdf)).size > 10_000);
  assert.ok((await stat(shown.json.sheet)).size > 1_000);
});

test("a contrast pair below its minimum fails the check with BR-E004", async () => {
  await cp(path.join(tmp, "brands", "harbor"), path.join(tmp, "brands", "faded"), { recursive: true });
  const tokensFile = path.join(tmp, "brands", "faded", "tokens.json");
  const tokens = JSON.parse(await readFile(tokensFile, "utf8"));
  tokens.color.stone.value = "#C8C8C8";
  await writeFile(tokensFile, JSON.stringify(tokens, null, 2));
  const checked = await runVx(["brand", "check", "brands/faded"]);
  assert.equal(checked.exitCode, 1);
  assert.ok(codes(checked.json).includes("BR-E004"));
  const pointer = checked.json.diagnostics.find((d) => d.code === "BR-E004");
  assert.match(pointer.message, /#C8C8C8/);
});

test("removing a theme role without a major bump refuses to pack (BR-E009) unless allowed", async () => {
  await cp(path.join(tmp, "brands", "harbor"), path.join(tmp, "brands", "next"), { recursive: true });
  const dir = path.join(tmp, "brands", "next");
  const tokens = JSON.parse(await readFile(path.join(dir, "tokens.json"), "utf8"));
  delete tokens.theme.light.raised;
  await writeFile(path.join(dir, "tokens.json"), JSON.stringify(tokens, null, 2));
  const manifest = JSON.parse(await readFile(path.join(dir, "brand.json"), "utf8"));
  manifest.version = "1.3.0";
  await writeFile(path.join(dir, "brand.json"), JSON.stringify(manifest, null, 2));

  const refused = await runVx(["brand", "pack", "brands/next", "--out", "a"]);
  assert.equal(refused.exitCode, 1);
  assert.deepEqual(codes(refused.json), ["BR-E009"]);
  const allowed = await runVx(["brand", "pack", "brands/next", "--out", "a", "--allow-breaking"]);
  assert.equal(allowed.exitCode, 0);
  assert.deepEqual(allowed.json.changes.removed, ['theme role "light.raised"']);
});

test("a scaffolded brand checks with placeholder warnings and fails --strict on them", async () => {
  const made = await runVx(["brand", "new", "acme", "--locale", "en,de"]);
  assert.equal(made.exitCode, 0);
  const checked = await runVx(["brand", "check", "brands/acme"]);
  assert.equal(checked.exitCode, 0);
  assert.equal(checked.json.errors, 0);
  assert.ok(codes(checked.json).includes("BR-W001"));
  const strict = await runVx(["brand", "check", "brands/acme", "--strict"]);
  assert.equal(strict.exitCode, 1);
});

test("a template that names the brand embeds it at pack time and prints with ctx.brand", async () => {
  const made = await runVx(["lm", "template", "new", "harbor/guide", "--brand", "harbor@^1"]);
  assert.equal(made.exitCode, 0, made.stderr);
  const template = JSON.parse(await readFile(path.join(tmp, "templates", "harbor", "guide", "template.json"), "utf8"));
  assert.equal(template.brand, "harbor@^1");

  const packed = await runVx(["lm", "pack", "templates/harbor/guide", "--out", "lm", "--deterministic", "--skip-presets"]);
  assert.equal(packed.exitCode, 0, JSON.stringify(packed.json.diagnostics ?? packed.json.error));
  const inspected = await runVx(["lm", "inspect", packed.json.file]);
  assert.deepEqual(
    { name: inspected.json.brand.name, version: inspected.json.brand.version, root: inspected.json.brand.root },
    { name: "harbor", version: "1.2.0", root: "_brand" },
  );

  const ws = path.join(tmp, "ws");
  assert.equal((await runVx(["lm", "init", ws, "--template", packed.json.file])).exitCode, 0);
  assert.equal((await runVx(["lm", "new", "proof", "--from-preset", "starter"], { cwd: ws })).exitCode, 0);
  // The store is gone by now: a packed template carries its brand and needs nothing else.
  await rm(path.join(tmp, "store"), { recursive: true, force: true });
  const built = await runVx(["lm", "build", "proof"], { cwd: ws });
  assert.equal(built.exitCode, 0, JSON.stringify(built.json.diagnostics ?? built.json.error));
  const pdf = (await readFile(path.join(ws, "out", "proof.pdf"))).toString("latin1");
  assert.match(pdf, /\/BaseFont \/[A-Z]{6}\+Inter/, "the brand's own face is embedded");
});
