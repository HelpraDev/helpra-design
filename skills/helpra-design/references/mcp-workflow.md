# MCP workflow

Discover the connected server's actual schemas before calling; report missing or incompatible capabilities. UI, CLI and MCP use the same service operations. Remote publication mode supplies read operations, including bounded rendering/capture/export, but no source or comment mutations. The local editor may expose the editing operations below when the task authorizes them.

## Discover and query the graph

1. `design_list_projects({})` discovers registered project and working-copy identities. Read current publication metadata for the selected project, including its source commit, served `contentRevision` and freshness. Use the reported working-copy ID for each project.
2. `design_get_guide({})` returns a compact workflow from the validated `SKILL.md` member. Use `{view:"index"}` for the allowlisted section IDs, `{view:"section",section:"mcp-workflow"}` for one exact member, or `{view:"full"}` for the entire Markdown bundle. It returns the fixed `uri`, `mimeType`, `guide:{version,sha256}`, `view` and `text`; section mode also returns `section`. URI, path, project and unknown inputs are rejected. The authenticated resource `helpra-design://guides/helpra-design` always returns full text from the same validated provider and identity. Discover available read tools with `tools/list`; a separate publisher credential additionally exposes `design_publish_changes` and `design_get_publication_status`. Source/comment authoring remains unavailable. Publication identity is `git:<store-commit>`; local identity may be `content:<bundleHex>`. The hash identifies all allowlisted Markdown files, independent of selected view. Invalid publication never falls back to bundled text.
3. Use `design_query_graph({workingCopyId, contentRevision?, query?, nodeId?, kind?, direction?, limit?, cursor?})`. `query` and `nodeId` are mutually exclusive. Search is normalized text up to 200 characters over names/descriptions. `kind` is `canvas`, `page` or `artboard`; `direction` is `incoming`, `outgoing` or `both` (default), for selected-node neighbors. `limit` is 1–200; MCP graph defaults to 3 rows, while REST keeps its existing default. No selector lists the compact canvas overview; `kind` selects an entity listing. A selected `nodeId` returns that node, native parents/children and one-hop verified neighbors. With `nodeId`, a supplied `kind` must match the selected node; it does not filter away its ancestors.
4. Read `items` as one bounded stream: rows have `type:"node"`, `"relation"` or `"reference"`. Node rows contain native identity/hierarchy, description and relevant descriptor/entrypoint/viewport/theme/scenario metadata. Relation rows connect proven local artboard IDs with `kind:"navigation"|"variant"|"related"` and `verification:"source"`. They establish source/provenance mapping, never an exercised live transition. Reference rows have no verified target and use `status:"unresolved"|"ambiguous"|"disabled"|"unsupported"`; keep them informational. Missing or incomplete relation coverage does not establish that no other navigation exists.
5. Check `coverage` and `warnings`, including missing descriptions and `runtimeVerified:false`. `coverage.unresolvedReferences` counts both unresolved and ambiguous rows in the full saved graph, including rows outside the returned page; their individual statuses remain distinct. Choose relevant native IDs from this graph, then obtain only the selected source/context, live frame, DOM or capture needed for the request. Native hierarchy is separate from authored navigation. Do not fetch every board's HTML, full descriptors or all assets to browse the catalog.

Pin `contentRevision` from the first response. Continue with the exact same working copy, selector, kind, direction and revision, supplying `nextCursor` as `cursor`. A page may reference a native ID whose node row appears later; fetch that selected ID when needed rather than guessing its target. Cursors stay bound to immutable saved source even after publication advances. On mismatch, restart from a fresh query; do not combine revisions. `publication` describes the active source and may be newer than a historical graph result. If the request needs the current publication after an update, start a separate query at that revision; finish a historical stream only when that history is needed. Missing old metadata remains missing; corrupt or unavailable saved history must not be reconstructed from live files.

## Selected implementation and exact source

