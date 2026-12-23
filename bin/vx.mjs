#!/usr/bin/env node
// The floor is checked with a string compare and the engine is loaded dynamically, so an old
// runtime gets a sentence it can act on instead of a syntax error from a module it cannot parse.
var MIN_MAJOR = 24;
var current = String(process.versions.node);
var major = parseInt(current.split(".")[0], 10);

if (!(major >= MIN_MAJOR)) {
  process.stderr.write(
    "error  verleihnix needs Node " + MIN_MAJOR + " or newer; this is Node " + current + ".\n" +
      "       hint: Install Node " + MIN_MAJOR + " (nvm install " + MIN_MAJOR + "), then run vx again.\n",
  );
  process.exit(3);
}

import("../src/cli/main.mjs")
  .then(function (cli) {
    return cli.main();
  })
  .then(function (code) {
    process.exitCode = code;
  })
  .catch(function (err) {
    process.stderr.write("error  verleihnix failed to start: " + ((err && err.message) || err) + "\n");
    if (err && err.stack && process.env.VX_DEBUG) process.stderr.write(err.stack + "\n");
    process.exitCode = 1;
  });
