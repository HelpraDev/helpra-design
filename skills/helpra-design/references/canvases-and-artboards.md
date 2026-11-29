# Canvases, pages and artboards

A canvas groups pages; a page groups artboards; an artboard references a real HTML or React entrypoint, viewport and supported preview state. Read neighboring descriptors and the installed schemas before adding IDs or references. Use the `templates/` files as structurally validated examples, then replace sample IDs and paths consistently.

Use the compact semantic graph to find a canvas, page or artboard by its purpose/state description before opening its live content. Follow native parent/child identities for hierarchy; inspect source-verified related/variant/navigation edges separately. A disabled or ambiguous reference is not a selectable verified transition. Exercise a live interaction only when the request needs runtime evidence, and report that result separately from source mapping.

The optional native `design.graph.json` stores semantic descriptions and evidence-backed relations using existing IDs. Names, hierarchy, paths and artboard state come from native descriptors. Current published Business and Works catalogs require complete descriptions for every canvas, page and artboard, including honest empty-page descriptions. When an authorized local edit changes structure or purpose, keep the matching graph entry and evidence current using the installed schema. Do not create descriptions as canvas notes/text or infer variants from similar names. Generic local projects and old revisions can lack graph metadata; retain their explicit coverage gap.

Keep stable IDs when renaming or moving an object. A duplicate needs new IDs, including the repeated-instance context where required. Check all references after deletion and leave unresolved comments visible rather than discarding them.

Use real shared modules for components. A copied HTML fragment or local CSS patch does not demonstrate a shared update. Route shared changes through `helpra-design-system` and the project's `rules/components.md`.

Choose viewport/theme/scenario from the artboard and the request. Treat empty/loading/error as distinct states when affected. Repeated data rows require stable entity keys for instance IDs, so sorting does not attach feedback to another row.

The preview is a separate, restricted origin. Keep control credentials, cookies, file APIs and host commands out of project HTML. Use supported operations for inspection and capture. Native HTML preview does not require installing arbitrary project dependencies. A custom pipeline is a separate explicit environment mode.
