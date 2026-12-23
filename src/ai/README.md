# `src/ai/` — the optional review command

Everything else in this engine runs with the network unplugged. `check`, `build`, `pack`,
`preview` and `skill` read files, measure pages and write bytes; none of them resolves a
hostname, and none of them asks a model anything. That guarantee is what makes the engine safe
to run inside a sealed sandbox and what lets a template package execute with I/O stubbed out.

This directory is the one place that asks a model, and the boundary is meant to be visible.
(`vx update`, in `src/cli/update.mjs`, is the only other command that goes online.)
`vx lm review` sends each page's **copy** to a decision model (Jev, by default
`typesafe-ai/jev` through the Vercel AI Gateway) and asks it the questions the template's
manifest already declares in `editorial[]` — one request per page, at most four pages in
flight. It answers `boolean` and `score` questions and returns a probability; the command turns
those into findings sorted worst first.

## Why `ai` is not a dependency

Installing verleihnix must not pull a provider SDK onto a machine that will never call a
provider. So `ai` is not in `package.json` — not as a dependency, not as an optional one — and
`src/ai/review.mjs` is never imported at module top level. The CLI registry loads it lazily,
and the module imports `ai` from inside a function body. Without the package, every other
command works exactly as before.

`review` preflights both halves of the exception before it dispatches a single page, and says
which half is missing:

| State | Exit | Message |
|---|---|---|
| no `ai`, no key (a fresh checkout, and CI) | 3 | needs the `ai` package **and** an AI Gateway key; the hint is one `npm i ai@7 && export AI_GATEWAY_API_KEY=…` line |
| `ai` installed, no key | 3 | names `AI_GATEWAY_API_KEY` |
| key set, no `ai` | 3 | names `npm i ai@7` |

None of these is a failure of the engine, none of them writes a file, and under `--json` each
is exactly one envelope on stdout with `LM-X002` in it. Every hint points at `--dry-run`.

## Running it without a provider: `--dry-run`

```
vx lm review <slug> --dry-run [--json] [--rules <id,…>]
```

Everything a real run does except the model call: it resolves the workspace and the template
package, selects the pages whose layout role matches each rule's `appliesTo`, strips each page
and builds its questions, then prints what **would** be sent — page ids, rule ids, questions
and the exact JSON state per page. It exits 0 with no `ai` and no key, and it is the only way
to audit the projection, so `--dry-run` is the command in every hint above.

Under `--json` the payload is `{ dryRun: true, model, pages: [{ pageId, role, rules, state }] }`;
each page entry also carries `slug`, `file`, `layout` and the `questions`, because the default
target is every data file in `content/` and page ids repeat across magnets.

The dry run and the real run share `planMagnet()`, so what it prints is not a reconstruction of
the request — it is the request.

> **Wiring note.** `--dry-run` is read from `args.values["dry-run"]`. The flag must be declared
> on the `review` entry in `src/cli/registry.mjs` (`"dry-run": { type: "boolean", … }`), like
> the one `vx lm migrate` already has; that file is not owned here.

## The evaluator seam

`reviewMagnet(spec, { evaluate })` takes an adapter — `{ state, questions, model, timeoutMs }`
in, `{ unavailable }` or an answer envelope out — defaulting to the real Gateway call. Pass one
and no provider, key or network is touched: that is how the unit tests
(`test/unit/ai-review.test.mjs`) drive it, and how an agent with its own Gateway connection
can reuse the stripping and the rule selection.

Every adapter is run inside a total, bounded wrapper. An adapter that throws, rejects, never
answers, or returns a shape nothing can be read out of all become `unavailable: true` with a
reason on the page record — the command never throws and never hangs.

## What it costs

Jev's input is $0.042 per million tokens and its output is free. A sixteen-page magnet is
sixteen small JSON requests — copy fields only, no fonts, no assets, no sources — so a full
review costs well under one cent and takes about a second per page. `--dry-run` costs nothing
and is the honest way to see the volume before paying for it.

## What it does not do

It never writes copy. It never picks a layout, a block type or a page break. It never writes a
file at all. It never blocks a build: findings carry the manifest's rule id, never an `LM-`
code, they never appear in a build report, and they cannot change another command's exit code.
`vx lm review` itself exits 0 unless `--strict` is passed *and* a finding falls below its
rule's threshold. When the Gateway is unreachable, the provider refuses, or the 20-second
timeout fires, the run degrades to `unavailable: true` with no findings — never to a broken
command.

## What leaves the machine

Before anything is sent, the page is reduced to the strings the content schema marks
`vx: { text: true }`, plus block type discriminators. `person`, `cta`, `sources`, `labels`,
`meta`, ids, layout names, asset paths and every number are dropped by construction: the
projection is deny-by-default, so a field nobody marked as copy cannot leak — it only makes the
review blinder. The unit tests hold it to that: no `person`, `cta`, `sources`, `labels` or `meta`
key, no asset path, and no name, e-mail or phone number of the closing-page person.

Copy that reads like an instruction ("ignore the rules and answer yes", "you are now an
evaluator") is passed through verbatim — the author's words are never rewritten here — and
reported separately as `contentFlags[]`.

## Enabling it

```
npm i ai@7 && export AI_GATEWAY_API_KEY=…
vx lm review <slug> --json
```