Use `design_get_context({workingCopyId,detail:"implementation",artboardId,contentRevision})` after a narrow graph search. The explicit saved revision is required. `selection` retains native parents, the artboard descriptor and its declared theme/scenario/viewport/entrypoint/fixture; these are declarations, not a capture or inferred responsive rules. `selection.system` lists available token/rule paths and component root. `sources` contains verified path/hash/byte-size/MIME, a stable protected resource and its MCP URI. Follow `nextCursor` with all selectors unchanged for more references. No hidden preview build, capture, token compilation or full usage index is created. `verification` distinguishes selected source verification from a full audit; dynamic/external dependencies, used tokens and React mappings remain unknown.

For exact bytes use `{workingCopyId,detail:"files",read:"chunk",contentRevision,artboardId,paths:[path]}`. The artboard restricts reads to its supported closure and declared metadata/system inputs. Without an artboard, only saved revision members are readable. `chunk.offset` and `nextOffset` address original bytes; `complete:true` marks EOF. Append UTF-8 chunks exactly, preserving BOMs and Unicode. For `encoding:"base64"`, decode each chunk and concatenate bytes in offset order. Verify the final full-file `hash` and `size`; a binary file is never converted to lossy text. Repeat identical selectors with `nextCursor`. Cursor scope includes operation, working copy, revision, artboard, exact paths and read mode. Missing/corrupt history fails; current source is never substituted.

`read:"refs"` lists references; `read:"full"` with one path returns one exact whole file as UTF-8 or base64. MCP `detail:"files"` defaults to chunk for one path and refs otherwise, requiring a revision. REST's legacy file behavior remains available when no new read mode is supplied. Protected resources provide the same verified bytes without granting arbitrary filesystem access.

MCP `design_inspect` defaults to `view:"compact"`; specify node/instance selectors when known. It keeps the full DOM internally to confirm ancestors, then returns selected bounded nodes with own text, mapping provenance, source and a `projection` reporting omitted component bodies/usages/warnings. `ownTextTruncated` marks a capped observed text; unavailable own text remains explicit. Follow its cursor with the same selection. `view:"full"` retains the complete inspection response; REST keeps this legacy default. A runtime component label alone never proves a source mapping.

Compact MCP text envelopes, including escaped JSON and resource links, are bounded: guide 4 KiB, default graph search 8 KiB, implementation/references and inspection 12 KiB, source chunk 16 KiB. Explicit full/section reads may be larger. These are byte bounds, not billed-token or latency claims. PNG image payload cost is separate.

## Read, plan and write locally

1. `design_get_context({workingCopyId, detail:"summary"})` returns project identity and source revision. Use `detail:"system"`, `"topology"` or `"files"` with `paths` for targeted detail. Read the manifest and the actual system `rules/components.md`.
2. `design_list_comments({workingCopyId, ...filters})` accepts `artboardId`, `pageId`, `status`, `cursor`, `limit`. Read all relevant messages and versions. `design_prepare_handoff({workingCopyId, threadIds})` can group current threads, impact and conflicts; it does not launch another agent.
3. `design_inspect({workingCopyId, artboardId, renderId, nodeId, instanceId})` distinguishes definition and usage. Omit unknown optional IDs. Retain mapping revision, hashes and warnings rather than guessing source locations.
4. `design_find_usages({workingCopyId, componentId, variant})` or `tokenPath` finds consumers across all canvases. Follow `nextCursor` with `cursor` until exhausted, preserving warnings and the revision. Review prose conflicts as well as structured requirements.
5. For a shared edit, follow `helpra-design-system` in the current agent. Read source contents/hashes at the base revision. `design_apply_changes` takes the input below. A source/hash conflict returns a diff without writing; refresh and reconcile. Do not keep retrying an obsolete request or overwrite another writer.

```ts
{
  workingCopyId,
  operationId,             // new unique ID for this source transaction
  expectedRevision,        // base contentRevision from the context
  changes: [
    { path, expectedHash, content }
  ],
  changeScope: { kind: "variant", componentId, variant: "primary" },
  threadRefs: [{ threadId, threadVersion }],
  requirements: [{ property: "padding", value: requestedValue, threadId, threadVersion }]
}
```

