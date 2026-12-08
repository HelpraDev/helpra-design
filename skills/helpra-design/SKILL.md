---
name: helpra-design
description: Create and review Helpra Design mockups through MCP.
---

# Helpra Design

Use MCP for all project reads and writes.
Discover the tools available to your connection and their schemas.
A separate publisher credential exposes `design_publish_changes`
and `design_get_publication_status` with no source or comment writes.

## Start with the project brief

Find the copy with `design_list_projects`, then call `design_get_project_brief`.

- Follow the system's `SKILL.md` when present. Read `skillMarkdown` or
  follow `skillRead` / `read` and `nextCursor` to the end.
- Review rules, tokens, references, and `componentDirs`.
- Pin `contentRevision`. Match references by canvas or page.
- Follow [screen design](references/designing-screens.md).

## Find a donor

`design_query_graph({workingCopyId,contentRevision,kind:"artboard",query:"screen name"})`

- Use `query` or `nodeId`. Reuse selectors and revision across cursors.
- Read source refs via `design_get_context` with a native
  `artboardId` and `detail: "implementation"`.
- For bytes use `detail: "files"`, `read: "chunk"`,
  and one path in `paths`.
- Compare donor PNGs via `design_screenshot_artboard`.
- Inspect a sibling page before creating a mockup.

## Create or edit mockups

Reuse `componentDirs` and available `@helpra/ui` components.

- Preserve tokens, layouts, and control states.
- Check `design_find_usages` and `design_find_elements`.
- Create from a donor with `design_create_artboard`.
- Use `design_apply_changes` with revision and file hashes.
- Mark examples with `design_set_artboard_reference` using
  `isReference: true` and a `referenceNote`.

Always send every new, edited, or otherwise affected mockup to the review queue.
Set `pending_approval` via MCP after verification.

## Derive a system from a live product

Follow [the extraction workflow](references/extract-design-system.md).
Use `extract-taste` if installed.
In MCP, read `extract-design-system`.

## Verify and submit for review

Pin the final revision.

1. Run `design_validate` for affected artboards. Require zero errors.
2. Use `design_get_system` to select declared theme IDs by `colorScheme`.
   Cover light and dark where declared. With no scheme metadata,
   use the declared token layer IDs for the relevant themes.
3. Pass each ID as `theme` to `design_render` and
   `design_screenshot_artboard`. Inspect states and widths. Report gaps.
4. Call `design_set_artboard_approval` with `status: "pending_approval"`
   and `expectedRevision` for every affected artboard.
   Include all new artboards and artboards affected by shared edits.

The reviewer approves.

## Close the loop on comments

Read the thread with `design_list_comments`.
Check the anchor with `design_screenshot_comment`.
Inspect other instances across the project.

1. Reply with `design_reply_comment` and the current `expectedThreadVersion`.
   Summarize changes, evidence, or blockers.
2. After posting the reply, run `design_validate` with `visual: true`
   on the final revision and thread scope. Keep its ID and capture IDs.
3. For verified fixes, call `design_mark_addressed` with the reply's
   thread version as `expectedThreadVersion`, final `contentRevision`,
   fresh `validationId`, recorded `captureIds`, and a summary.

For new replies, refresh the thread version and validate again.
Keep blocked threads open. The reviewer resolves them.
Read [comment anchors](references/comments-and-anchors.md).
