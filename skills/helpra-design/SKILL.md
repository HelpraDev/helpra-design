---
name: helpra-design
description: Inspect Helpra designs and comments, author screens from live product donors, and hand approved designs to Linear.
---

# Helpra Design

Discover the tools available to your connection and their schemas. Use the served guide identity. A separate publisher credential exposes `design_publish_changes` and `design_get_publication_status` with no source or comment writes.

1. Call `design_list_projects({})`. Select the authoritative project and its `workingCopyId`. Check publication freshness.
2. Before authoring any mockup, read `design_get_guide({view:"section",section:"designing-screens"})`. Follow it to select a revision and request a compact `design_get_project_brief` at that revision.
3. Find a donor with `design_query_graph({workingCopyId,contentRevision,kind:"artboard",query:"screen name"})`. Keep the same `contentRevision` for subsequent reads and captures. MCP defaults to three rows. Use a native artboard ID from a sample or graph node.
4. Call `design_get_context({workingCopyId,contentRevision,detail:"implementation",artboardId})` for the selected source and asset references. For exact bytes, use `detail:"files",read:"chunk",paths:[path]` with the same IDs. Follow cursors with identical selectors. Decode base64 chunks individually and reconstruct by offset. Explicit `read:"full"` returns a whole file.
5. Call `design_screenshot_artboard({workingCopyId,artboardId,contentRevision})` for an inline PNG. Inspect a known node or instance with its render ID. Match viewport, theme, fonts, content and state. Static evidence and captures leave interaction and dynamic dependencies unverified.
6. Before designing, study 2–4 live screens across different canvases and pages, compare their screenshots and read the system tokens, native components and rules. Reuse the closest shell. Render and visually verify one pilot before building a batch.

`design_get_guide({view:"index"})` lists sections. Use `view:"section"` for one member. `view:"full"` or `helpra-design://guides/helpra-design` returns the complete guide.

For authorized local edits, follow the relevant section and actual system rules. Shared edits require `helpra-design-system`, usage checks and optimistic hashes. Find matching markup with `design_find_elements({workingCopyId,contentRevision,selector,text})`. Follow cursors with the same filters and check coverage. Keep comment target separate from change scope. The human resolves discussions. Follow [comments and anchors](references/comments-and-anchors.md) for local commits and Linear handoff after approval.

MCP sets directly edited or newly created artboards to `in_progress`. Shared component, shell and CSS edits alone preserve existing approvals. After verifying the result, explicitly call `design_set_artboard_approval` with `status:"pending_approval"` for the artboards ready for review. Use the same explicit step to submit an artboard affected only by a shared edit.

For authorized publishing, read the `mcp-workflow` section. Queue the exact commit with current publication identity. Poll `design_get_publication_status({operationId})` across reconnects. The receipt is historical and current publication can be unknown during restart. A guide-only update can preserve catalog content revisions.
