# Supplied Helpra design system

[helpra/](helpra/) contains the reference token data, component documentation, preview snippets, brand and icon assets, fonts, and provider runtime bundles. The public edition uses neutral descriptions and examples. Token values and asset contents are retained from the supplied design system.

The source [manifest](helpra/manifest.json) uses `manifestVersion: 3`. Portable editor projects use `design.manifest.json` with `schemaVersion: 1`. The source package is a design-system reference; it does not define a separate editor project or a second system for each canvas.

The app and generated demo use the supplied current token values. The demo embeds exact copies of the supplied Latin/Cyrillic Inter files and canonical Helpra mark. Font assets include the retained Inter OFL notice and portable byte-hash provenance. The three demo canvases continue to share one component library. Large marketing headings may use the display serif; application and administration headings use Inter.

The manifest lists a derived `tokens.css` file. The editor generates its supported token CSS through its own pipeline. The component preview HTML expects provider-injected React/Helpra globals and a loader.

The packaged React/ReactDOM 18.3.1 libraries and `components/bundle.js` remain passive reference files. They are not imported into the editor runtime. This integration adds no project command execution, package installation, automatic native conversion or provider round-trip claim.

A reference match does not establish accessible contrast. The supplied light primary/white text pair has an acknowledged small-text contrast limit; keep actual checks separate from token and source-package integrity checks.
