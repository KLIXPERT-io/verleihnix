# acme/guide

The example template of verleihnix. Acme is not a real company, and both presets are made up. Read
it to see how a template is put together, build it to see what comes out, or copy a piece of it.
To start a template of your own, use `vx lm template new <customer>/<name>` instead.

```
template.json               geometry, layouts, locales, fonts, presets, editorial rules
inventory.json              every image, logo and font: the file it is, or why there is none
tokens.json                 colour and type
template/index.mjs          the engine entry: exports `layouts`, `blocks`, `document`
template/lib.mjs            geometry, fonts, theme, atoms, the two page shells
template/layouts.mjs        cover, intro, contents, section, closing
template/blocks.mjs         p, h, list, check, callout, stats, table
schema/content.schema.json  what a data file may contain
labels/en.json, de.json     every string the renderer prints that is not in the data file
presets/                    field-guide (seven pages) and framework-guide (ten pages)
SKILL.md                    the hand-written half of the authoring guide
assets/people/              a placeholder portrait
fonts/                      Inter, cut into two static weights, with its licence (OFL)
```

```bash
vx lm template check templates/acme/guide     # lint it and build both presets
vx store templates/acme/guide                 # into the shared folder: any workspace can use it
vx lm new my-guide --template acme/guide      # a data file in this folder, from the first preset
```

Inter is copyright The Inter Project Authors, under the SIL Open Font License 1.1.
