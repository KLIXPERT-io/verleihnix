// JSON I/O with a parse error an author can act on: file, line, column.

import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import { CheckError } from "./errors.mjs";
import { atomicWrite } from "./fsx.mjs";

const POSITION = /at position (\d+)/;
const LINE_COLUMN = /line (\d+) column (\d+)/;

function locate(text, error) {
  const byLine = LINE_COLUMN.exec(error.message);
  if (byLine) return { line: Number(byLine[1]), column: Number(byLine[2]) };
  const byPosition = POSITION.exec(error.message);
  if (!byPosition) return { line: 1, column: 1 };
  const at = Math.min(Number(byPosition[1]), text.length);
  const before = text.slice(0, at);
  const line = before.split("\n").length;
  const column = at - (before.lastIndexOf("\n") + 1) + 1;
  return { line, column };
}

/** V8 keeps the interesting part of its message after the position clause. */
function reason(message) {
  return message.replace(/^JSON\.parse: /, "").replace(/\s*(in JSON )?at position \d+.*$/, "").trim() || "invalid JSON";
}

export function parseJson(text, file) {
  try {
    return JSON.parse(text);
  } catch (error) {
    const { line, column } = locate(text, error);
    throw new CheckError(`${file}:${line}:${column}: ${reason(error.message)}`, {
      code: "LM-E002",
      path: file,
      hint: "Fix the JSON syntax at that line and column — a trailing comma, an unquoted key, or a missing bracket — then run the command again.",
      cause: error,
    });
  }
}

export async function readJson(file) {
  return parseJson(await fs.readFile(file, "utf8"), file);
}

export function readJsonSync(file) {
  return parseJson(readFileSync(file, "utf8"), file);
}

/** undefined when the file is absent; a parse error is still an error. */
export async function readJsonIfExists(file) {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return undefined;
    throw error;
  }
  return parseJson(text, file);
}

export function readJsonIfExistsSync(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return undefined;
    throw error;
  }
  return parseJson(text, file);
}

export function stringifyJson(obj, { indent = 2 } = {}) {
  return JSON.stringify(obj, null, indent) + "\n";
}

export async function writeJson(file, obj, { indent = 2 } = {}) {
  await atomicWrite(file, stringifyJson(obj, { indent }));
  return file;
}
