// Help is the product surface an agent reads before it ever runs a command, so it is
// generated from the same table the parser uses: a flag that exists is a flag that is
// documented, and `--json` hands the whole description over machine-readably.
import fs from "node:fs";
import process from "node:process";

import { writeJsonDocument } from "../core/output.mjs";
import { COMMANDS, FAMILIES, GLOBAL_FLAGS, commandPath, familyCommands } from "./registry.mjs";

/**
 * The wordmark, copied from brand/logo.mjs, which is the source of truth. It is copied
 * rather than imported because brand/ is not part of the published package.
 */
export const ASCII_LOGO = `██╗   ██╗███████╗██████╗ ██╗     ███████╗██╗██╗  ██╗███╗   ██╗██╗██╗  ██╗
██║   ██║██╔════╝██╔══██╗██║     ██╔════╝██║██║  ██║████╗  ██║██║╚██╗██╔╝
██║   ██║█████╗  ██████╔╝██║     █████╗  ██║███████║██╔██╗ ██║██║ ╚███╔╝
╚██╗ ██╔╝██╔══╝  ██╔══██╗██║     ██╔══╝  ██║██╔══██║██║╚██╗██║██║ ██╔██╗
 ╚████╔╝ ███████╗██║  ██║███████╗███████╗██║██║  ██║██║ ╚████║██║██╔╝ ██╗
  ╚═══╝  ╚══════╝╚═╝  ╚═╝╚══════╝╚══════╝╚═╝╚═╝  ╚═╝╚═╝  ╚═══╝╚═╝╚═╝  ╚═╝`;

export const TAGLINE = "Lead magnets, rendered.";

const WIDTH = 96;

let cachedVersion = null;

/** The engine's own version, read from its package.json. */
export function engineVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    const file = new URL("../../package.json", import.meta.url);
    cachedVersion = JSON.parse(fs.readFileSync(file, "utf8")).version ?? "0.0.0";
  } catch {
    cachedVersion = "0.0.0";
  }
  return cachedVersion;
}

function wrap(text, width) {
  const lines = [];
  let line = "";
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (line === "") line = word;
    else if (line.length + 1 + word.length <= width) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line !== "") lines.push(line);
  return lines;
}

/** Two columns, the right one wrapped under a fixed gutter. */
function columns(rows, indent = "  ") {
  if (rows.length === 0) return [];
  const gutter = Math.min(28, Math.max(12, ...rows.map(([left]) => left.length + 2)));
  const out = [];
  for (const [left, right] of rows) {
    const wrapped = wrap(right ?? "", WIDTH - indent.length - gutter);
    if (left.length > gutter - 2) {
      out.push(indent + left);
      for (const piece of wrapped) out.push(indent + " ".repeat(gutter) + piece);
      continue;
    }
    out.push(indent + left.padEnd(gutter) + (wrapped[0] ?? ""));
    for (const piece of wrapped.slice(1)) out.push(indent + " ".repeat(gutter) + piece);
  }
  return out;
}

function flagForm(name, spec) {
  const lead = spec.short ? `-${spec.short}, ` : "    ";
  const value = spec.type === "boolean" ? "" : ` ${spec.placeholder ?? "<value>"}`;
  return `${lead}${spec.label ?? `--${name}`}${value}`;
}

function flagDescribe(spec) {
  const parts = [spec.describe];
  if (spec.choices) parts.push(`One of: ${spec.choices.join(", ")}.`);
  if (spec.default !== undefined && spec.type !== "boolean") parts.push(`Default: ${spec.default}.`);
  return parts.join(" ");
}

function positionalForm(spec) {
  const base = `${spec.placeholder ?? `<${spec.name}>`}${spec.variadic ? "..." : ""}`;
  return spec.required ? base : `[${base}]`;
}

function section(title, lines) {
  return lines.length ? [title, ...lines, ""] : [];
}

function globalRows() {
  return Object.entries(GLOBAL_FLAGS).map(([name, spec]) => [flagForm(name, spec), flagDescribe(spec)]);
}

/** `vx --help`: who this is and where to go next. */
export function rootHelp() {
  const families = FAMILIES.map((family) => [family.name, family.summary]);
  const top = familyCommands(null).map((command) => [command.name, command.summary]);
  return [
    ASCII_LOGO,
    "",
    `${TAGLINE}  v${engineVersion()}`,
    "",
    "Usage",
    "  vx <family> <command> [options]",
    "  vx list | store | doctor | update",
    "",
    ...section("Families", columns(families)),
    ...section("Commands", columns(top)),
    ...section("Global options", columns(globalRows())),
    "Start with `vx lm --help`, or `vx doctor` if something looks wrong.",
    "",
  ].join("\n");
}

