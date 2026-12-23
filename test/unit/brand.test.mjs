// Brand packages, piece by piece: colour maths, the SVG reader, the tokens compiler, the kit's
// VOICE.md parser, the static-weight cutter and the runtime a template sees as ctx.brand.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { contrastRatio, parseColor, readableOn, toHex } from "../../src/brand/color.mjs";
import { readSvg, repaint } from "../../src/brand/svg.mjs";
import { compileTokens, diffBrands, isMajorBump, isPlaceholder } from "../../src/brand/model.mjs";
import { colourNotes, parseVoiceMarkdown } from "../../src/brand/kit.mjs";
import { cutInstance, locationFor, weightsFor } from "../../src/brand/instance.mjs";
import { inspectFont, loadFontkit } from "../../src/brand/fonts.mjs";
import { brandLocale, textStyle } from "../../src/brand/runtime.mjs";
import { parseBrandRef } from "../../src/brand/resolve.mjs";
import { explain, normaliseCode } from "../../src/core/explain.mjs";

const FIXTURES = fileURLToPath(new URL("../fixtures/brand/", import.meta.url));
const FONT = path.join(FIXTURES, "fonts", "InterVariable-subset.ttf");
const KIT = path.join(FIXTURES, "kit");

test("colour: every notation parses, hex comes out upper-case, contrast is WCAG's", () => {
  assert.deepEqual(parseColor("#fff"), { r: 255, g: 255, b: 255, a: 1 });
  assert.equal(toHex(parseColor("rgb(15, 92, 99)")), "#0F5C63");
  assert.equal(toHex(parseColor("hsl(0, 100%, 50%)")), "#FF0000");
  assert.equal(parseColor("not a colour"), null);
  assert.equal(contrastRatio("#000000", "#FFFFFF"), 21);
  assert.equal(contrastRatio("#FFFFFF", "#FFFFFF"), 1);
  // #767676 is the lightest grey that passes 4.5:1 on white.
  assert.ok(contrastRatio("#767676", "#FFFFFF") >= 4.5);
  assert.ok(contrastRatio("#777777", "#FFFFFF") < 4.5);
  assert.equal(readableOn("#0E1716"), "#FFFFFF");
  assert.equal(readableOn("#F6F4EF"), "#111111");
});

test("svg: a lockup with <use>, CSS classes and transforms reads as drawable shapes", () => {
  const read = readSvg(readFileSync(path.join(KIT, "logo", "harbor-lockup.svg"), "utf8"));
  assert.equal(read.ok, true, read.problems.join("; "));
  assert.equal(read.viewBox[3], 48);
  assert.ok(read.colors.includes("#16201F"), "the class fill reaches the wordmark");
  assert.ok(read.colors.includes("#6FC7C9"), "the <use>d mark keeps its own fills");
});

