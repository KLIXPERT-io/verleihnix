// The page shells: one render(page, ctx) per layout id declared in template.json.
//
// A layout returns a <Page>. The engine clones it to inject the measuring probe,
// so the children must stay a plain array — never memoised, never frozen.
import {
  e,
  Image,
  View,
  Text,
  bleedPage,
  shellPage,
  themeFor,
  labelsOf,
  geometry,
  kicker,
  lockup,
  mono,
  rule,
  spacer,
  flexSpacer,
  pad2,
} from "./lib.mjs";

function docTagOf(ctx) {
  return ctx.meta?.docTag ?? ctx.meta?.framework ?? "";
}

function shortTitle(ctx) {
  return ctx.meta?.shortTitle ?? ctx.meta?.title ?? "";
}

// Eyebrow, title, lede, then whatever blocks the data file lists.
function bodyPage(page, ctx, eyebrow) {
  const theme = themeFor(ctx, "light");
  return shellPage(
    ctx,
    theme,
    [
      kicker(theme, eyebrow),
      e(
        Text,
        {
          key: "title",
          style: { ...theme.faces.display, fontSize: theme.type.h1, lineHeight: 1.2, color: theme.text, marginBottom: 8 },
        },
        String(page.title ?? ""),
      ),
      page.lede
        ? e(
            Text,
            { key: "lede", style: { fontSize: theme.type.lede, lineHeight: 1.55, color: theme.body, marginBottom: 14 } },
            String(page.lede),
          )
        : spacer(8),
      ...ctx.renderBlocks(page.blocks ?? [], theme),
    ],
    { title: shortTitle(ctx), docTag: docTagOf(ctx) },
  );
}

