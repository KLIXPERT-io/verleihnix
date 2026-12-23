// `vx update` against a local stand-in for GitHub: real fetch, real redirects, real files. The
// "binaries" are shell scripts that answer the two questions vx update asks a new vx (--version and
// skills install), so nothing here downloads 125 MB or reaches the network.

import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { cmdUpdate } from "../../src/cli/update.mjs";
import { createReporter } from "../../src/core/output.mjs";

const execFileAsync = promisify(execFile);
const VX = fileURLToPath(new URL("../../bin/vx.mjs", import.meta.url));
const API = "https://api.github.com";
const TARGET = "linux-x64";
const OLD = "#!/bin/sh\necho 0.2.0\n";

let tmp;
let api;
let cdn;
let seen;
let releases;
let cdnAnswer;
let limited;
let dir;
let binary;
let calls;

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const origin = (server) => `http://127.0.0.1:${server.address().port}`;
const listen = (handler) => new Promise((resolve) => {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1", () => resolve(server));
});

/** A stand-in for a released binary; it writes down how it was called. */
function fakeVx(version, { skills = [], starts = true } = {}) {
  const doc = JSON.stringify({ dir: "/skills", skills });
  const updated = JSON.stringify({ dir: "/skills", skills: skills.filter((s) => s.status === "stale").map((s) => ({ ...s, status: "updated" })) });
  return `#!/bin/sh
echo "$*" >> "${calls}"
case "$*" in
  --version) ${starts ? `echo ${version}` : "echo 'GLIBC_2.28 not found' >&2; exit 1"} ;;
  "skills install --check --json") echo '${doc}'; exit 1 ;;
  "skills install --only "*) echo '${updated}' ;;
  *) exit 2 ;;
esac
`;
}

/** Publish a release the way build-binary.mjs names its files. */
function publish(version, body, { checksum = `${sha256(body)}  vx-${version}-${TARGET}\n`, target = TARGET } = {}) {
  const base = releases.length * 10;
  const name = `vx-${version}-${target}`;
  const assets = [{ id: base + 1, name, size: body.length, state: "uploaded", body }];
  if (checksum !== null) assets.push({ id: base + 2, name: `${name}.sha256`, size: 90, state: "uploaded", body: checksum });
  releases.push({ tag_name: `v${version}`, html_url: `https://github.com/KLIXPERT-io/verleihnix/releases/tag/v${version}`, assets });
}

async function update(values = {}, machine = {}, env = { PATH: "/usr/bin:/bin" }) {
  let printed = "";
  const reporter = createReporter({ command: "update", env: { NO_COLOR: "1" }, stderr: { write: (text) => { printed += text; } } });
  const local = (url, init) => {
    assert.ok(url.startsWith(`${API}/repos/KLIXPERT-io/verleihnix/`), url);
    return fetch(url.replace(API, origin(api)), init);
  };
  const ctx = { args: { values }, reporter, cwd: tmp, env };
  try {
    const result = await cmdUpdate(ctx, { fetch: local, sea: true, binary, version: "0.2.0", target: TARGET, ...machine });
    return { ...result, printed };
  } catch (error) {
    if (typeof error.exitCode !== "number") throw error;
    return { error, exitCode: error.exitCode, printed };
  }
}

const installedBytes = () => readFile(path.join(dir, "vx"), "utf8");
const called = async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean);

/** Whatever went wrong: the old vx is in place, and nothing half-made sits beside it. */
async function untouched() {
  assert.equal(await installedBytes(), OLD);
  assert.deepEqual(await readdir(dir), ["vx"]);
}

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "vx-it-update-"));
  calls = path.join(tmp, "calls");
  cdn = await listen((req, res) => {
    seen.push({ host: "cdn", url: req.url, authorization: req.headers.authorization ?? null });
    cdnAnswer(req, res);
  });
  api = await listen((req, res) => {
    const { authorization = null } = req.headers;
    seen.push({ host: "api", url: req.url, authorization });
    const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (authorization === "Bearer expired") return send(401, {});
    if (limited && authorization !== "Bearer secret") return send(403, {});
    const route = req.url.replace("/repos/KLIXPERT-io/verleihnix/releases", "");
    if (route === "/latest") return releases.length ? send(200, releases.at(-1)) : send(404, {});
    if (route.startsWith("/tags/")) {
      const release = releases.find((r) => `/tags/${r.tag_name}` === route);
      return release ? send(200, release) : send(404, {});
    }
    return res.writeHead(302, { location: `${origin(cdn)}${route}?signature=x` }).end();
  });
});

