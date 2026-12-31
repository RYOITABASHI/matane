#!/usr/bin/env node
// Transform the pinned upstream Codex model catalog into the bundled one.
//
// Codex 0.173 declares "tool_mode": "code_mode_only" for its models, and the
// tool mode from the catalog cannot be overridden by feature flags. Code mode
// needs a codex-code-mode-host executable beside the Codex binary, which the
// Android bundle cannot provide (jniLibs extraction only accepts lib*.so
// names, the native library directory is read-only, and executing a copied
// binary from app storage is denied by SELinux). The only mechanical change
// made here is deleting the tool_mode key from every model, so a catalog
// supplied through model_catalog_json resolves every model to direct tool
// calls, matching the pre-code-mode bundled behavior.
//
// The second change turns use_responses_lite off for every model. With it on,
// Codex sends its search tool as a client-side 'web.run' function, which the
// API rejects in direct tool mode (verified on device 2026-12-30: 400 "Function
// 'web.run' is reserved for use by this model and must match the configured
// schema"), so web_search="live" never reached the model. With it off the
// hosted web_search tool is used and searches run. All other fields are
// carried over unchanged.
import { readFileSync, writeFileSync } from 'node:fs';

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error('usage: codex-catalog.mjs <upstream-models.json> <output.json>');
  process.exit(2);
}

const catalog = JSON.parse(readFileSync(input, 'utf8'));
if (catalog === null || typeof catalog !== 'object' || !Array.isArray(catalog.models) || catalog.models.length === 0) {
  throw new Error('Codex model catalog must contain a nonempty models array');
}
const slugsBefore = catalog.models.map(model => {
  if (model === null || typeof model !== 'object' || typeof model.slug !== 'string') {
    throw new Error('Codex model catalog entries must be objects with a slug');
  }
  return model.slug;
});
for (const model of catalog.models) {
  delete model.tool_mode;
  if ('use_responses_lite' in model) model.use_responses_lite = false;
}

const serialized = `${JSON.stringify(catalog, null, 2)}\n`;
if (serialized.includes('"tool_mode"')) {
  throw new Error('Codex model catalog still contains a tool_mode key after stripping');
}
if (serialized.includes('code_mode_only')) {
  throw new Error('Codex model catalog still contains code_mode_only after stripping tool_mode');
}
if (serialized.includes('"use_responses_lite": true')) {
  throw new Error('Codex model catalog still enables use_responses_lite');
}
const slugsAfter = JSON.parse(serialized).models.map(model => model.slug);
if (JSON.stringify(slugsAfter) !== JSON.stringify(slugsBefore)) {
  throw new Error('Codex model catalog slugs changed while stripping tool_mode');
}
writeFileSync(output, serialized);
console.log(`Codex model catalog: ${slugsAfter.length} models, tool_mode stripped, responses lite off (${slugsAfter.join(', ')})`);
