# Helpra Design interface

The editor follows the Helpra design system. Its bundled [palette](../design-system/helpra/tokens.json) defines the screen token values. Portable projects supply their own design-system files and preview runtime.

The editor uses the dark background `#202020`, window `#2c2c2c`, cards `#3c3c3c`, fields `#383838`, line `#454545` and copper brand `#d37451`. Window, card, control and detail radii follow the supplied 17/13/8/6px hierarchy. Navigation rows, selected rows, tabs, content panels and typed text fields stay flat. Filled actions use the exact short Helpra lift shadow; the user's correction explicitly rejects broad dark halos.

Fields, cards, menus, panels and auth illustrations have no decorative strokes. Surface fills and spacing establish structure; floating surfaces use their token shadow. The line token is reserved for headers and list/content column boundaries. Keyboard focus and active selection remain visible in copper.

Original Inter Latin and Cyrillic variable font files from the supplied export are bundled locally with their OFL license. The upstream version of those files is not asserted. Editor headings and controls use Inter; Georgia is confined to the canonical Helpra wordmark. Product micro-headings use normal Russian capitalization. The editor makes no external font requests.

Narrow editor surfaces use 15px reading and label text, 16px fields and at least 13px compact metadata. Action pairs stack inside contextual overlays; navigation and long content scroll within their panels. Token tables retain horizontal scrolling and exact unbroken values. Table rows use spaced fills rather than separator lines; normal content sections are separated by space.

One thin project header leaves the remaining window for the canvas. Compact floating controls provide canvas/page selection, zoom/view and six real tools. Navigation, inspector and comments open on request as closeable overlays; opening them does not resize the workspace or reset its camera. Project actions and secondary views remain available through the project menu. There are no placeholder provider controls or vector-editing tools.

Text and Note tools place real page-local objects on empty canvas. Text, position, width and formatting persist in the owning page descriptor through the same revision-checked service operations used by HTTP and MCP. Plain text stays selectable and sharp; notes use a filled Helpra surface. Selection preserves whether the properties panel is open; the settings button explicitly opens it. Dirty drafts retain their original revision and remain recoverable if an agent changes or deletes the object or its page. All pages is for overview; creation requires a chosen page.

The chosen page filters the frames on the common pan/zoom surface; an explicit All pages option includes all stored page groups. Filtering does not change source descriptors. Where page-local group bounds overlap, deterministic display offsets separate groups without changing source positions. Frame selection preserves the common camera. Fitting the canvas, focusing a group and fitting a frame are explicit camera actions; camera and frame selection survive reload.

Each displayed frame uses its real sandboxed HTML/React document. A bounded queue admits at most two render requests at once, prioritizes the selected and visible frames, and keeps records attached to their frame identity. Frame selection and mode changes preserve mounted documents and prototype state. Loading and failed frames remain selectable, without replacing authored content with screenshot thumbnails. Text and SVG scale up to 800%; raster assets retain their native resolution. An optional live comparison is placed beyond the scene bounds. Source revisions, render IDs and discussion versions remain separate.

Right-button dragging pans the canvas from both its background and live previews. The preview bridge sends screen coordinates so moving or scaling the iframe cannot feed back into the drag delta. Pointer identity and button state bound each gesture; release, cancellation, capture loss and blur clear it. Left-button prototype interactions and logical region selection remain separate.

Ctrl+wheel changes editor zoom at the pointer over both canvas and live preview. Ordinary wheel retains scrolling; popup forms keep their native scroll and text context menu. The header's comment icon enters placement mode, while its separate right-hand chevron opens the discussion list.

The control token stays in trusted browser memory. Preview is a sandboxed separate origin; the renderer's browser-safe bridge validates source window, exact origin, channel, render and schema. Mode changes preserve the iframe. Region selection converts displayed coordinates to logical document CSS pixels once, including reported scroll once. Captures identify scenario replay versus managed exact state; a saved replay is never presented as an exact interactive tab capture.

Comment targets identify the observed instance or region. Pins use live geometry from the matching frame/render/revision and its current scroll. Unresolved anchors remain visible in the comments list without invented positions. A compact anchored composer and thread popup share persisted identity with the floating comments list. Author initials, times and reply counts derive from actual stored data. Advanced scope, requirements and evidence stay behind disclosure.

Change scope identifies the shared component, variant, token, artboard or project. An inner generated control may inherit shared scope only from a statically confirmed ancestor reported by the service. Handoff copies exact context and never starts an agent. Human review resolves or reopens versioned threads.

Addressed discussions display the exact persisted validation report named by the agent receipt, including performed checks and usage coverage. The same read-only operation lists immutable changes from the observed revision to the addressed revision and retrieves before/after text for an explicitly selected changed file. Missing history, missing evidence and binary or oversized files remain visible as unavailable states. A fresh project validation is a separate action.

Usage queries share one component/working-copy/revision-bound cursor owner. Topology navigation exhausts every context page before validating a selected or linked artboard. Reply state belongs to one thread identity; selecting a new region clears the previous node's shared scope and deep-link parameters.
