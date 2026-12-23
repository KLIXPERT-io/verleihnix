// The child process vx brand new --from-kit starts to read a kit's tokens.js:
//
//   node src/brand/kit-tokens.mjs <file-url of tokens.js>
//
// tokens.js is a module, so reading it means running it. Running it here, in a process of its
// own with a time limit (src/brand/kit.mjs), keeps whatever it does out of the vx process. A
// script file rather than `node -e`: under the single binary, process.execPath is vx itself, and
// it runs a script of its own unpacked tree but takes no Node flags (scripts/binary/launcher.cjs).
const url = process.argv[2];
if (!url) {
  process.stderr.write("usage: kit-tokens.mjs <file-url of tokens.js>\n");
  process.exit(2);
}
const mod = await import(url);
const out = {};
for (const [name, value] of Object.entries(mod)) out[name] = value;
process.stdout.write(JSON.stringify(out));
