# Portable native component library

The template supplies React source for all 23 entries in the Helpra component manifest. Each component has a descriptor, a source module, a README and a default-exported example per declared variant. The 51 examples include native controls with editable state, a modal with focus management and a navigable shell. Use the named values and types from `components/index.ts` as the public API.

## Install in a portable project

1. Use the target project's pinned design-system mirror. The template reads `design-system/tokens.css`, its local fonts and `design-system/components/bundle.css`. The editor's 106-file reference export lacks the derived token stylesheet. Preserve both the reference and the catalog lock.
2. From the editor checkout, set `project` to the target portable project root (the directory with `design.manifest.json`). For an empty component library, copy the complete tree with the command below. For an existing library, compare file paths, component IDs, example IDs and existing barrel exports first. Merge named exports and reconcile collisions with the owner of the target project. Existing IDs may already anchor review history.

   ```sh
   cp -R templates/native-components/components/. "$project/components/"
   ```

3. The manifest's `components` field points to `components`. Keep shared source files and the barrel directly under that directory. The loader treats each immediate non-hidden subdirectory as a component with a required `component.json`.
4. An artboard can use an example's React entrypoint path and default export. Give the artboard its own stable ID, distinct from the example ID, and register it on its page. Consumers import from `@helpra/ui`. The template tsconfig maps that name for TypeScript in the editor checkout. Projects ship ordinary files and need no package installation. The editor owns React, its JSX runtime and the exact lucide-react dependency.

## Components and example entrypoints

Each variant name below is the basename of its TSX file under the component’s `examples/` directory.

| Component | Example variants |
| --- | --- |
| [AppShell](components/app-shell/README.md) | default |
| [AppState](components/app-state/README.md) | panel, screen, list, form |
| [Badge](components/badge/README.md) | neutral, accent, success, warning, danger |
| [Button](components/button/README.md) | primary, secondary, ghost, add |
| [Card](components/card/README.md) | sm, md |
| [Composer](components/composer/README.md) | default, compact |
| [HelpraLogo](components/helpra-logo/README.md) | default, compact |
| [HelpraMascot](components/helpra-mascot/README.md) | default, thinking, loading |
| [Input](components/input/README.md) | default, invalid |
| [MetricGrid](components/metric-grid/README.md) | default |
| [Modal](components/modal/README.md) | default |
| [PanelResizeHandle](components/panel-resize-handle/README.md) | default |
| [ProfileAvatar](components/profile-avatar/README.md) | sm, md |
| [RowCard](components/row-card/README.md) | default, current |
| [Select](components/select/README.md) | default |
| [ShellNavIconGraphic](components/shell-nav-icon-graphic/README.md) | home, settings |
| [Skeleton](components/skeleton/README.md) | text, title, block, circle, card |
| [StatusBadge](components/status-badge/README.md) | neutral, success, warning, danger |
| [StepIndicator](components/step-indicator/README.md) | default |
| [Table](components/table/README.md) | scroll, stack |
| [Tabs](components/tabs/README.md) | default |
| [Textarea](components/textarea/README.md) | default |
| [Window](components/window/README.md) | default, detached |

## Source and scope

- Adapted from the Business UI source: AppShell, AppState, Badge, Button, Card, HelpraLogo, Input, MetricGrid, Modal, PanelResizeHandle, ProfileAvatar, Select, ShellNavIconGraphic, StatusBadge, Table and Tabs. Form IDs, field messages, class composition, brand geometry and resize logic live inside the portable library. The scrollbar is a separate shell-local module.
- Implemented from the design-system markup, styles and documented props: Composer, HelpraMascot, RowCard, Skeleton, StepIndicator, Textarea and Window. The template uses the pinned CSS and local Inter files. The provider JavaScript bundle, its React globals, demo bootstrap and Business CSS entrypoint are excluded. Cover is a reference page outside the component manifest.
- AppShell takes navigation items or sections, active ID, profile content and selection callbacks from its caller. The example owns its selection in React state. Resizing, focus, narrow-screen layout and scrolling are local UI behavior. The theme action appears when the caller supplies a callback or a custom action. The preview owner controls the document theme.
- The library omits the Business workspace navigation factory, fixed destination IDs, badge map and ID validator. Nav controls call back with an opaque ID. Routing, unread policy, tenant/account context, authorization, session state, telemetry, storage, clipboard, external link handling and backend clients are outside this API.
- The native shell follows the source package's flat/grouped navigation and the canonical navigation icon set. Additional design-bundle APIs such as custom title icons, explicit drawer selection, mobile bar actions, unread marks, page context actions and the global context-menu provider are outside this port. Resize hooks are implementation details. The standalone tooltip, form feedback, theme toggle and date/time picker utilities in the provider declarations are outside the 23 manifest entries. Composer sends to its callback. Delivery, attachments and recipient/channel selection belong to its consumer. Status and permission components display caller-provided state.
- Source descriptors are `mapped`. Example-to-source usage evidence applies to the saved native project. Imported HTML screens retain their original provenance.

## Acceptance with Backend A4

Each example imports its component directly so the usage index follows only the sources that artboard needs. The saved-project test exercises `design_get_system` and `design_find_usages`. TypeScript and ordinary Vite can resolve the alias. Complete the following checks on the integrated backend.

1. Render an artboard importing Button and an icon-using component through `@helpra/ui`. Check the saved member closure, controlled Vite and static usage resolution against the same named re-export from `components/index.ts`. Verify the literal variant and artboard/source identity through the public operations. Check a cold build, cache reuse and both themes with real styles and fonts.
2. Resolve only the public lucide-react entry from the editor installation and keep one React peer. Exercise the renderer's existing negative checks for unapproved imports and modified saved members. Check the offline render and preview allowlist with no project dependencies installed.
3. Run the integrated container budget checks in [the infrastructure audit](../../docs/native-component-infra.md) with the target catalog before release.