after(async () => {
  for (const server of [api, cdn]) {
    server?.closeAllConnections();
    server?.close();
  }
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  seen = [];
  releases = [];
  limited = false;
  cdnAnswer = (req, res) => {
    const id = Number(/\/assets\/(\d+)/.exec(req.url)?.[1]);
    const asset = releases.flatMap((r) => r.assets).find((a) => a.id === id);
    res.writeHead(asset ? 200 : 404).end(asset?.body);
  };
  await rm(calls, { force: true });
  dir = await mkdtemp(path.join(tmp, "bin-"));
  binary = path.join(dir, "vx");
  await writeFile(binary, OLD);
  await chmod(binary, 0o755);
});

test("update swaps in the newest release and keeps the file's mode", async () => {
  const next = fakeVx("0.3.0");
  publish("0.2.0", OLD);
  publish("0.3.0", next);
  await chmod(binary, 0o750);

  const { exitCode, payload, printed } = await update();
  assert.equal(exitCode, 0);
  assert.equal(payload.status, "updated");
  assert.equal(payload.version, "0.2.0");
  assert.equal(payload.release, "0.3.0");
  assert.equal(payload.file, binary);
  assert.equal(payload.sha256, sha256(next));
  assert.equal(await installedBytes(), next);
  assert.equal((await stat(binary)).mode & 0o777, 0o750);
  assert.deepEqual(await readdir(dir), ["vx"], "nothing is left beside it");
  assert.equal((await called())[0], "--version", "it was started before anything else");
  assert.match(printed, /vx 0\.2\.0 -> 0\.3\.0/);
});

test("no login is asked for, and a token in the environment stays there", async () => {
  publish("0.3.0", fakeVx("0.3.0"));
  assert.equal((await update({}, {}, { GH_TOKEN: "secret", PATH: "/usr/bin:/bin" })).exitCode, 0);
  assert.ok(seen.every((r) => r.authorization === null), JSON.stringify(seen));
});

test("past the anonymous limit it uses the token, which never follows the redirect to the download host", async () => {
  publish("0.3.0", fakeVx("0.3.0"));
  limited = true;
  assert.equal((await update({}, {}, { GH_TOKEN: "secret", PATH: "/usr/bin:/bin" })).exitCode, 0);
  const downloads = seen.filter((r) => r.host === "cdn");
  assert.equal(downloads.length, 2, "the checksum and the binary");
  assert.ok(downloads.every((r) => r.authorization === null), JSON.stringify(downloads));
  const [first, ...rest] = seen.filter((r) => r.host === "api");
  assert.equal(first.authorization, null);
  assert.ok(rest.length > 0 && rest.every((r) => r.authorization === "Bearer secret"), "asked anonymously once, not every time");
});

test("a symlinked vx stays a link; the file it points at is updated", async () => {
  publish("0.3.0", fakeVx("0.3.0"));
  const link = path.join(tmp, "linked-vx");
  await symlink(binary, link);
  const { payload } = await update({}, { binary: link });
  assert.equal(payload.file, binary);
  assert.equal((await lstat(link)).isSymbolicLink(), true);
  assert.equal(await installedBytes(), fakeVx("0.3.0"));
});

test("--check installs nothing: 1 when there is a newer release, 0 when there is not", async () => {
  publish("0.3.0", fakeVx("0.3.0"));
  const newer = await update({ check: true });
  assert.equal(newer.exitCode, 1);
  assert.equal(newer.payload.status, "available");
  assert.match(newer.printed, /0\.3\.0 is available/);
  await untouched();

  const same = await update({ check: true }, { version: "0.3.0" });
  assert.equal(same.exitCode, 0);
  assert.equal(same.payload.status, "current");
  assert.equal(seen.filter((r) => r.host === "cdn").length, 0, "a check downloads nothing");
});