Each `path` is project-relative. `expectedHash:null` asserts a new file; `content:null` deletes one. Use only requirements actually established by the request, not a guessed value. `threadRefs` and `requirements` are optional. Each supplied normalized requirement carries its actual thread version. The service also gathers persisted applicable structured requirements across canvases; omitting a thread from the request cannot remove its constraint. Free-text feedback still needs agent review. Reusing an operation ID is safe only for the identical payload; a different payload needs a new ID. The operation invalidates known affected consumers; refresh render state and check impact. Authorized local filesystem edits remain possible, but do not claim the operation's transaction guarantees for them.

## Validate, capture and address

6. `design_validate({workingCopyId, contentRevision, scope, artboardIds, visual})` persists a report. `scope` uses the actual `ChangeScope`; optional `artboardIds` selects relevant views. Read every check, coverage set and diagnostic. Structural/import checks and visual capture evidence are distinct.
7. `design_screenshot_artboard({workingCopyId, artboardId, contentRevision, theme, scenario, viewport, fullPage, scale, annotations})` returns a PNG resource and metadata. Use actual supported scenario values. Open the returned image bytes. Use the comment/region operations in [capture and export](capture-and-export.md) when needed. Capturing does not prove that an agent has seen the image or tested a click.
8. Confirm final validation and captures refer to the same actual source revision. If evidence was added after validation, obtain the application's refreshed persisted validation report before addressing. Reread the thread if its version may have changed.
9. `design_mark_addressed({workingCopyId, threadId, expectedThreadVersion, contentRevision, validationId, captureIds, summary, limitations})` uses the current version and real returned evidence IDs. Report incomplete/unavailable evidence explicitly; an unavailable capture remains a limitation. Do not invent a passing report or capture ID. `design_set_comment_status` resolves/reopens only for a human actor.

`contentRevision` identifies source inputs; `renderId` identifies rendered evidence; `threadVersion` protects discussion state. A new comment can change only the last of these. On `thread_conflict`, reread and reassess. On `validation_stale`/`validation_incomplete`, refresh the affected evidence or report the gap. On `requirement_conflict`, stop the conflicting property change and present the incompatible requirements.

## Review an addressed result

`design_get_comment_evidence` is read-only. First request `{workingCopyId, threadId}` without `paths` to read the persisted `validation`, `observedRevision`, `addressedRevision`, current `threadVersion` and paginated changed paths with `beforeHash`/`afterHash`. Read the validation's actual checks, scope, coverage and limitations; evidence IDs alone do not prove the requested change.

Then request `{workingCopyId, threadId, paths:[...selectedChangedPaths]}` for actual `beforeContent`/`afterContent` from those immutable snapshots. Select only returned changed paths, at most 20 per request. Start a new request for a new path selection; do not carry a cursor from the hash listing into a text request. Compare each response's `threadVersion`, `observedRevision` and `addressedRevision` with the listing you are reviewing; if any differs, discard the mixed evidence and restart from the current listing. Follow `nextCursor` with the same selection. `limit` is 1–200; MCP graph defaults to 3 rows, while REST keeps its existing default. If the thread changes, restart after `thread_conflict` and reassess the new discussion.

The diff compares observed source to addressed source; it does not by itself prove which edit caused a visual result. A null hash identifies an absent side for an added/deleted file. `contentUnavailable:"binary"|"too-large"` means the text was not returned; do not infer its content from hashes. `diffStatus:"not-addressed"` means there is no current addressed receipt. `"unavailable"` or missing validation/warnings must remain explicit gaps; do not reconstruct unavailable history or treat an absent report as passing. An available persisted validation can still be read when source history is unavailable.

Compare the actual diff with the request and validated scope/revision, then open the relevant capture resources. A human chooses resolve or reopen after that review. An agent may read and report the same evidence but gains no resolve/reopen authority. The strict operation input has no actor or write fields.

## Capture and export inputs

