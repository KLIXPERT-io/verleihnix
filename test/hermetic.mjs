// Loaded before every test (package.json scripts): vx looks in the machine's shared folder first, so
// without this a template or a brand stored on the machine running the tests would answer for the
// one a test packs. The directory is never created; a test that needs a store sets its own.
import os from "node:os";
import path from "node:path";

process.env.VX_STORE_DIR ??= path.join(os.tmpdir(), `vx-test-no-store-${process.pid}`);
delete process.env.VX_BRAND_HOME;
