# Extract a design system from a live product

## 1. Choose representative screens

Start with `design_get_project_brief` for the target working copy. Use
`design_query_graph` to find any existing pattern or reference before deciding
what to add. Inspect the live product in an authorized browser session. Sample
the main navigation, a dense content view, a form, and an overlay at their
normal widths. Capture the same states in light and dark themes where available.
Use `extract-taste` if installed to help collect evidence.

## 2. Collect values and identify roles

Read computed styles and CSS custom properties in browser developer tools.
Use screenshots to confirm appearance and hierarchy. Build an inventory with
the screen, viewport, theme, element role, state, and observed value for each
entry. Compare several screens before promoting a value to a shared token.

- **Color and surfaces.** Record the actual palette and semantic roles for
  backgrounds, text, borders, accents, and feedback. Trace elevation from the
  page and panel to cards, popovers, and modals. Record shadow layers, offsets,
  blur, spread, and opacity alongside the surface fills.
- **Typography.** Identify rendered fonts and fallback stacks. Record size,
  weight, line height, and letter spacing for headings, body text, labels,
  and supporting text. Check font licensing before including any files.
- **Spacing and shape.** Measure control heights, insets, gaps, grids, and
  border radii. Check how those values change at a narrower viewport.
- **Interactive states.** Inspect default, hover, keyboard focus, active,
  and disabled states. Record changes in color, outline, elevation, or
  motion and identify the contrast and focus cues that remain visible.
- **Visual grammar.** Describe density, alignment, balance of fills and
  borders, icon weight, and which actions carry emphasis. Distinguish
  patterns seen across screens from one-off treatments.

Record inaccessible states, unavailable themes, and inferred values. Keep
any proposed companion-theme values clearly identified as design decisions.

## 3. Build the canonical system in Helpra Design

Use MCP for all Helpra Design writes. Reuse a writable registered system when
appropriate. To create a system in managed storage, call
`design_create_design_system` with `preset: "minimal-dtcg"` and omit `rootPath`.
Use the returned `systemId` and current system `contentRevision`.

1. Read the system catalog with `design_browse_design_system` and
   `browser.kind: "catalog"`. Read the existing configuration with
   `browser.kind: "file"` and a catalog path. Keep one `system.json` with both
   light and dark themes and the declared token paths.
2. Choose the token operation for the system's storage.
   - **Managed storage.** Use `design_apply_design_system_files` with
     `systemId`, `expectedRevision`, and system-relative `changes`. Include
     the existing `expectedHash` for each file or `null` for a new file.
     Author DTCG JSON with `$type`, `$value`, and supported aliases in the
     configured token sources. Systems with managed token generation
     rebuild the combined `tokens.json` and CSS from those sources.
   - **Other writable registered systems.** Use
     `design_set_design_system_tokens` with `systemId`, `expectedRevision`,
     and typed `patches`. Set `theme` on `color` and `semanticRole` patches.
     Use the document and component operations below.
   - **Read-only systems or sessions.** Use available reads for comparison
     and report the write limitation. Ask the owner to apply changes in an
     authorized writable workspace if needed.

   Share semantic roles across themes and inspect both sets of values. Use
   dimensions for spacing and radii and supported types for typography.
3. Use `design_upsert_ds_doc` with `systemId`, `expectedRevision`, `docPath`,
   and `markdown`. Supply `expectedSha256` for the existing document or
   `null` for a new one. Document the patterns, evidence, token roles,
   interactive states, and exceptions.
4. Use `design_upsert_design_system_component` at the latest system revision.
   Build reusable primitives from demonstrated patterns such as buttons,
   fields, surfaces, and navigation. Use stable component IDs, token-based
   variants, and the supported React or HTML component format. Use each
   write's returned revision for the next system edit.
5. Link the system with `design_set_project_design_system` when needed. Use
   the project `workingCopyId` and its current `expectedRevision` for project
   writes. Create reference mockups using existing shells and shared
   primitives. Call `design_set_artboard_reference` with `isReference: true`
   and a `referenceNote` explaining what each verified artboard demonstrates.

## 4. Verify against the live product

Run `design_validate_design_system` for the system and `design_validate`
for the affected project artboards. Require zero errors. Read the project's
declared theme IDs with `design_get_system`. For a standalone system, use
`design_browse_design_system` with `browser.kind: "file"` and the catalog
path for `system.json`. Select IDs by their `colorScheme` metadata to cover
light and dark where declared.
With no scheme metadata, use the relevant declared theme token layers.
Pass each selected ID explicitly as `theme` to `design_render` and
`design_screenshot_artboard`. Inspect the PNGs at the source viewports
and states.
Compare token roles, hierarchy, typography, control states, and visual density.
Record differences and the evidence for any gaps. After verification, send
every affected artboard to the review queue, including every new reference
mockup. Call `design_set_artboard_approval` with `status: "pending_approval"`
and the current project `expectedRevision` for each artboard.
