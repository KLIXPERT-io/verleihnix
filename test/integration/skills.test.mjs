// `vx skills install`: vx's own agent skills copied into Claude Code's skills directory. Black box
// through the real CLI, with CLAUDE_CONFIG_DIR pointing into a temporary directory, so nothing
// outside the test is read or written.

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const VX = path.join(REPO, "bin", "vx.mjs");
const VERSION = JSON.parse(await readFile(path.join(REPO, "package.json"), "utf8")).version;
const NAMES = (await readdir(path.join(REPO, "skills"), { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && existsSync(path.join(REPO, "skills", entry.name, "SKILL.md")))
  .map((entry) => entry.name)
  .sort();

let tmp;
let env;
let skillsDir;

async function runVx(args, { cwd = tmp } = {}) {
  const argv = args.includes("--json") ? args : [...args, "--json"];
  try {
    const { stdout } = await execFileAsync(process.execPath, [VX, ...argv], { cwd, env, timeout: 120_000 });
    return { exitCode: 0, json: JSON.parse(stdout) };
  } catch (err) {
    if (typeof err.code !== "number") throw err;
    return { exitCode: err.code, json: JSON.parse(err.stdout) };
  }
}

const statuses = (json) => Object.fromEntries(json.skills.map((item) => [item.name, item.status]));
const every = (status) => Object.fromEntries(NAMES.map((name) => [name, status]));
const read = (...parts) => readFile(path.join(...parts), "utf8");

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "vx-it-skills-"));
  env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(tmp, "claude"), NO_COLOR: "1" };
  skillsDir = path.join(tmp, "claude", "skills");
});

after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

test("vx carries its three skills", () => {
  assert.deepEqual(NAMES, ["verleihnix", "verleihnix-brand", "verleihnix-template"]);
});

test("doctor calls missing skills optional, not a warning", async () => {
  const doctor = await runVx(["doctor"]);
  const item = doctor.json.checks.find((c) => c.id === "skills");
  assert.equal(item?.status, "ok");
  assert.match(item.detail, /not installed/);
});

test("install copies every skill into $CLAUDE_CONFIG_DIR/skills, then leaves them alone", async () => {
  const before = await runVx(["skills", "install", "--check"]);
  assert.equal(before.exitCode, 1);
  assert.deepEqual(statuses(before.json), every("missing"));

  const first = await runVx(["skills", "install"]);
  assert.equal(first.exitCode, 0);
  assert.equal(first.json.dir, skillsDir);
  assert.deepEqual(statuses(first.json), every("installed"));
  for (const name of NAMES) {
    assert.equal(await read(skillsDir, name, "SKILL.md"), await read(REPO, "skills", name, "SKILL.md"), name);
    const marker = JSON.parse(await read(skillsDir, name, ".vx-skill.json"));
    assert.equal(marker.skill, name);
    assert.equal(marker.vx, VERSION);
  }
  assert.equal(
    await read(skillsDir, "verleihnix-brand", "references", "SOURCE.md"),
    await read(REPO, "skills", "verleihnix-brand", "references", "SOURCE.md"),
    "references travel with the skill",
  );

  const again = await runVx(["skills", "install"]);
  assert.deepEqual(statuses(again.json), every("unchanged"));
  const check = await runVx(["skills", "install", "--check"]);
  assert.equal(check.exitCode, 0);
  assert.deepEqual(statuses(check.json), every("current"));
});

