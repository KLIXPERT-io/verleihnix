// install.sh, run by the system's own sh with a stand-in `curl` on the PATH that serves files from a
// directory. The "binaries" are shell scripts, as in update.test.mjs; no request leaves the machine.

import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../install.sh", import.meta.url));
const RELEASES = "https://github.com/KLIXPERT-io/verleihnix/releases";

let tmp;
let home;
let served;
let tools;

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const lines = async (name) => (await readFile(path.join(home, name), "utf8").catch(() => "")).split("\n").filter(Boolean);

async function executable(file, body) {
  await writeFile(file, `#!/bin/sh\n${body}`);
  await chmod(file, 0o755);
}

const fakeVx = (version) => `#!/bin/sh\necho "$*" >> "$HOME/vx-calls"\n[ "$1" = --version ] && echo ${version}\nexit 0\n`;

async function publish(version, body = fakeVx(version), { digest = sha256(body), target = "linux-x64" } = {}) {
  const name = `vx-${version}-${target}`;
  await writeFile(path.join(served, name), body);
  await writeFile(path.join(served, `${name}.sha256`), `${digest}  ${name}\n`);
}

function install(env = {}, script = SCRIPT) {
  return new Promise((resolve) => {
    const options = { env: { HOME: home, PATH: `${tools}:/usr/bin:/bin`, SERVED: served, LATEST: "v0.3.0", MACHINE: "x86_64", ...env } };
    execFile("sh", [script], options, (error, stdout, stderr) => resolve({ exitCode: error?.code ?? 0, stdout, stderr }));
  });
}

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "vx-it-install-"));
  tools = path.join(tmp, "tools");
  await mkdir(tools);
  await executable(path.join(tools, "uname"), '[ "$1" = -s ] && echo "${SYSTEM:-Linux}" || echo "$MACHINE"\n');
  await executable(path.join(tools, "curl"), `out= url= where=
while [ $# -gt 0 ]; do
  case "$1" in -o) out=$2; shift ;; -w) where=1; shift ;; -*) ;; *) url=$1 ;; esac
  shift
done
echo "$url" >> "$HOME/requests"
if [ -n "$where" ]; then printf '%s' "${RELEASES}/tag/$LATEST"; exit 0; fi
[ -f "$SERVED/\${url##*/}" ] || exit 22
cp "$SERVED/\${url##*/}" "$out"
`);
});

after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  home = await mkdtemp(path.join(tmp, "home-"));
  served = await mkdtemp(path.join(tmp, "served-"));
});

test("it installs the newest release into ~/.local/bin and leaves nothing else there", async () => {
  await publish("0.3.0");
  const { exitCode, stdout, stderr } = await install();
  assert.equal(exitCode, 0, stderr);
  const dir = path.join(home, ".local", "bin");
  assert.deepEqual(await readdir(dir), ["vx"]);
  assert.equal(await readFile(path.join(dir, "vx"), "utf8"), fakeVx("0.3.0"));
  assert.equal((await stat(path.join(dir, "vx"))).mode & 0o777, 0o755);
  assert.deepEqual(await lines("requests"), [
    `${RELEASES}/latest`,
    `${RELEASES}/download/v0.3.0/vx-0.3.0-linux-x64.sha256`,
    `${RELEASES}/download/v0.3.0/vx-0.3.0-linux-x64`,
  ]);
  assert.deepEqual(await lines("vx-calls"), ["--version"], "no skills on a machine without Claude Code");
  assert.match(stdout, /not on your PATH yet/);
});

test("with Claude Code on the machine it installs the agent skills too", async () => {
  await publish("0.3.0");
  await mkdir(path.join(home, ".claude"));
  assert.equal((await install()).exitCode, 0);
  assert.deepEqual(await lines("vx-calls"), ["--version", "skills install"]);
});

test("VX_VERSION and VX_INSTALL_DIR choose the release and the place; arm64 gets its own binary", async () => {
  await publish("0.2.0", fakeVx("0.2.0"), { target: "linux-arm64" });
  const dir = path.join(home, "own dir");
  const { exitCode, stderr } = await install({ VX_VERSION: "v0.2.0", VX_INSTALL_DIR: dir, MACHINE: "aarch64" });
  assert.equal(exitCode, 0, stderr);
  assert.equal(await readFile(path.join(dir, "vx"), "utf8"), fakeVx("0.2.0"));
});

test("an existing vx is replaced only by a download that matches its sha256 and starts", async () => {
  const dir = path.join(home, ".local", "bin");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "vx"), "the old one");
  const kept = async () => {
    assert.equal(await readFile(path.join(dir, "vx"), "utf8"), "the old one");
    assert.deepEqual(await readdir(dir), ["vx"], "nothing is left beside it");
  };

  await publish("0.3.0", fakeVx("0.3.0"), { digest: "0".repeat(64) });
  const damaged = await install();
  assert.equal(damaged.exitCode, 1);
  assert.match(damaged.stderr, /does not match its published sha256/);
  assert.deepEqual(await lines("vx-calls"), [], "it was never started");
  await kept();

  await publish("0.3.0", "#!/bin/sh\necho 'GLIBC_2.28 not found' >&2\nexit 1\n");
  const broken = await install();
  assert.equal(broken.exitCode, 1);
  assert.match(broken.stderr, /does not run on this machine/);
  assert.match(broken.stderr, /GLIBC_2\.28 not found/);
  await kept();

  await publish("0.3.0");
  assert.equal((await install()).exitCode, 0);
  assert.equal(await readFile(path.join(dir, "vx"), "utf8"), fakeVx("0.3.0"));
});

test("what it cannot install, it says before it downloads", async () => {
  const mac = await install({ SYSTEM: "Darwin", MACHINE: "arm64" });
  assert.equal(mac.exitCode, 1);
  assert.match(mac.stderr, /no binary for Darwin on arm64/);
  assert.match((await install({ VX_VERSION: "../../evil/1.2.3" })).stderr, /is not a version/);
  assert.match((await install({ VX_VERSION: "newest" })).stderr, /is not a version/);
  assert.deepEqual(await lines("requests"), []);
  const missing = await install({ VX_VERSION: "7.0.0" });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /release v7\.0\.0 has no vx-7\.0\.0-linux-x64/);
});

test("a script cut off in transit does nothing", async () => {
  await publish("0.3.0");
  const text = await readFile(SCRIPT, "utf8");
  const partial = path.join(home, "partial.sh");
  await writeFile(partial, text.slice(0, text.lastIndexOf("main")));
  await install({}, partial);
  assert.deepEqual(await lines("requests"), []);
});
