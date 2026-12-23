// The programmatic API: everything the CLI does, minus the CLI. src/ai stays out of it, so
// importing verleihnix can never pull in a model client or a network dependency.
export { loadPackage, readManifest } from "./pkg/load.mjs";
export { packTemplate } from "./pkg/pack.mjs";
export { inspectPackage } from "./pkg/inspect.mjs";
export { checkDataFile } from "./check/index.mjs";
export { build, build as buildMagnets } from "./build/index.mjs";
export { generateSkill } from "./skill/generate.mjs";
export { buildVocab } from "./skill/vocab.mjs";
export { bundledSkills, checkSkills, defaultSkillsDir, installSkills } from "./skill/bundled.mjs";
// Brands: check and pack a brand source, resolve "acme@^1", read a .brand, export it for a website.
export { checkBrand } from "./brand/check.mjs";
export { packBrand } from "./brand/pack.mjs";
export { openBrand, readBrandFile, resolveBrandRef, listBrands, brandHome } from "./brand/resolve.mjs";
// The shared folder both kinds are looked up in first.
export { listPackages, storePackage } from "./store/commands.mjs";
export { storeRoot } from "./store/store.mjs";
export { exportBrand, brandCss } from "./brand/export.mjs";
export { importKit } from "./brand/kit.mjs";
export { CheckError, EXIT, EnvError, UsageError, VxError } from "./core/errors.mjs";
export { CATALOGUE } from "./core/diagnostics.mjs";