- `design_screenshot_region({workingCopyId, renderId, rect, scale, padding})`: logical `rect:{x,y,width,height}`; use `selectionId` instead of `rect` when a server-issued render-bound selection exists, never both.
- `design_screenshot_comment({workingCopyId, threadId, mode:"original"|"current", padding})`: stored original or newly resolved current anchor. Do not silently reconstruct an unavailable original.
- `design_export({workingCopyId, contentRevision, format, scope, scale, annotations})`: `format` is `png`, `pdf`, `html` or `source`; `scope` is `{kind:"artboards"|"page"|"canvas"|"project", ids?:string[]}`. Use actual selection IDs; pin one revision across all outputs. A `source` archive is always the full portable project, including saved history and review, even for an artboard scope. For one screen, use selected HTML/PNG or selected source references and chunks instead.
- For a full source project, pin `contentRevision` and call `design_prepare_source_export({workingCopyId,contentRevision,requestId})` with a stable request ID. Poll `design_get_source_export({workingCopyId,exportId})` while `preparing`; `ready` returns size, SHA-256 and a short-lived HTTPS `download.url`. Download with an ordinary HTTPS client or web UI link, not MCP binary read; keep the bearer URL out of logs and shared output. Check the returned size and hash, manifest and member hashes, and reopening at the required scope. The same ID and identical payload returns the same job; a `failed` job remains failed, so report its safe code.

Use [the two-canvas example](button-change.md) for a reproducible comment-driven workflow. The example is a procedure, not evidence that it has run in a connected deployment.


## Browse the saved shared system

Use the existing `design_get_system({workingCopyId,browser:{kind:"catalog"}})` to inspect original saved manifest/token data, actual system files and provider previews. Its default call still returns the native compiled projection. Derive sections from the returned content, including unknown token groups; do not assume a fixed tab list or treat an empty native component library as an empty shared library. Pin the returned `contentRevision` for `{browser:{kind:"file",path}}` and `{browser:{kind:"preview",previewId,theme}}` selections. Paths and preview IDs must come from that catalog. Files use authenticated resource links; real provider previews execute only at the separate capability URL, never in the editor runtime. Retain the returned revision/systemDigest when comparing views. No new tool name, filesystem authority or editing permission is implied.

## Canvas text and notes

Text and notes are visible page objects, separate from semantic graph descriptions and comment threads. Read them with `design_list_annotations({workingCopyId,pageId,contentRevision?})`.

For authorized local editing, use `design_mutate_annotation` with `operationId`, `expectedRevision`, `pageId` and one action: create with a complete `value`, update with `id` and a nonempty property patch, or delete with `id`. Read the discovered schema for exact fields and limits. The service creates IDs; identity is `(pageId,id)` and kind cannot change.

These objects contain plain Unicode text, logical position/width and supported typography/color properties. Notes also have a fill color. Use the selected project's Helpra system values. Apply a draft once through the common source transaction; handle a stale revision without overwriting someone else's work. They survive source export/reopen and remain separate from review-overlay export flags.

## Publish authorized Git changes

If the service exposes publication operations, use its separate publisher connection after pushing the intended commit to the configured branch. Read the current publication's `source.gitCommit` and `storeTreeDigest` from `design_list_projects`. Call `design_publish_changes` with a new `operationId` (1–64 ASCII letters/digits/underscore/hyphen, starting with a letter/digit), the repository and branch from its schema, the full lowercase `sourceCommit` and `expected:{sourceCommit,storeTreeDigest}`.

The automatic updater may publish `dev` after a push, including between reading the current publication and processing a publish job. Re-read the current publication before submitting; if the target is already served, verify its metadata before deciding whether another job is needed. This re-read does not prevent a concurrent update, so CAS may still fail. A same-commit job can succeed after fetch and smoke without restarting the service. If a verified job-controlled activation is required, coordinate updater timing with the operator before pushing.

The first response has `job.state:"queued"`; poll `design_get_publication_status({operationId})`, including after reconnect during the planned restart. It does not create a job. Its `observedAt` is the time of the last durable state file, not a heartbeat; rollback is `unknown` unless independently established. `currentPublication` is separately `known` or `unknown` while the main service is unavailable. States are `queued`, `running`, `succeeded` with a verified pair/guide receipt, or `failed` with a safe code and no receipt. Repeating the identical full publish request remains idempotent; another payload with the same ID conflicts. Queue saturation is retryable with the same payload. `expected_conflict` and `ref_conflict` do not substitute a different target: inspect current publication/branch, then use a new ID and explicit commit. `rollback_failed` requires the operator to inspect retained evidence.

