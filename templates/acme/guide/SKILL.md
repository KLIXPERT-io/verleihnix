---
name: acme-guide
description: Author a lead magnet for Acme guide as a verleihnix data file — one JSON file per magnet, rendered to PDF by the acme/guide template.
---

# Authoring guide — Acme guide

This is the hand-written half of the skill. Everything below the reference marker
is generated from the template package by `vx lm skill`, so it never goes stale;
everything above it is judgement, and it is yours to keep current.

## What a magnet is

A lead magnet is a free PDF traded for an email address. Three properties make one
work: it is hyper-specific (one problem, one audience), instantly consumable (a
fast win, not a book), and worth paying for (it must not read like a brochure).

You do not write the copy. The author supplies it as Markdown or plain text and
you distribute it across pages. The only fields you may author are the ones the
content schema marks `derived` — kickers, contents titles and notes. Everything
else must appear verbatim in the source; `vx lm check --source <file>` proves it
and reports `LM-W006` when a sentence has drifted.

## The anatomy

Most guides follow the same order, and the presets show it:

1. **cover** — one promise, three facts, the reader named in the subtitle.
2. **intro** — why the guide exists and how to use it.
3. **contents** — the listing, derived from the `toc` object on each page.
4. **sections** — the body. One idea per page, three to twelve of them, and one of them
   built around a `check` block: the page the reader keeps.
5. **closing** — what the reader now has, who to talk to, exactly one ask.

## The rule that does the work

**One idea per page.** A page is a fixed budget of points, not a word count. When
an entry no longer fits it spans a second physical page, the build fails with
`LM-E004`, and the report names the entry and the budget. The fix is editorial,
in this order: cut the weakest paragraph; set `dense: true` on a `check` block;
move one block to a neighbouring page; and only then split the page in two —
because a page that genuinely needs splitting was two arguments all along.

Never fix an overflow by editing the template. Layout code is not a lever the
author has, and a template change affects every magnet in the set.

## Writing a page

Give every section a `title` that states its argument, a two-sentence `lede` that
frames it, and then blocks. Prefer `p` until the content demands otherwise. Reach
for `list` when the items are parallel and not actions, for `check` when they are
actions the reader takes in order, for `table` when the same facts are compared across
several things, for `stats` when magnitudes are the argument,
and for `callout` when exactly one thing on the page must not be missed.

Two mechanical constraints are worth memorising, because the build enforces both.
A `callout` cannot split across pages, so it must never be the last block of a
page — it drags a blank page behind it (`LM-W001`). Every number that appears in
a figure needs an entry in `sources`, or `check` reports `LM-W003` and fails under
`--strict`.

## Labels and locales

Nothing the renderer prints may be hard-coded in a page. The running chrome — the
contents heading, the word for pages, the contact row labels — comes from the
locale file and can be overridden per data file through the top-level `labels`
object. If you need a string the template prints and no label exists for it, that
is a template bug (`LM-E111`), not something to work around in the copy.

## The loop

```
vx lm new <slug> --preset field-guide --source content/<slug>.md
vx lm check <slug> --json          # schema, rules, fidelity
vx lm build <slug> --json          # page map, overflow, report
vx lm preview <slug> --sheet       # look at the contact sheet
```

A build is not finished until you have looked at the contact sheet. The report
cannot see a blank page, a stranded heading or a figure that drifted; you can.

<!-- vx:reference -->
