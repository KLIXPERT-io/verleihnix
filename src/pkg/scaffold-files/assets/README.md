# assets

Raster the template resolves through `ctx.asset("<path under this directory>")`.

The scaffold ships none, deliberately: a package with no binary assets packs in
milliseconds and stays under a megabyte. Keep it that way — two conventions
help:

- One backdrop and one portrait per document, at most. A 1200 px JPEG is enough
  at print scale; anything larger is weight the reader pays for.
- Pre-mask circular portraits. The renderer cannot clip a raster, so a disc has
  to arrive as a disc.

This directory is for the brand's imagery only. A magnet's own imagery (a case
photograph, a customer's logo) lives in the authoring workspace's `assets/`
directory: `ctx.asset(rel)` looks here first, then there.

Every file you put here is an entry in `../inventory.json`, with `"file":
"assets/<path>"`. `vx lm template check` warns about one that is not (LM-W015)
and fails on an entry whose file is missing (LM-E114).

Never read these files yourself. `ctx.asset()` resolves the path and fails with
LM-E003 when the file is in neither the package nor the workspace's `assets/`;
`fs` is stubbed out during a build and throws LM-E104.