test("svg: text, images and scripts are refused by name; currentColor takes the paint it is given", () => {
  const refused = readSvg('<svg viewBox="0 0 10 10"><text>Hi</text><image href="x.png"/><rect width="5" height="5"/></svg>');
  assert.equal(refused.ok, false);
  assert.match(refused.problems.join(" "), /live text/);
  assert.match(refused.problems.join(" "), /raster/);
  const scripted = readSvg('<svg viewBox="0 0 10 10"><script>alert(1)</script><rect width="5" height="5"/></svg>');
  assert.equal(scripted.ok, false, "a logo carries no script");
  const current = readSvg(readFileSync(path.join(KIT, "logo", "harbor-mark-current.svg"), "utf8"));
  assert.equal(current.ok, true);
  const painted = JSON.stringify(repaint(current.tree, { current: "#123456" }));
  assert.match(painted, /#123456/);
  assert.doesNotMatch(painted, /currentColor/);
});

test("tokens: colour names and literals resolve; theme pairs are implied; failures are coded", () => {
  const tokens = {
    color: { paper: "#FFFFFF", ink: "#111111", haze: { value: "#EEEEEE", group: "ground", use: "too light for text" } },
    theme: { default: "light", light: { bg: "paper", text: "ink", textMuted: "#555555", accent: "ink", accentInk: "paper" } },
    contrast: [{ text: "haze", ground: "paper", min: 4.5 }, ["ink", "#FAFAFA", 7], ["light.textMuted", "light.bg"]],
    font: { sans: "Helvetica" },
    type: { body: { weight: 400, size: 10, line: 15 } },
  };
  const { tokens: out, diagnostics } = compileTokens(tokens);
  assert.equal(out.theme.light.accentInk, "#FFFFFF");
  assert.equal(out.color.haze.use, "too light for text");
  assert.equal(out.type.body.family, "Helvetica", "a style without a role takes sans");
  const pairs = out.contrast.map((p) => p.text + " on " + p.ground);
  assert.ok(pairs.includes("light.text on light.bg"), "text on bg is implied by the theme");
  assert.ok(pairs.includes("light.textMuted on light.bg"), "a declared pair may name theme roles");
  assert.equal(pairs.filter((p) => p.startsWith("light.textMuted")).length, 1, "the implied twin is measured once");
  const failing = diagnostics.filter((d) => d.code === "BR-E004");
  assert.equal(failing.length, 1);
  assert.match(failing[0].message, /haze/);
  assert.equal(diagnostics.length, 1);

  const broken = compileTokens({ color: { a: "#000000" }, theme: { light: { bg: "nope", text: "a", accent: "a" } }, font: {} });
  assert.ok(broken.diagnostics.some((d) => d.code === "BR-E003" && /nope/.test(d.message)));
});

test("semver: removing what a template reads is major, adding is minor", () => {
  const before = { tokens: { color: { a: { value: "#000000" }, b: { value: "#FFFFFF" } }, theme: {}, type: {}, font: {} }, logos: [], assets: [], locales: [{ code: "en" }] };
  const removed = { ...before, tokens: { ...before.tokens, color: { a: { value: "#000000" } } } };
  const added = { ...before, locales: [{ code: "en" }, { code: "de" }] };
  assert.equal(diffBrands(before, removed).kind, "major");
  assert.deepEqual(diffBrands(before, removed).removed, ['colour "b"']);
  assert.equal(diffBrands(before, added).kind, "minor");
  assert.equal(diffBrands(before, before).kind, "patch");
  assert.equal(isMajorBump("1.4.0", "2.0.0"), true);
  assert.equal(isMajorBump("1.4.0", "1.5.0"), false);
  assert.equal(isMajorBump("0.3.0", "0.4.0"), true, "below 1.0.0 a minor bump is the breaking one");
});

test("placeholders: the scaffold's and the skill's markers, not the brand's own copy", () => {
  assert.equal(isPlaceholder("[The voice in one line.]"), true);
  assert.equal(isPlaceholder("TODO: write this"), true);
  assert.equal(isPlaceholder("Lorem ipsum dolor"), true);
  assert.equal(isPlaceholder("Books that close on the day the ship sails."), false);
  assert.equal(isPlaceholder("TODOS los barcos"), false, "a word that merely starts with TODO is copy");
});

test("kit: VOICE.md becomes a voice file — rules, rewrites, taglines, claims, proof", () => {
  const { voice, messaging } = parseVoiceMarkdown(readFileSync(path.join(KIT, "VOICE.md"), "utf8"));
  assert.match(voice.summary, /^Plain numbers/);
  assert.match(voice.model, /port agent's bookkeeper/);
  assert.equal(voice.traits.length, 3);
  assert.match(voice.reader, /^Our reader runs the money side/);
  assert.equal(voice.examples.length, 2);
  assert.deepEqual(voice.rules.map((r) => r.rule), ["The number comes first.", "Name the source.", "Say what is open.", "Stay calm."]);
  assert.equal(voice.rewrites.length, 5);
  assert.equal(voice.rewrites.find((r) => r.moment === "Port fees").not, "Fees | charges", "an escaped pipe stays in its cell");
  assert.ok(voice.say.includes("port dues"));
  assert.ok(voice.avoid.includes("seamless"));
  assert.equal(voice.mechanics.theName, 'Harbor Ledger in running text, never "HarborLedger" or "HL".');
  assert.match(messaging.positioning, /^For small shipping firms/);
  assert.match(messaging.reasonToBelieve, /port agents/);
  assert.match(messaging.enemy, /quarter-end pile/);
  assert.deepEqual(messaging.taglines.map((t) => t.role), ["Brand line", "Product claim", "Short call to action"]);
  assert.deepEqual(messaging.ctas, ["Book a 20-minute walkthrough"]);
  assert.deepEqual(messaging.audiences.map((a) => a.name), ["Owners of two to ten vessels", "Port agents"]);
  assert.equal(messaging.audiences[1].line, "My clients need clean statements.");
  assert.equal(messaging.claims.length, 2);
  assert.deepEqual(messaging.proofPoints.map((p) => p.status), ["confirmed", "target", "unconfirmed"]);
  assert.equal(messaging.proofPoints[1].source, "Client list, Q1 2027");
});

test("kit: tokens.js comments give each colour its group and its job", () => {
  const notes = colourNotes(readFileSync(path.join(KIT, "tokens.js"), "utf8"));
  assert.deepEqual(notes.paper, { group: "ground", use: "canvas" });
  assert.equal(notes.tide.group, "signal");
  assert.equal(notes.success.group, "status");
  assert.equal(notes.success.use, null, "two colours on one line share no comment");
});

test("fonts: a variable face is cut into static weights that print as they are named", async () => {
  const before = await inspectFont(FONT);
  assert.deepEqual([...before.variable].sort(), ["opsz", "wght"]);
  const regular = await cutInstance(FONT, { weight: 400 });
  const bold = await cutInstance(FONT, { weight: 700 });
  const fontkit = await loadFontkit();
  const r = fontkit.create(regular.bytes);
  const b = fontkit.create(bold.bytes);
  assert.equal(Object.keys(b.variationAxes ?? {}).length, 0, "the cut is static");
  assert.equal(b.familyName, "Inter");
  assert.equal(b["OS/2"].usWeightClass, 700);
  assert.equal(b.numGlyphs, r.numGlyphs, "glyph ids do not move");
  const width = (font) => font.layout("Harbor").advanceWidth;
  assert.ok(width(b) > width(r), "bold sets wider than regular");
  assert.ok(b.glyphsForString("ä")[0].path.commands.length > 0, "outlines survive the cut");
  const after = await inspectFont(regular.bytes);
  assert.equal(after.variable.length, 0);
});

test("fonts: an instance sets wght, keeps width at normal and leaves other axes at their default", () => {
  const axes = { wght: { min: 100, max: 900, default: 400 }, wdth: { min: 75, max: 125, default: 75 }, opsz: { min: 14, max: 32, default: 14 } };
  assert.deepEqual(locationFor(axes, 700), { wght: 700, wdth: 100, opsz: 14 });
  assert.equal(locationFor(axes, 1000).wght, 900, "clamped to the axis");
});

test("fonts: the weights to cut are the type styles' weights plus 400 and 700", () => {
  const tokens = { font: { display: "Inter", mono: "Plex" }, type: { hero: { font: "display", weight: 300, size: 40 }, label: { font: "mono", weight: 500, size: 8 } } };
  assert.deepEqual(weightsFor("Inter", tokens), [300, 400, 700]);
  assert.deepEqual(weightsFor("Plex", tokens), [400, 500, 700]);
});

test("runtime: a type style becomes a react-pdf style; a locale falls back to its language, then the default", () => {
  assert.deepEqual(textStyle({ family: "Inter", weight: 600, size: 20, line: 26, track: -0.02, case: "upper" }), {
    fontFamily: "Inter", fontWeight: 600, fontSize: 20, lineHeight: 1.3, letterSpacing: -0.4, textTransform: "uppercase",
  });
  assert.equal(textStyle({ family: "Inter", size: 10 }, { scale: 1.5 }).fontSize, 15);
  const manifest = { locales: [{ code: "en", default: true }, { code: "de" }] };
  assert.equal(brandLocale(manifest, "de-AT"), "de");
  assert.equal(brandLocale(manifest, "fr"), "en");
  assert.equal(brandLocale(manifest, null), "en");
});

test("references: name@range, bare names, files and directories", () => {
  assert.deepEqual(parseBrandRef("acme@^1"), { kind: "name", ref: "acme@^1", name: "acme", range: "^1" });
  assert.equal(parseBrandRef("acme").range, "*");
  assert.equal(parseBrandRef("dist/acme-1.0.0.brand").kind, "file");
  assert.equal(parseBrandRef("./brands/acme").kind, "dir");
  assert.throws(() => parseBrandRef("Acme Corp"), /is not <name>@<range>/);
  assert.throws(() => parseBrandRef("acme@banana"), /not a semver range/);
});

test("explain: brand codes normalise and know their strict promotion", () => {
  assert.equal(normaliseCode("br-w2"), "BR-W002");
  assert.equal(normaliseCode("BR-E010"), "BR-E010");
  assert.equal(normaliseCode("e3"), "LM-E003", "no prefix is still a template code");
  assert.equal(explain("BR-W001").strictPromoted, true);
  assert.equal(explain("BR-W002").strictPromoted, false);
  assert.match(explain("br-e4").triggers, /contrast/i);
});
