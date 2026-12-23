// The engine's entry point into this template.
//
// Required exports: `layouts` (one render(page, ctx) per layout id in template.json)
// and `blocks` (one (props, theme, ctx) => element per $defs.blocks type in the
// content schema). `document` is optional and sets the PDF metadata.
import { Font } from "@react-pdf/renderer";

export { layouts } from "./layouts.mjs";
export { blocks } from "./blocks.mjs";

// Ragged right is part of the editorial look; hyphenated justification reads like a
// word processor.
Font.registerHyphenationCallback((word) => [word]);

export function document(spec, ctx) {
  const meta = ctx.meta ?? spec.meta ?? {};
  return {
    title: meta.title ?? spec.slug,
    author: meta.author ?? "",
    subject: meta.shortTitle ?? meta.title ?? "",
    keywords: meta.keywords ?? "",
    creator: meta.author ?? "",
    producer: "verleihnix",
    language: spec.locale ?? "en",
  };
}
