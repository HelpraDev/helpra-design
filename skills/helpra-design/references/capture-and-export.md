# Capture and export

For an artboard or region, choose the actual content revision, theme, viewport and scenario. Wait for the supported renderer, fonts and assets. Record whether provenance is an exact managed tab, scenario replay or unavailable. Do not describe a replay as an exact earlier interaction or a random animation frame as reproducible.

A capture must return an accessible image resource with MIME, dimensions, `contentRevision` and `renderId`. Open that resource using the host's image/resource viewer and inspect the image. A server-local path is not image access for a remote agent. If the host cannot read the bytes, report the capture as produced but uninspected.

Region coordinates are logical artboard coordinates. Account for zoom, scroll, DPR and bounds through the application's region operation; do not multiply scale twice. For comment captures, request `original` from its stored attachment and `current` from the current resolved anchor. Report unavailable originals or unresolved current targets directly.

Resolve `current` once for a batch and pin every item to that immutable revision. Export artboard/page/canvas/project selections using the installed operation's supported modes. Include annotations only when explicitly requested.

A source archive is always the full portable project, including saved history and review, even when an artboard scope was requested. For one screen, prefer selected HTML/PNG export or the selected source references and chunks. For a full project, pin `contentRevision`, call `design_prepare_source_export({workingCopyId,contentRevision,requestId})`, then poll `design_get_source_export({workingCopyId,exportId})`. On `ready`, download `download.url` with an HTTPS client or the web UI link, not an MCP binary read. Keep the bearer URL out of logs and shared output. Check the archive's returned size and SHA-256, its manifest and member hashes, and reopen it after relocation for the required scope. Reusing the same `requestId` with identical input reads the same job; a `failed` job stays failed, so report its safe code rather than claiming a retry.

| Output | Check before delivery |
| --- | --- |
| PNG | Open images; verify requested dimensions and 1×/2×/3× scaling applied once. For multiple items, open the ZIP and verify file-to-artboard mapping and a single revision. |
| PDF | Open the result; check page order, proportions, long-page readability and missing content. State when raster text is not selectable/searchable and report page-size limits. |
| HTML | Open outside the editor with its service stopped and cache cleared; exercise basic interactions/navigation. Verify bundled runtime/assets and no hidden mandatory CDN or backend. An image inside an HTML wrapper is not an interactive export. |
| Source archive | Inspect its manifest, one system, real component library, canvas hierarchy, assets, review attachments and referenced history. Exclude temporary cache and control secrets. Test reopening after relocation; do not claim untested portability. |

Keep exports independent of disposable preview cache. Report artifact resources, revision, inspected items, interaction evidence and limitations. If an operation is unsupported or a check was not performed, say so instead of implying success.
