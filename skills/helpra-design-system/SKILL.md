---
name: helpra-design-system
description: Create or change the single Helpra Design project system, its tokens, rules, shared components and named variants. Use for changes that affect shared visual or interaction behavior across canvases.
---

# Helpra Design System

Work on the project's existing system and real shared implementation. This package is distributable; loading it does not install software, register project roots, run project commands, or authorize publication.

## Begin with the project

1. Open `design.manifest.json` or obtain `design_get_context`. Confirm `projectId`, the current working copy and `contentRevision`.
2. Resolve the manifest's one design-system root and one component-library root. Read `system.json` and the actual `rules/components.md` beneath that system root. That file owns shared-component policy for both Helpra Design skills. Do not embed a second policy in skill packages.
3. Read only the rules, component descriptors, implementation modules and token files needed for the request. If the system or a required rule is absent, report the specific gap. Do not silently substitute another system.
4. Before editing shared source, inspect the selected definition and find all known usages across every canvas, including unopened pages. Keep the usage revision and warnings. [Coverage](references/coverage.md) explains what the result can prove.

## Choose the smallest supported change

Read [component contract](references/component-contract.md) for definitions, variants, source mapping and conflicts. A comment's selected `target` is evidence of where feedback arose; its `changeScope` states which shared source should change. They are separate.

Group compatible feedback before editing. Conflicting requirements for the same property and scope need a decision before that property changes; continue independent work when possible. Use an existing named variant, a new named variant or a specialized component for an intentional exception. Inspect token consumers before selecting a wider token change.

For token or rule work, read [tokens and rules](references/tokens-and-rules.md). Do not invent missing fonts, easing, licenses, browser support or compatibility claims.

## Apply and demonstrate

Use the host's actual optimistic write contract. Preserve unrelated edits; refresh on a revision/hash conflict and inspect the returned diff. A new working copy is a separate source-writer context, even when it has the same project ID.

After editing the shared source, invalidate affected consumers through the application's operation, validate, then render the affected states and inspect the returned images. Follow [validation](references/validation.md). A successful import/build is not visual evidence or interaction evidence.

Report the source revision, scope, found usages, rebuilt consumers, visually inspected views, exercised interactions, unknown dependencies and remaining gaps separately. Mark a review thread addressed only through the version-checked review workflow; a human resolves or reopens it.

## Templates

The `templates/` descriptors are starting points for project files. Adapt IDs and paths to the actual project and validate with the installed application's schemas before adding them. They do not supply or replace project policy or component source.
