# Designing screens from the live project

Use Helpra Design MCP for project reads, changes, and verification.

## Establish the working revision

Select the catalog with `design_list_projects({})`. For a local working copy, get its `contentRevision` with `design_get_context({workingCopyId,detail:"summary"})`. For a published project, use its `publication.contentRevision` from the list.

Call `design_get_project_brief({workingCopyId,contentRevision,canvasId})` before creating or editing a mockup. Use the reference PNGs, design system and component tree to start. Confirm that the brief returns the selected revision. Canvas coordinates and viewport dimensions describe the artboard and belong outside the product UI.

Find a donor with `design_query_graph({workingCopyId,contentRevision,kind:"artboard",query:"screen name"})`, using a name from the brief. Keep the same revision for each donor read, system read and capture. If a local revision reports `snapshot_unavailable`, verify that it has been saved. When authorized to save a snapshot, a local graph query without `contentRevision` can save the current revision. Use the revision it returns for the brief and subsequent reads.

For a sampled trajectory, read the legacy view of the brief. Identify the target page, the section a user arrives from and a neighboring section that shares the application shell. If the brief was shortened, page through `design_query_graph` at the pinned revision using `kind:"canvas"` or `kind:"page"`. Use a narrow artboard query in `design_query_graph` to locate missing states. Check coverage and warnings before interpreting a missing element. A shell flag records what static analysis could see in the saved entrypoint. Conditional markup and imported implementations can supply additional chrome.

## Study two to four live donors

1. Choose one screen in the same product section and state, then another from a different canvas and page. If available, add a screen with the same viewport, open-panel state or alternate theme. In a small project inspect the available donors and record the gap.
2. For each donor call `design_get_context({workingCopyId,contentRevision,artboardId,detail:"implementation"})`. Read the referenced entrypoint and relevant shared component or stylesheet with `detail:"files",read:"chunk",paths:[path]` at the same revision. Look for the component responsible for the frame edges, header, scrolling and navigation.
3. Call `design_screenshot_artboard({workingCopyId,contentRevision,artboardId})` for each donor. Inspect the actual image. Compare where the sidebar begins, where the header divider ends, which column scrolls and how overlays cover the content. Keep the donor IDs and captures with the design notes.
4. Choose a primary donor by task, surface and shell state. A desktop inbox with chat open can supply panel geometry for a related conversation. A mobile launcher with chat closed can supply its popover anchor. Copy each pattern only where the target state calls for it.

## Read the system before editing

Read and follow the active design system's `SKILL.md` when present. The authoring and legacy views of `design_get_project_brief` return it as `designSystem.skillMarkdown`. The `design_get_design_system` and `design_get_system` operations return it as `skillMarkdown`.

Execute a component-only brief's `skillRead` or a skill diagnostic's `read` exactly as supplied. This calls `design_get_design_system` with `detail: "skill"` at the saved revision. Read each `chunk` and pass `nextCursor` as `cursor` on the same call until all chunks are read. An empty skill projection means the file is absent.

Use `design_get_system({workingCopyId,contentRevision,detail:"metadata"})` to read the declared components and rule status. Open the saved system catalog with `browser:{kind:"catalog"}`. Read layout, surfaces, typography, themes and interaction rules using `browser:{kind:"file",path}` with a path returned by the catalog. Use `detail:"full"` to compare exact compiled values for the same CSS names in light and dark. Inspect the native component's variants and example source before using its public export from `@helpra/ui`. Sample usage counts cover the sampled entrypoints. Use `design_find_usages` for wider impact when changing a shared component.

## Compose HTML screens from the public pool

Check `screenComposition.mode` with `design_get_project_brief` and `view: "legacy"` when choosing a screen composition workflow. Mode `legacy` uses the source workflow above. Mode `component-pool-v1` is enabled by `manifest.extensions.componentScreens === 1`. Its `publicComponents` lists the available IDs, labels and ordered slots.

For a workspace section, use the Helpra workspace screen (`helpra.workspace-screen`). Follow `screenComposition.example` when it contains this template. Keep the sidebar and the right panel in their own slots. Change the active tab, heading, header actions and content for the target section. Check the collapsed and expanded states and the right panel width in each theme.

The public source `components/screen-pool.json` maps each ID to ordered HTML fragments. Each slot goes between two consecutive fragments. The recipe for an HTML entrypoint `X` is `X.screen.json`. The brief gives `sampleScreens[].compositionPath` for available sample recipes. To read a pool file or recipe at the pinned revision, use `design_get_context({workingCopyId,contentRevision,detail:"files",read:"chunk",paths:[path]})` with the exact path and no artboard selector. Read the existing recipe before changing an artboard.

