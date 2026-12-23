// `vx lm explain <code>`: the long form of one diagnostic — what trips it, what the engine
// checks, what fixes it — so an agent never reads src/ to understand a code. Needs no
// workspace and no package: the catalogue and the explanations are the engine's own.

import { UsageError } from "../core/errors.mjs";
import { CATALOGUE } from "../core/diagnostics.mjs";
import { EXPLANATIONS, explain, listCodes, normaliseCode } from "../core/explain.mjs";
import { editDistance } from "./args.mjs";

/** The catalogue codes nearest to what was typed, closest first, ties in catalogue order. */
export function nearestCodes(input, limit = 3) {
  const typed = String(input ?? "").trim().toUpperCase().replace(/^(?:LM|BR)-/, "");
  const guess = normaliseCode(input);
  const scored = Object.keys(CATALOGUE).map((code, index) => {
    const bare = code.replace(/^(?:LM|BR)-/, "");
    const distance = Math.min(
      editDistance(typed, bare),
      guess ? editDistance(guess, code) : Number.POSITIVE_INFINITY,
    );
    return { code, distance, index };
  });
  scored.sort((a, b) => a.distance - b.distance || a.index - b.index);
  return scored.slice(0, limit).map((s) => s.code);
}

function wrap(text, width, indent) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    if (line !== "" && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  if (line !== "") lines.push(line);
  return lines.map((l) => `${indent}${l}`);
}

function printOne(reporter, item) {
  const { colour } = reporter;
  const severity = item.strictPromoted ? `${item.severity} (error under --strict)` : item.severity;
  reporter.info(`${colour.bold(item.code)}  ${severity}  ${item.title}`);
  const paragraph = (heading, text) => {
    reporter.info("");
    reporter.info(colour.dim(heading));
    if (text) for (const line of wrap(text, 96, "  ")) reporter.info(line);
    else reporter.info("  (not written yet — the catalogue hint below is all there is)");
  };
  paragraph("what triggers it", item.triggers);
  paragraph("what the engine checks", item.checks);
  paragraph("what fixes it", item.fix);
  reporter.info("");
  reporter.info(colour.dim("catalogue hint"));
  for (const line of wrap(item.hint, 96, "  ")) reporter.info(line);
}

function printAll(reporter, codes) {
  reporter.table(
    codes.map((c) => ({
      code: c.code,
      severity: c.strictPromoted ? `${c.severity} (error under --strict)` : c.severity,
      title: c.title,
    })),
    [
      { key: "code", label: "code" },
      { key: "severity", label: "severity" },
      { key: "title", label: "what it means" },
    ],
  );
  reporter.info("");
  reporter.info("`vx lm explain <code>` prints what triggers one, what the engine checks, and what fixes it. `e003`, `3` and `LM-E003` all name the same code.");
}

/** @param {{ args: { values: object, positionals: string[] }, reporter: object }} ctx */
export async function cmdExplain(ctx) {
  const { reporter } = ctx;
  const wanted = ctx.args.positionals[0] ?? null;

  if (wanted === null) {
    const codes = listCodes();
    return {
      exitCode: 0,
      payload: {
        codes,
        humanSummary: () => printAll(reporter, codes),
      },
    };
  }

  const item = explain(wanted);
  if (item === null) {
    const near = nearestCodes(wanted);
    throw new UsageError(`unknown diagnostic code "${wanted}"`, {
      hint: `Nearest codes: ${near.join(", ")}. \`vx lm explain\` with no argument lists every code.`,
    });
  }
  if (!Object.hasOwn(EXPLANATIONS, item.code)) {
    reporter.warn(`${item.code} is catalogued but has no long-form explanation yet; only the hint is shown`);
  }
  return {
    exitCode: 0,
    payload: {
      ...item,
      humanSummary: () => printOne(reporter, item),
    },
  };
}
