# Helpra Design palette

[tokens.json](helpra/tokens.json) supplies the editor's screen palette and the screen tokenization scripts. Open Design System recognizes its fingerprint for the default focus colors. The package and container builds include this palette.

[The test stylesheet](../tests/fixtures/native-component-styles.css) supplies the project-owned CSS import in native-library and provider-preview tests. Real projects supply component styles through their own design system.

The editor and demo bundle Inter Latin and Cyrillic with their license. The demo's [font provenance](../examples/demo-project/assets/fonts/provenance.json) records paths relative to the original export and the exact byte hashes.

Portable projects use `design.manifest.json` with `schemaVersion: 1` and share one design system across their canvases.