/** `vx lm --help`: the family's commands, one line each. */
export function familyHelp(family) {
  const commands = familyCommands(family.name).map((command) => [command.name, command.summary]);
  return [
    `vx ${family.name} - ${family.summary}`,
    "",
    ...wrap(family.description ?? "", WIDTH - 2).map((line) => `  ${line}`),
    "",
    "Usage",
    `  vx ${family.name} <command> [options]`,
    "",
    ...section("Commands", columns(commands)),
    ...section("Global options", columns(globalRows())),
    `Run \`vx ${family.name} <command> --help\` for one command, and add --json to read it as data.`,
    "",
  ].join("\n");
}

/** `vx lm build --help`: usage, prose, arguments, flags, examples. */
export function commandHelp(command) {
  const path = commandPath(command);
  const args = (command.positionals ?? []).map((spec) => [positionalForm(spec), spec.describe]);
  const flags = Object.entries(command.flags ?? {}).map(([name, spec]) => [
    flagForm(name, spec),
    flagDescribe(spec),
  ]);
  const examples = (command.examples ?? []).map((line) => `  ${line}`);
  return [
    `vx ${path} - ${command.summary}`,
    "",
    ...wrap(command.description ?? "", WIDTH - 2).map((line) => `  ${line}`),
    "",
    "Usage",
    `  ${command.usage}`,
    "",
    ...section("Arguments", columns(args)),
    ...section("Options", columns(flags)),
    ...section("Global options", columns(globalRows())),
    ...section("Examples", examples),
  ]
    .join("\n")
    .replace(/\n+$/, "\n");
}

function flagPayload(name, spec, global) {
  return {
    name,
    flag: spec.label ?? `--${name}`,
    short: spec.short ?? null,
    type: spec.type,
    placeholder: spec.type === "boolean" ? null : spec.placeholder ?? "<value>",
    values: spec.choices ?? null,
    default: spec.default ?? null,
    repeatable: spec.type === "list",
    arity: spec.arity ?? 1,
    describe: flagDescribe(spec),
    global,
  };
}

function commandPayload(command) {
  return {
    name: commandPath(command),
    family: command.family,
    summary: command.summary,
    description: command.description ?? null,
    usage: command.usage,
    positionals: (command.positionals ?? []).map((spec) => ({
      name: spec.name,
      required: Boolean(spec.required),
      variadic: Boolean(spec.variadic),
      describe: spec.describe,
    })),
    flags: [
      ...Object.entries(command.flags ?? {}).map(([name, spec]) => flagPayload(name, spec, false)),
      ...Object.entries(GLOBAL_FLAGS).map(([name, spec]) => flagPayload(name, spec, true)),
    ],
    examples: command.examples ?? [],
  };
}

/** The machine-readable form of any help target. This is how an agent learns the CLI. */
export function helpPayload(target) {
  if (target.kind === "command") return commandPayload(target.command);
  if (target.kind === "family") {
    const family = target.family;
    return {
      name: family.name,
      summary: family.summary,
      description: family.description ?? null,
      usage: `vx ${family.name} <command> [options]`,
      commands: familyCommands(family.name).map(commandPayload),
      exitCodes: EXIT_CODES,
    };
  }
  return {
    name: "vx",
    version: engineVersion(),
    tagline: TAGLINE,
    usage: "vx <family> <command> [options]",
    families: FAMILIES.map((family) => ({
      name: family.name,
      summary: family.summary,
      description: family.description ?? null,
      commands: familyCommands(family.name).map((command) => commandPath(command)),
    })),
    commands: COMMANDS.map(commandPayload),
    globalFlags: Object.entries(GLOBAL_FLAGS).map(([name, spec]) => flagPayload(name, spec, true)),
    exitCodes: EXIT_CODES,
  };
}

const EXIT_CODES = {
  0: "success",
  1: "validation or build error",
  2: "usage error",
  3: "environment error",
};

function targetName(target) {
  if (target.kind === "command") return commandPath(target.command);
  if (target.kind === "family") return target.family.name;
  return "vx";
}

/**
 * Help always goes to stdout and always exits 0. Under --json it is one envelope carrying the
 * machine-readable description, so `vx lm --help --json` is a discovery call.
 */
export function printHelp(target, { json = false, stdout = process.stdout } = {}) {
  if (json) {
    writeJsonDocument(stdout, {
      schemaVersion: 1,
      command: `${targetName(target)} --help`,
      ok: true,
      exitCode: 0,
      help: helpPayload(target),
      diagnostics: [],
    });
    return 0;
  }
  if (target.kind === "command") stdout.write(commandHelp(target.command));
  else if (target.kind === "family") stdout.write(familyHelp(target.family));
  else stdout.write(rootHelp());
  return 0;
}
