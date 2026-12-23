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

// This template ships no font files and uses the renderer's built-in Helvetica and
// Courier, so the package carries no binary assets and packs instantly. To brand it,
// drop static weights into fonts/, declare them in template.json's `fonts[]`, and
// register them lazily from a layout — only ctx resolves a path inside the package:
//
//   let fontsReady = false;
//   function ensureFonts(ctx) {
//     if (fontsReady) return;
//     fontsReady = true;
//     Font.register({ family: "Your Sans", fonts: [
//       { src: ctx.font("fonts/YourSans-400.ttf"), fontWeight: 400 },
//       { src: ctx.font("fonts/YourSans-700.ttf"), fontWeight: 700 },
//     ] });
//   }
//
// Call it first thing in each layout's render, then point tokens.json's `font.sans`
// at the family name. Never read the filesystem yourself: that is LM-E104.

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
