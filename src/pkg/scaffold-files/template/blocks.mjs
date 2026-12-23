// The block vocabulary: pure functions, (props, theme, ctx) => element.
//
// A block is the only way copy reaches a page. Adding a visual idea means adding a
// block here and a $defs.blocks entry in schema/content.schema.json — never a
// one-off style in a data file.
import { e, View, Text, mono, rule } from "./lib.mjs";

export const blocks = {
  // Body paragraph.
  p: ({ text }, theme) =>
    e(Text, { style: { fontSize: theme.type.body, lineHeight: 1.6, color: theme.body, marginBottom: 9 } }, String(text ?? "")),

  // Sub-heading inside a page. Never the last block — it would strand its heading.
  h: ({ text }, theme) =>
    e(
      Text,
      {
        style: {
          ...theme.faces.sansBold,
          fontSize: theme.type.h2,
          lineHeight: 1.3,
          color: theme.text,
          marginTop: 6,
          marginBottom: 6,
        },
      },
      String(text ?? ""),
    ),

  // Bulleted list — square markers, never dots.
  list: ({ items = [] }, theme) =>
    e(
      View,
      { style: { marginBottom: 9 } },
      ...items.map((item, i) =>
        e(
          View,
          { key: `li-${i}`, style: { flexDirection: "row", marginBottom: 5 } },
          e(View, { style: { width: 3.5, height: 3.5, backgroundColor: theme.accent, marginTop: 6, marginRight: 11 } }),
          e(Text, { style: { flex: 1, fontSize: theme.type.body, lineHeight: 1.55, color: theme.body } }, String(item ?? "")),
        ),
      ),
    ),

  // Tick boxes — the do-it-now block. `dense: true` tightens a page that is all checklist.
  check: ({ items = [], dense = false }, theme) =>
    e(
      View,
      { style: { marginBottom: 9 } },
      ...items.map((item, i) =>
        e(
          View,
          {
            key: `ck-${i}`,
            wrap: false,
            style: {
              flexDirection: "row",
              alignItems: "flex-start",
              paddingVertical: dense ? 4 : 6,
              borderTopWidth: i === 0 ? 0 : 0.75,
              borderTopColor: theme.line,
            },
          },
          e(View, { style: { width: 9, height: 9, borderWidth: 0.9, borderColor: theme.muted, marginTop: 3, marginRight: 11 } }),
          e(
            Text,
            { style: { flex: 1, fontSize: dense ? theme.type.small + 0.5 : theme.type.body, lineHeight: 1.5, color: theme.body } },
            String(item ?? ""),
          ),
        ),
      ),
    ),

  // One tight aside behind an accent keyline. It cannot split, so never put it last.
  callout: ({ label, text }, theme) =>
    e(
      View,
      { wrap: false, style: { flexDirection: "row", marginTop: 2, marginBottom: 11 } },
      e(View, { style: { width: 2, backgroundColor: theme.accent, marginRight: 13 } }),
      e(
        View,
        { style: { flex: 1, paddingVertical: 2 } },
        label ? e(View, { style: { marginBottom: 4 } }, mono(theme, label)) : null,
        e(Text, { style: { fontSize: theme.type.body, lineHeight: 1.55, color: theme.text } }, String(text ?? "")),
      ),
    ),

  // Two to four oversized figures in a ruled row. At most one accent hit.
  stats: ({ items = [] }, theme) =>
    e(
      View,
      { wrap: false, style: { marginTop: 2, marginBottom: 13 } },
      rule(theme),
      e(
        View,
        { style: { flexDirection: "row", paddingTop: 11, paddingBottom: 11 } },
        ...items.map((item, i) =>
          e(
            View,
            { key: `st-${i}`, style: { flex: 1, paddingRight: 13 } },
            e(
              Text,
              {
                style: {
                  fontSize: 22,
                  lineHeight: 1,
                  color: item.accent ? theme.accent : theme.text,
                  marginBottom: 6,
                },
              },
              String(item.value ?? ""),
            ),
            e(Text, { style: { fontSize: theme.type.small, lineHeight: 1.4, color: theme.body } }, String(item.label ?? "")),
          ),
        ),
      ),
      rule(theme),
    ),
};