The pinned `screenComposition.constantsPath` identifies the shared style registry for the screen pool. It contains named colors, spacing, control sizes, radii, elevation and type scales. Component templates and CSS sources refer to these values with `[[hd-token:ID]]`. When changing a shared value, check its role and its theme. An archive can retain distinct historical variants where the original designs differed. Keep authored screen recipes focused on component choices and content.

For shared changes, use `design_find_usages` and inspect the project's recipes and token templates to identify consumers. Update the authoring files in an authorized local working copy. Run `npx -y @helpra/design build-screens "$PROJECT_DIR"` to regenerate HTML and CSS, then repeat with `--check`. Use the new revision with `design_validate`. To apply a prepared batch through `design_apply_changes`, include authoring and generated files together with the expected revision and file hashes. Use the system's MCP operations for registered design-system components and tokens.

Build `{schemaVersion:1,body:[…]}` from `{use,slots}` nodes. Each slot is an array of nested nodes or escaped HTML text. Pass one array per slot in the advertised order and use `[]` for an empty slot. Escape text such as `A & B < C` as `A &amp; B &lt; C`. All markup comes from the pool. Use public IDs for new screens. An existing archive recipe may also retain or reuse its own historical IDs. For such an ID the archive source is `components/archive-pool-XX.json`, where `XX` is the first two lowercase hex digits of SHA-256 over the UTF-8 ID. Archive entries are for existing artboards only.

For an authorized local write, check the current revision and choose the actual page ID. The `helpra.document` template provides the HTML document wrapper and public component styles. When it and `helpra.heading` are available, a minimal creation request is:

```js
design_mutate_topology({
  workingCopyId, operationId, expectedRevision: contentRevision,
  kind: "create", entity: "artboard", parentId: pageId,
  value: {
    name: "Inbox pilot",
    composition: {
      schemaVersion: 1,
      body: [{ use: "helpra.document", slots: [[{ use: "helpra.heading", slots: [["Inbox"]] }]] }]
    }
  }
})
```

Use a new `operationId` for a new edit. To update an existing artboard, send `kind: "compose"`, `entity: "artboard"`, `id: artboardId` and `value: {composition}` with the same revision and operation fields. The operation saves the recipe and assembled HTML together. Author changes through the recipe. Published MCP access can inspect these sources. Perform composition writes in an authorized local working copy.

## Preserve the product chrome

Start with the primary donor's shell and change the interior required by the task. Preserve its sidebar width, collapse state, logo asset, navigation icons, active item and topbar tools. Keep the section window full height when its donor fills the stage. Align the divider directly under the header and retain the actual list/content boundary. Inspect the frame at the intended viewport to distinguish a real content inset from empty space around the canvas.

Trace the open panel's placement in the donor. A docked right panel shares the section height and may resize the main column. A floating window or popover sits above content and keeps the underlying layout. Match the donor's trigger, width, divider, shadow, dismissal and scroll owner.

Use the donor's semantic variables for backgrounds, text, icons, dividers and action states. Apply shared spacing, typography, radii and elevation tokens to equivalent surfaces. Verify variants independently, including muted text, focus cues and icon contrast. Select the declared theme IDs by `colorScheme` from `design_get_system`, then pass each selected ID as `theme` when rendering and capturing.

## Check the pilot before scaling

Create **one pilot artboard** with representative content in the most demanding state. Render the saved pilot using `design_render`, then call `design_screenshot_artboard` at its new revision. Place the image beside the primary donor capture at the same viewport and theme. Check frame edges, logo and icons, header height and divider, scroll boundaries, open overlays, typography and content density. Capture the paired theme or narrow viewport when the batch includes it.

Reject the pilot if any of these checks fail.

- Process labels such as `Iteration 1`, `Scenario 1/2`, `360x520` or raw internal feature flags appear as visible product copy. Keep iteration names, scenario IDs and dimensions in descriptors or authoring notes.
- A new wrapper, decorative frame, invented sidebar or unexplained right panel changes the shell.
- Artificial outer margins or padding shrink the section window, or the header divider floats away from its boundary.
- Hardcoded colors, spacing or fonts replace an available token. One theme borrows a literal from the other and loses readability.

Correct the pilot, save, render and compare a fresh screenshot. Once the visual checks pass, reuse that shell and its components across the remaining artboards. Verify representative captures for each changed state, viewport and theme. Report the pilot revision, donor IDs, capture evidence and any state that could not be inspected.

## Artboard review

MCP moves a directly targeted artboard to `in_progress` when an edit changes its source or descriptor. New and duplicated artboards enter the same status. Changes confined to a shared component, shell or stylesheet preserve the artboards' existing approvals. After verification, use `design_set_artboard_approval` with `status: "pending_approval"` for every newly created, edited, or otherwise affected artboard, including shared-component consumers.