export const layouts = {
  // Full-bleed opening page: lockup, title, subtitle, three facts, a footer line.
  cover: {
    render(page, ctx) {
      const theme = themeFor(ctx, "dark");
      const L = labelsOf(ctx);
      const total = ctx.pages?.total;
      return bleedPage(ctx, theme, [
        e(
          View,
          { key: "head", style: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" } },
          lockup(theme, shortTitle(ctx), { size: 15 }),
          ctx.meta?.framework ? mono(theme, ctx.meta.framework, { size: theme.type.meta }) : null,
        ),
        flexSpacer(1),
        page.kicker ? kicker(theme, page.kicker) : null,
        e(
          Text,
          {
            key: "title",
            style: {
              ...theme.faces.display,
              fontSize: theme.type.coverTitle,
              lineHeight: 1.12,
              color: theme.text,
              marginBottom: 14,
            },
          },
          String(page.title ?? ""),
        ),
        page.subtitle
          ? e(
              Text,
              { key: "sub", style: { fontSize: theme.type.coverSub, lineHeight: 1.5, color: theme.body, maxWidth: "82%" } },
              String(page.subtitle),
            )
          : null,
        flexSpacer(1),
        Array.isArray(page.facts) && page.facts.length
          ? e(
              View,
              { key: "facts", style: { marginBottom: 18 } },
              rule(theme),
              e(
                View,
                { style: { flexDirection: "row", paddingTop: 12, paddingBottom: 12 } },
                ...page.facts.map((fact, i) =>
                  e(
                    View,
                    { key: `fact-${i}`, style: { flex: 1, paddingRight: 12 } },
                    e(
                      Text,
                      { style: { fontSize: 19, lineHeight: 1, color: i === 0 ? theme.accent : theme.text, marginBottom: 5 } },
                      String(fact.value ?? ""),
                    ),
                    mono(theme, fact.label, { size: theme.type.meta }),
                  ),
                ),
              ),
              rule(theme),
            )
          : null,
        e(
          View,
          { key: "foot", style: { flexDirection: "row", justifyContent: "space-between" } },
          mono(theme, [ctx.meta?.kind, ctx.meta?.version].filter(Boolean).join("  ·  "), { size: theme.type.meta }),
          mono(theme, total ? `${pad2(total)} ${L.pages}` : L.pages, { size: theme.type.meta }),
        ),
      ]);
    },
  },

  // The contents listing, derived by the engine from every page entry that carries `toc`.
  contents: {
    render(page, ctx) {
      const theme = themeFor(ctx, "light");
      const L = labelsOf(ctx);
      const entries = ctx.toc ?? [];
      return shellPage(
        ctx,
        theme,
        [
          kicker(theme, L.contents),
          e(
            Text,
            {
              key: "title",
              style: { ...theme.faces.display, fontSize: theme.type.h1, lineHeight: 1.2, color: theme.text, marginBottom: 6 },
            },
            String(page.title ?? L.contentsTitle),
          ),
          page.lede
            ? e(
                Text,
                { key: "lede", style: { fontSize: theme.type.lede, lineHeight: 1.55, color: theme.body, marginBottom: 16 } },
                String(page.lede),
              )
            : spacer(12),
          ...entries.map((entry, i) =>
            e(
              View,
              {
                key: `toc-${entry.id ?? i}`,
                wrap: false,
                style: { flexDirection: "row", paddingTop: 9, paddingBottom: 9, borderTopWidth: 0.75, borderTopColor: theme.line },
              },
              e(View, { style: { width: 30 } }, mono(theme, entry.n ?? pad2(i + 1), { size: theme.type.meta })),
              e(
                View,
                { style: { flex: 1, paddingRight: 12 } },
                e(
                  Text,
                  { style: { fontSize: theme.type.body, lineHeight: 1.35, color: theme.text } },
                  String(entry.title ?? ""),
                ),
                entry.note
                  ? e(Text, { style: { fontSize: theme.type.small, lineHeight: 1.4, color: theme.muted, marginTop: 2 } }, String(entry.note))
                  : null,
              ),
              e(View, { style: { width: 22, alignItems: "flex-end" } }, mono(theme, entry.page ? pad2(entry.page) : "··", { size: theme.type.meta })),
            ),
          ),
          rule(theme),
        ],
        { title: shortTitle(ctx), docTag: docTagOf(ctx) },
      );
    },
  },

  // Why the guide exists. A section page under another eyebrow.
  intro: {
    render: (page, ctx) => bodyPage(page, ctx, page.kicker ?? labelsOf(ctx).intro),
  },

  // One idea, one page. The workhorse.
  section: {
    render(page, ctx) {
      const L = labelsOf(ctx);
      const n = ctx.index?.sameLayout?.position;
      return bodyPage(page, ctx, page.kicker ?? (n ? `${L.section} ${pad2(n)}` : L.section));
    },
  },

  // The last page: what the reader now has, who to talk to, one ask.
  closing: {
    render(page, ctx) {
      const theme = themeFor(ctx, "dark");
      const L = labelsOf(ctx);
      const g = geometry(ctx);
      const person = page.person ?? {};
      return bleedPage(ctx, theme, [
        e(
          View,
          { key: "head", style: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" } },
          lockup(theme, shortTitle(ctx), { size: 13 }),
          mono(theme, docTagOf(ctx), { size: theme.type.meta }),
        ),
        flexSpacer(1),
        page.kicker ? kicker(theme, page.kicker) : null,
        e(
          Text,
          {
            key: "headline",
            style: { ...theme.faces.display, fontSize: theme.type.h1, lineHeight: 1.2, color: theme.text, marginBottom: 10 },
          },
          String(page.headline ?? ""),
        ),
        page.lede
          ? e(
              Text,
              { key: "lede", style: { fontSize: theme.type.lede, lineHeight: 1.55, color: theme.body, marginBottom: 18, maxWidth: "86%" } },
              String(page.lede),
            )
          : null,
        Array.isArray(page.recap) && page.recap.length
          ? e(
              View,
              { key: "recap", style: { marginBottom: 18 } },
              e(View, { style: { marginBottom: 8 } }, mono(theme, L.recap)),
              ...page.recap.map((item, i) =>
                e(
                  View,
                  { key: `rc-${i}`, style: { flexDirection: "row", marginBottom: 5 } },
                  e(View, { style: { width: 3.5, height: 3.5, backgroundColor: theme.accent, marginTop: 6, marginRight: 11 } }),
                  e(Text, { style: { flex: 1, fontSize: theme.type.body, lineHeight: 1.5, color: theme.body } }, String(item ?? "")),
                ),
              ),
            )
          : null,
        flexSpacer(1),
        rule(theme),
        e(
          View,
          { key: "person", style: { flexDirection: "row", paddingTop: 13, paddingBottom: 13 } },
          person.photo
            ? e(Image, { src: ctx.asset(person.photo), style: { width: 46, height: 46, marginRight: 13 } })
            : null,
          e(
            View,
            { style: { flex: 1, paddingRight: 16 } },
            e(Text, { style: { ...theme.faces.sansBold, fontSize: theme.type.body, color: theme.text, marginBottom: 3 } }, String(person.name ?? "")),
            person.role ? e(Text, { style: { fontSize: theme.type.small, lineHeight: 1.4, color: theme.muted } }, String(person.role)) : null,
            person.note ? e(Text, { style: { fontSize: theme.type.small, lineHeight: 1.45, color: theme.body, marginTop: 5, maxWidth: g.contentW * 0.5 } }, String(person.note)) : null,
          ),
          e(
            View,
            { style: { width: 190 } },
            person.email
              ? e(
                  View,
                  { style: { flexDirection: "row", justifyContent: "space-between", marginBottom: 4 } },
                  mono(theme, L.email, { size: theme.type.meta }),
                  e(Text, { style: { fontSize: theme.type.small, color: theme.body } }, String(person.email)),
                )
              : null,
            page.cta?.href
              ? e(
                  View,
                  { style: { flexDirection: "row", justifyContent: "space-between" } },
                  mono(theme, L.web, { size: theme.type.meta }),
                  e(Text, { style: { fontSize: theme.type.small, color: theme.body } }, String(page.cta.href)),
                )
              : null,
          ),
        ),
        rule(theme),
        page.cta?.label
          ? e(
              View,
              { key: "cta", style: { flexDirection: "row", alignItems: "center", marginTop: 14 } },
              e(View, { style: { marginRight: 10 } }, mono(theme, L.next, { size: theme.type.meta, color: theme.accent })),
              e(Text, { style: { fontSize: theme.type.body, lineHeight: 1.4, color: theme.text } }, String(page.cta.label)),
            )
          : null,
        page.ps
          ? e(Text, { key: "ps", style: { fontSize: theme.type.small, lineHeight: 1.5, color: theme.muted, marginTop: 12 } }, String(page.ps))
          : null,
      ]);
    },
  },
};