test("a vx newer than the newest release is left alone", async () => {
  publish("0.3.0", fakeVx("0.3.0"));
  const { exitCode, payload } = await update({}, { version: "0.4.0" });
  assert.equal(exitCode, 0);
  assert.equal(payload.status, "ahead");
  await untouched();
});

test("--to installs one exact release, also an older one", async () => {
  publish("0.1.0", fakeVx("0.1.0"));
  publish("0.3.0", fakeVx("0.3.0"));
  const { exitCode, payload } = await update({ to: "v0.1.0" });
  assert.equal(exitCode, 0);
  assert.equal(payload.release, "0.1.0");
  assert.equal(await installedBytes(), fakeVx("0.1.0"));

  const missing = await update({ to: "7.0.0" });
  assert.equal(missing.exitCode, 3);
  assert.match(missing.error.message, /no release v7\.0\.0/);
});

test("a download that does not match its sha256 is thrown away", async () => {
  publish("0.3.0", fakeVx("0.3.0"), { checksum: `${"0".repeat(64)}  vx-0.3.0-${TARGET}\n` });
  const { exitCode, error } = await update();
  assert.equal(exitCode, 3);
  assert.match(error.message, /does not match its published sha256/);
  assert.deepEqual(await called(), [], "it was never started");
  await untouched();
});

test("a release without a usable checksum is not installed", async () => {
  publish("0.3.0", fakeVx("0.3.0"), { checksum: null });
  const none = await update();
  assert.equal(none.exitCode, 3);
  assert.match(none.error.message, /without a checksum/);

  releases = [];
  publish("0.3.0", fakeVx("0.3.0"), { checksum: `${"a".repeat(64)}  something-else\n` });
  const other = await update();
  assert.match(other.error.message, /is not a sha256 of vx-0\.3\.0/);
  await untouched();
});

test("a binary that does not start here is not installed", async () => {
  publish("0.3.0", fakeVx("0.3.0", { starts: false }));
  const broken = await update();
  assert.equal(broken.exitCode, 3);
  assert.match(broken.error.message, /does not start on this machine/);
  assert.match(broken.error.message, /GLIBC_2\.28 not found/);

  releases = [];
  publish("0.3.0", fakeVx("0.2.9"));
  assert.match((await update()).error.message, /answers --version with "0\.2\.9"/);
  await untouched();
});

test("a download that breaks off leaves the old vx and no debris", async () => {
  publish("0.3.0", fakeVx("0.3.0"));
  const whole = cdnAnswer;
  cdnAnswer = (req, res) => {
    if (!req.url.includes("/assets/1?")) return whole(req, res);
    res.writeHead(200, { "content-length": "100000" });
    res.write("#!/bin/sh\n", () => res.destroy());
  };
  const { exitCode, error } = await update();
  assert.equal(exitCode, 3);
  assert.match(error.message, /cannot reach GitHub/);
  await untouched();
});

test("Ctrl-C during the download cleans up", async () => {
  publish("0.3.0", fakeVx("0.3.0"));
  const whole = cdnAnswer;
  cdnAnswer = (req, res) => {
    if (!req.url.includes("/assets/1?")) return whole(req, res);
    res.writeHead(200);
    // The listener vx update registered, without a signal that would end the test runner.
    res.write("#!/bin/sh\n", () => setTimeout(() => process.emit("SIGINT"), 50));
  };
  const listeners = process.listenerCount("SIGINT");
  const { exitCode, error } = await update();
  assert.equal(exitCode, 3);
  assert.match(error.message, /interrupted/);
  assert.equal(process.listenerCount("SIGINT"), listeners, "no listener is left behind");
  await untouched();
});