test("an update replaces vx's folder whole; doctor warns until it runs", async () => {
  await writeFile(path.join(skillsDir, "verleihnix", "SKILL.md"), "an older skill\n");
  await writeFile(path.join(skillsDir, "verleihnix-brand", "references", "DROPPED.md"), "a file the new version no longer has\n");

  const check = await runVx(["skills", "install", "--check"]);
  assert.equal(check.exitCode, 1);
  assert.deepEqual(statuses(check.json), { ...every("current"), verleihnix: "stale", "verleihnix-brand": "stale" });
  const doctor = await runVx(["doctor"]);
  const item = doctor.json.checks.find((c) => c.id === "skills");
  assert.equal(item.status, "warn");
  assert.match(item.hint, /vx skills install/);

  const update = await runVx(["skills", "install"]);
  assert.equal(update.exitCode, 0);
  assert.deepEqual(statuses(update.json), { ...every("unchanged"), verleihnix: "updated", "verleihnix-brand": "updated" });
  assert.equal(update.json.skills.find((s) => s.name === "verleihnix").previous, VERSION);
  assert.equal(await read(skillsDir, "verleihnix", "SKILL.md"), await read(REPO, "skills", "verleihnix", "SKILL.md"));
  assert.equal(existsSync(path.join(skillsDir, "verleihnix-brand", "references", "DROPPED.md")), false, "the stale file is gone");
  assert.deepEqual((await readdir(skillsDir)).sort(), NAMES, "no staging or backup folder is left behind");
});

test("a folder or symlink vx did not write is refused; --force replaces a link, never writes through it", async () => {
  const own = path.join(tmp, "own", "verleihnix");
  await mkdir(own, { recursive: true });
  await writeFile(path.join(own, "SKILL.md"), "my own verleihnix skill\n");
  await rm(path.join(skillsDir, "verleihnix"), { recursive: true });
  await symlink(own, path.join(skillsDir, "verleihnix"));
  await rm(path.join(skillsDir, "verleihnix-template", ".vx-skill.json"));
  await writeFile(path.join(skillsDir, "verleihnix-template", "SKILL.md"), "hand-edited\n");

  const refused = await runVx(["skills", "install"]);
  assert.equal(refused.exitCode, 1);
  assert.deepEqual(statuses(refused.json), { ...every("unchanged"), verleihnix: "refused", "verleihnix-template": "refused" });
  assert.equal(await read(skillsDir, "verleihnix-template", "SKILL.md"), "hand-edited\n", "a refused folder is untouched");

  const forced = await runVx(["skills", "install", "--force"]);
  assert.equal(forced.exitCode, 0);
  assert.deepEqual(statuses(forced.json), { ...every("unchanged"), verleihnix: "replaced", "verleihnix-template": "replaced" });
  assert.equal((await lstat(path.join(skillsDir, "verleihnix"))).isSymbolicLink(), false);
  assert.equal(await read(own, "SKILL.md"), "my own verleihnix skill\n", "the link's target is untouched");
  assert.equal(existsSync(path.join(own, ".vx-skill.json")), false);
});

test("a symlink to the same files is current and nothing is written through it", async () => {
  const linked = path.join(tmp, "linked");
  const dir = path.join(linked, "skills");
  await mkdir(dir, { recursive: true });
  for (const name of NAMES) {
    await cp(path.join(REPO, "skills", name), path.join(tmp, "checkout", name), { recursive: true });
    await symlink(path.join(tmp, "checkout", name), path.join(dir, name));
  }
  const result = await runVx(["skills", "install", "--dir", dir]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(statuses(result.json), every("linked"));
  for (const name of NAMES) assert.equal(existsSync(path.join(tmp, "checkout", name, ".vx-skill.json")), false, name);
});

test("--only picks skills, --dir is relative to the working directory, an unknown name is a usage error", async () => {
  const project = path.join(tmp, "project");
  await mkdir(project, { recursive: true });
  const one = await runVx(["skills", "install", "--dir", ".claude/skills", "--only", "verleihnix-brand"], { cwd: project });
  assert.equal(one.exitCode, 0);
  assert.equal(one.json.dir, path.join(project, ".claude", "skills"));
  assert.deepEqual(statuses(one.json), { "verleihnix-brand": "installed" });
  assert.deepEqual(await readdir(path.join(project, ".claude", "skills")), ["verleihnix-brand"]);

  const bad = await runVx(["skills", "install", "--only", "nope"]);
  assert.equal(bad.exitCode, 2);
  assert.match(bad.json.error.message, /no skill named "nope"/);
});
