# Helpra Design agent skills

This directory distributes skills for the standalone Helpra Design application:

| Package | Use |
| --- | --- |
| `helpra-design-system/` | One project system, token/rule work and shared component/variant changes |
| `helpra-design/` | Canvas editing, anchored comments, MCP, captures and versioned delivery |
| [`helpra-screen-composition/`](helpra-screen-composition/SKILL.md) | Public screen palette, shared screen constants, preview and authorized delivery |

Copy each complete directory into the skill directory supported by your agent host, or attach it to that host's project skill configuration. Keep `SKILL.md` with any bundled `references/`, `templates/` and `agents/`. Install `helpra-design` and `helpra-design-system` for comment-driven shared edits. Installation is manual; opening the application does not modify global agent configuration. Hosts without Codex UI metadata may ignore `agents/openai.yaml` and read `SKILL.md` directly.

Invoke `$helpra-design` for project/comment work and `$helpra-design-system` for system or library work. The general skill loads the system procedure in the same agent when shared behavior changes. It does not require a second thread. Both skills read the selected project's manifest-resolved `rules/components.md`; no policy copy is shipped here.

Invoke `$helpra-screen-composition` when assembling or editing HTML screens in a project with `component-pool-v1`.

Connect the agent to an authorized local Helpra Design MCP service, or give it the selected local project files in an authorized environment. Discover the service's actual schemas before use. The application supplies operations; these packages do not install dependencies, start builds from untrusted projects, expose a server, or make another computer's local paths accessible.

Example request:

> Use $helpra-design to address the primary Button comment across the project. Find all consumers, change the shared variant, inspect both affected canvases and return PNG plus interactive HTML at one revision. Report any untested views.

Follow [the reproducible Button workflow](helpra-design/references/button-change.md) and [the agent workflow](../docs/agent-workflow.md). JSON descriptors in each package's `templates/` match format v1; adapt their sample IDs and paths and run the application's validation before use. They are not full source projects and do not supply missing project rules or implementation modules.

A compatible format/API is required. A successful skill-package check proves packaging and template shape, not that a connected application has rendered, inspected or exported a project. Keep those runtime results separate.