test("past the limit without a usable login, the refusal names the way out", async () => {
  publish("0.3.0", fakeVx("0.3.0"));
  limited = true;
  const anonymous = await update({}, {}, { PATH: dir });
  assert.equal(anonymous.exitCode, 3);
  assert.match(anonymous.error.hint, /gh auth login/);
  assert.equal(seen.length, 1);

  const expired = await update({}, {}, { GITHUB_TOKEN: "expired", PATH: dir });
  assert.match(expired.error.message, /does not accept the token from \$GITHUB_TOKEN/);
  await untouched();
});

test("past the limit, without a token in the environment, it asks gh", async () => {
  publish("0.3.0", fakeVx("0.3.0"));
  limited = true;
  const tools = path.join(tmp, "tools");
  await mkdir(tools);
  await writeFile(path.join(tools, "gh"), '#!/bin/sh\n[ "$1 $2" = "auth token" ] && echo secret\n');
  await chmod(path.join(tools, "gh"), 0o755);
  assert.equal((await update({ check: true }, {}, { PATH: `${tools}:/usr/bin:/bin` })).payload.status, "available");
});

test("no binary for this platform is an environment error that lists the ones there are", async () => {
  publish("0.3.0", fakeVx("0.3.0"));
  const { exitCode, error } = await update({}, { target: "darwin-arm64" });
  assert.equal(exitCode, 3);
  assert.match(error.message, /no binary for darwin-arm64/);
  assert.match(error.hint, /linux-x64/);
  await untouched();
});

test("a directory this user may not write to is refused before the download", { skip: process.getuid?.() === 0 && "root may write anywhere" }, async () => {
  publish("0.3.0", fakeVx("0.3.0"));
  await chmod(dir, 0o555);
  try {
    const { exitCode, error } = await update();
    assert.equal(exitCode, 3);
    assert.match(error.message, /may not write to/);
    assert.equal(seen.filter((r) => r.host === "cdn").length, 0);
  } finally {
    await chmod(dir, 0o755);
  }
  await untouched();
});

test("the new vx updates the skills vx wrote, and only those", async () => {
  const skills = [
    { name: "verleihnix", status: "stale" },
    { name: "verleihnix-brand", status: "differs" },
    { name: "verleihnix-template", status: "missing" },
  ];
  publish("0.3.0", fakeVx("0.3.0", { skills }));
  const { exitCode, payload, printed } = await update();
  assert.equal(exitCode, 0);
  assert.deepEqual(payload.skills, { dir: "/skills", updated: ["verleihnix"], leftAlone: ["verleihnix-brand"], error: null });
  assert.deepEqual(await called(), ["--version", "skills install --check --json", "skills install --only verleihnix --json"]);
  assert.match(printed, /not updated, because vx did not write them: verleihnix-brand/);
});

test("skills that cannot be checked are a warning, not a failed update", async () => {
  // vx 0.1.0 had no `skills install`: exit 2
  publish("0.3.0", "#!/bin/sh\n[ \"$1\" = --version ] && echo 0.3.0 && exit 0\nexit 2\n");
  const { exitCode, payload, printed } = await update();
  assert.equal(exitCode, 0);
  assert.equal(payload.status, "updated");
  assert.ok(payload.skills.error);
  assert.match(printed, /skills were not checked/);
});

test("a vx that is not the single binary says how to update it, offline; --check still answers", async () => {
  const cli = async (...args) => execFileAsync(process.execPath, [VX, "update", ...args, "--json"], { env: { PATH: "" } })
    .then(() => assert.fail("expected a refusal"), (err) => ({ exitCode: err.code, json: JSON.parse(err.stdout) }));
  const refused = await cli();
  assert.equal(refused.exitCode, 3);
  assert.match(refused.json.error.message, /runs from a git checkout/);
  assert.match(refused.json.error.hint, /git pull/);
  const usage = await cli("--to", "newest");
  assert.equal(usage.exitCode, 2);
  assert.match(usage.json.error.message, /--to expects a version/);

  publish("0.3.0", fakeVx("0.3.0"));
  const root = await mkdtemp(path.join(tmp, "package-"));
  const check = await update({ check: true }, { sea: false, root });
  assert.equal(check.exitCode, 1);
  assert.match(check.printed, /package manager/);
  assert.equal((await update({}, { sea: false, root })).exitCode, 3);
});
