# Helpra Design

**Helpra Design is a local-first, AI-first design workspace for teams that want to design, review and ship from the same files.** Open a project as a canvas of live HTML or React artboards. Review the real interface in a browser, pin comments to its elements, sketch over screens and move through approvals without losing your place.

## How it works

Your screens, components and tokens live in a portable project. Designers can edit on the canvas, developers can work in Git, and an AI agent can use the Model Context Protocol (MCP) to inspect the same project, read feedback, make scoped edits and validate the result. People make the final approval decision.

## Try the canvas

- Select a frame and press **Play** to use the running interface.
- Pan with the wheel or a right-button drag. Use **Ctrl + wheel** to zoom at the pointer.
- Use **Move** and the smart guides to line up frames. Add a blank artboard, or delete the selected frame and restore it with **Ctrl + Z**.
- Pin a comment to an element, drag out a region or mark it up with the pencil.
- Approve an artboard to fly to the next one awaiting review.
- Open **Admin** in the canvas navigator to see the sign-in and settings artboards in Dark and Light.
- On **Home**, choose **Settings** from the demo profile to try roles, project access, invitations, and access tokens. Your settings reset on reload.

The public demo keeps canvas changes, reviews and discussions in this tab. The open design system uses the editor's Dark and Light palettes, typography, spacing, radii, shadows and component examples.

## Run it locally

Use Node.js 24 or later. Open the editor and connect a compatible client to its local MCP server.

```sh
npx @helpra/design
```

Helpra Design is open source under **Apache-2.0**. Browse the source, local setup instructions and issue tracker on [GitHub](https://github.com/HelpraDev/helpra-design).
