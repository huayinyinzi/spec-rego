# L095-annotations

Implements OPA v1.23.0 `# METADATA` comment-block parsing, YAML decoding, scope/placement validation, attachment to `Module`/`Rule`/`Program`, and cross-module redeclaration checks (`annotations` compile stage).

## Files

- `src/compiler/annotations.js`: registers `parseAnnotations` on the `annotations` stage, attaches `mod.annotations`, `rule.annotations`, and `program.annotations`, and checks cross-module redeclarations.
- `src/compiler/annotations/locate.js`: locates `package`/`import`/`rule` line boundaries and extracts column-1 `# METADATA` blocks.
- `src/compiler/annotations/yaml.js` & `src/compiler/annotations/yaml-scalars.js`: pure-JS YAML subset parser for block/flow mappings, sequences, scalars, and `|` / `>` block scalars.
- `src/compiler/annotations/validate.js`: validates annotation fields (`scope`, `title`, `description`, `authors`, `organizations`, `related_resources`, `schemas`, `entrypoint`, `labels`, `compile`, `custom`), target placement, and `entrypoint` scope rules.
- `test/L095-annotations.js`: end-to-end tests via `rego()`.

## Isolation

Leaves `src/builtins/metadata.js` (`L096-metadata`: `rego.metadata.rule`, `rego.metadata.chain`) untouched as a stub.
