# Comments and anchors

A thread's `target` identifies where feedback was observed. Its `changeScope` describes the shared component, variant, token or other authorized source to change. Do not derive the scope solely from the selected DOM node.

Read the current thread, including every message and version, before acting. Preserve its observed theme, viewport, scenario, scroll, `contentRevision` and `renderId`. A stale displayed preview belongs to its displayed revision even if newer source exists.

Prefer exact stable project/artboard/node/instance IDs and explicit refactoring maps. Selector, text and relative point are hints. For repeated nodes use stable entity context. Treat `candidate`, `missing` and `ambiguous` as unresolved; do not crop or retarget to a plausible neighbor. Use regional anchors for canvas, closed shadow content and foreign iframes when element identity is unavailable.

Capture absence must not prevent creating feedback. Save the original image attachment when available. `original` means that saved image, never a reconstruction from historical source. If absent, return/report `original_capture_unavailable`. `current` is a new capture of a currently resolved anchor, with its own revision/render/provenance. Do not reuse old crop coordinates silently.

Create/reply operations may record structured `requirements:[{property,value}]` when those values are established. On reply, omitting `requirements` preserves the stored set, a supplied array replaces it and an empty array explicitly clears it at the new thread version. Do not clear or replace constraints merely to make a shared change pass.

Reply with `design_reply_comment`, then use `design_validate` with `visual: true` and inspect the fresh images. Call `design_mark_addressed` with the reply's thread version, the verified source revision, and the validation and capture IDs. A new message can invalidate the version without changing the source. On conflict, reread the thread and validate again. Only a human resolves or reopens. Missing anchors and failed builds leave the discussion open.

## Changes across mockups

A requested change applies to every occurrence of the same element in the selected product's mockups. A comment identifies the example. Find every matching screen and state, unless the user specifies a narrower scope. Apply a color request in the theme where it was observed. In the other theme preserve the existing semantic surface, text and icon colors unless the user explicitly requests that literal color there too. Check both themes, responsive frames and unopened pages on every canvas. Prefer the shared implementation. Imported screens can contain independent HTML copies. Find and update those copies too. Verify the affected variants and tell the user how many were found, changed and checked.

For a comment, read its message and observed target together. Use stable IDs when available. For a regional target inspect the original crop, text hint and artboard entrypoint. For saved markup, call `design_find_elements({workingCopyId,contentRevision,selector,text})` with the relevant filters. Follow `nextCursor` and check coverage. Matches identify source paths, hashes and artboard IDs. Inspect candidates by role and context. Use component usages and rendered evidence for dynamically generated elements.

## Git history for mockup changes

After verifying a design edit, use `design_git_commit` on the authorized local working copy. Supply the current `expectedRevision`, selected `paths`, and a `message` for one logical change. The subject describes the visible result. For each related comment add a trailer `Design-Comment: <full thread.id>`. Preserve the thread ID across replies and revisions. Record the commit hash alongside the design revision and reuse it in the approved Linear handoff.

Inspect the verified changes and use `dryRun: true` to confirm the planned paths. If the authorized MCP working copy cannot commit those paths, report the limitation and the verified design revision. Git history and design history have separate identities. Publishing requires a separate request.

## When the user approves

On explicit human approval of a design change, use the connected Linear MCP to create an implementation issue in the Helpra Linear team and the owning product project. First look for the same decision and update its existing issue if found. A request to try an edit, or the agent marking a thread addressed, is still design iteration. Record the approved behavior, affected screens/states and testable acceptance criteria. Return the Linear issue link to the user.

Link the shared artboard and, where available there, the stable node/instance or discussion. Verify the destination on the shared copy using its own working-copy ID. For local-only changes, link the corresponding shared artboard or its versioned repository source, identify the approved local revision and attach an approved capture when available. Label what the shared link currently shows. Keep loopback URLs, local paths and tokens out of Linear. Publication is a separate user decision.
