# Helpra Design agent skills

This directory distributes skills for the standalone Helpra Design application:

| Package | Use |
| --- | --- |
| `helpra-design-system/` | One project system, token/rule work and shared component/variant changes |
| `helpra-design/` | Canvas editing, anchored comments, MCP, captures and versioned delivery |
| [`helpra-screen-composition/`](helpra-screen-composition/SKILL.md) | Public screen palette, shared screen constants, preview and authorized delivery |

Run `helpra-design skills install` on Windows, macOS, or Linux. It manages `helpra-design/SKILL.md` and its screen-design, extraction, and comment-anchor references under your home directory. Use `--agents` to select targets, `--status` to inspect the bundle, and `--uninstall` to remove managed files and empty bundle folders. A custom file blocks changes to that agent's copy. Re-run install to complete a partial bundle. Configure the other skills through your agent host.

The optional offer requires terminal stdin, stdout, and stderr. CI and `--no-skills` skip it. The workspace remembers the choice, including an accepted attempt that could not install. Fix permissions and run `helpra-design skills install` to retry. Use `setup` or `connect` to revisit the choice.

Invoke `$helpra-design` for project work, including comments and visual review. Start with `design_get_project_brief` and follow the bundled references. The extraction workflow covers deriving a design system from a live product. Invoke `$helpra-design-system` separately for its dedicated system and library guidance.

Invoke `$helpra-screen-composition` when assembling or editing HTML screens in a project with `component-pool-v1`.

Connect the agent to an authorized Helpra Design MCP service. Discover the available schemas and use MCP for project reads, edits, validation, and captures.

Example request:

> Use $helpra-design to address the primary Button comment across the project. Find all consumers, change the shared variant, inspect both affected canvases and return PNG plus interactive HTML at one revision. Report any untested views.

For a comment-driven example, request the `button-change` guide section through MCP. See [the agent workflow](../docs/agent-workflow.md) for setup and integration.

A successful package check verifies the distributed files. Verify project rendering, inspection, and export in the connected application.