Status lookup can fail at the MCP transport or bridge without returning a job DTO. Such an error is not `currentPublication.state: "unknown"` and does not mean the job failed. Continue bounded status-only observation with the same operation ID and report the error if status remains unavailable.

A completed receipt remains historical when a later timer update advances the served commit. Always compare separate `currentPublication` and subsequent context/graph/capture metadata. Guide-only publication changes the common source/guide identity and store digest; it need not change Business or Works `contentRevision`. Publishing does not authorize direct MCP source/comment writes.

## Manage a standalone design system

- Use `design_create_design_system` with a name, optional slug and a preset. It creates the files in managed storage and returns a system ID and revision. Choose at least two distinct theme IDs. Set `importSpecifier` to the project's component package when it uses a custom package name.
- Get the current revision from `design_list_ds_docs` or `design_browse_design_system`. Use it as `expectedRevision` for system edits. Read the latest revision before retrying a conflict.
- Use `design_manage_design_system_themes` to clone, label, order or remove themes and choose the default. Reassign any artboards that use a theme before removing it. Use `design_set_design_system_tokens` for typed edits such as structured shadows, semantic aliases and font stacks.
- Use `design_upsert_design_system_component` and `design_delete_design_system_component` for component sources. Use `design_apply_design_system_files` for a related set of source edits in one revision. Run `design_validate_design_system` and use `design_screenshot_design_system` for a PNG preview.
- The Overview displays `README.md` first, then the root Markdown documents and Markdown in `rules/` and `docs/`. Use `design_get_ds_doc` to read a document and get its SHA-256. Use `design_upsert_ds_doc` with full Markdown or exact-match text hunks. `design_delete_ds_doc` requires explicit permission in the payload when deleting the README.
- Detach every linked project before using `design_archive_design_system`. Keep the archive ID to identify the archived system.

## Project authoring context and local edits

- `design_get_project_brief` defaults to the authoring brief. It returns all saved token layers and rules, resolved theme CSS, a component tree and up to five native PNG reference images in MCP. Pass `canvasId` or `pageId` to prioritize that area, and `maxReferenceImages: 0` for text only. Use `remainingReferenceIds` with `design_screenshot_artboard` to retrieve other references. HTTP returns the image resource IDs. The older sampled workflow is available with `view: "legacy"`.
- `design_get_system_catalog` returns summary metadata by default. Use `view: "full"` for the saved catalog. Use `design_get_context` with `detail: "files"`, a saved `contentRevision` and one path plus `selector` or `section: {startLine, endLine}` to read the required excerpt. Source-match offsets count UTF-16 units. `design_find_elements` accepts comma-separated compound selectors.
- Preview `design_extract_html_component` with the saved revision, a component name and a selector for byte-identical HTML occurrences. Optional `css` selects an identical inline style block in every consumer. Review `consumers`, then use `mode: "apply"` with the same revision to extract the shared files and connect the artboards in one transaction. Relative asset references in the extracted fragment must be removed or moved separately before extraction.
- `design_batch_topology` can create or duplicate an artboard step with `themes: ["dark", "light"]` and `gap`, placing the second frame next to the first. `design_duplicate_artboard` accepts `scenario`, `name`, `theme` and absolute `position` overrides.
- Read the current `reviewRevision` with `design_list_artboard_approvals` and pass it as `expectedReviewRevision` to guard approval edits. Approval changes preserve `contentRevision`.
- Screenshot and validation accept `interactions` with `move`, `click`, or `drag` in viewport CSS pixels. Compare a screenshot against a capture of the same artboard with `compareAgainst: {captureId, maxDifferentPixels}`. Align viewport, scale and `fullPage` before comparison.
- `design_git_commit` accepts explicit project source paths, an expected source revision, a message and optional `dryRun`. It records a commit in the containing local Git repository and returns its SHA.
