# assets

Images the template opens through `ctx.asset("<path under this directory>")`. This one carries a
single placeholder portrait, already cut to a disc because the renderer cannot clip a raster.

A magnet's own images do not belong here. They live in the `assets/` directory of the workspace that
holds the data file; `ctx.asset()` looks here first, then there. Every file here has an entry in
`../inventory.json`.
