# Shared component and usage contract

One project owns one `components/` library. `component.json` describes a stable ID, actual source path and optional export, named variants, base component IDs, examples, README and requested mapping status. A README explains purpose, props, limitations and misuse. Updating metadata never clones implementation.

HTML sources are shared ES modules that register literal Web Component tags with `customElements.define`. Artboards import the actual module and use the registered custom tag. React sources export the actual function/class and consumers import that export. The source index understands direct/aliased/default/namespace imports and explicit re-exports. `React.createElement` with a literal tag is also inspected. Specializations must import their declared base. A copied `<button data-component-id="...">` is a detached copy, never proof of reuse.

Statuses have separate meanings:

| Status | Meaning |
| --- | --- |
| `mock` | No actual reusable source mapping is claimed |
| `mapped` | Descriptor links to source; static checks report actual proof and gaps |
| `verified` | Source/export and all declared example imports must be proven on the inspected revision |

Verified source mapping does not imply visual acceptance. Component catalog checks always report visual checking separately. Renderer execution and captures supply visual evidence.

`buildUsageIndex` analyzes every declared artboard entrypoint, including unopened canvases, and all local transitive imports, HTML modules, CSS imports and referenced token CSS variables. Results include component/variant/token linkage, source hash, parser-proven line when available, artboard ID and confidence. Distinct instances on the same source line retain separate usage IDs. Dynamic imports, computed variants/props, unsupported external modules and detached copies yield unknown usages or explicit warnings. Static analysis does not claim exhaustive runtime coverage. Definitions, actual imported usages and unconfirmed labels remain distinct. Executable classic scripts remain explicitly unknown; non-executable JSON script data does not count as component execution. Imported assets and data are known leaf dependencies.

`findIndexedUsages`/`DesignService.findUsages` return the source revision, coverage and an opaque cursor. Default page size is 50; maximum is 200. Cursors bind to the revision and query, so a stale cursor cannot silently skip or repeat a changed result set. Source inspection uses unique explicit node/instance IDs. Ambiguous or missing mappings do not invent a source line; a requested known component may be shown only as a clearly marked nearest definition.

`planSharedChanges` groups compatible structured requirements and chooses variant scope when a named variant is supplied, otherwise the shared component. A local exception must name an existing variant or a component that actually derives from the base. The planner detects incompatible values for one property and overlapping component/variant requirements before apply. A token edit needs an explicit intended affected set; foundation changes include dependent semantic aliases. Structured checks do not interpret arbitrary prose as formal requirements.

`DesignService.preflightChange` checks the expected source revision, named scope, relevant structured conflicts and candidate shared-component local overrides. The dispatcher supplies the authoritative current relevant discussion set and all candidate files; the filesystem layer owns hash checks and atomic source transactions. Inline style overrides on proven shared usages and canvas CSS targeting shared tags, classes or component attributes are rejected for the supported conventions. Arbitrary CSS semantics and runtime-created consumers need explicit review. Whole-library edits must use the shared source, never an untracked artboard patch.

Validation is persisted as a receipt under review metadata, separate from source revision. Required checks are schemas, tokens, rules, components, imports, shared-source-policy, usages and visual. `passed` means no check failed; `incomplete` checks remain visible and require an honest limitation when addressing review. `found` includes all known affected source usages across canvases. `updated` means those source consumers were reindexed against the same immutable current definition; it does not claim every preview was rebuilt. `visualChecked` contains only usages covered by actual renderer captures.

The trusted service composition resolves capture IDs through the renderer and calls `recordVisualEvidence`. Captures must match the receipt revision and known artboards. Representative capture subsets are supported and explicitly report their checked/known counts. Every affected canvas needs at least one same-revision capture; the receipt persists required, captured and missing canvas IDs, and visual validation remains incomplete while a canvas is missing. Unknown dynamic coverage remains incomplete. UI and MCP use the same design service; neither can supply arbitrary validation IDs or a bare `passed: true` instead of a real receipt.
