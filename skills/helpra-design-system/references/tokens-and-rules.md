# Tokens and rules

Read the installed application's supported DTCG 2025.10 profile before adding token values. A restricted profile does not imply full DTCG support. Use only supported explicit types and alias forms. Resolve aliases and check cycles, missing references and type compatibility.

Foundation values and semantic roles belong in the system's JSON token sources. Light and dark themes are modes of one system. Keep corresponding semantic roles consistent between themes. Add component tokens only when a real component contract needs them. Generated CSS belongs in cache; change JSON, then regenerate through the application.

Before changing a token, inspect its known consumers. A request about one Button variant may need that variant's implementation or a component token instead of a foundation change with unrelated consumers.

The system has 13 rule sections: principles, colors, typography, layout, surfaces, assets, interaction, patterns, components, content, accessibility, motion and themes. Preserve the schema's `draft`, `ready` and `not-applicable` states. Explain each `not-applicable` section. Keep `components.md` present for a complete system.

Structural completeness means the files, references and statuses validate. It does not prove that the design decisions are useful, the text is substantive or all accessibility requirements hold. Review relevant rules against actual components and values. Describe a specific gap instead of claiming “100% complete.” An unfinished motion policy need not block a static text edit.

Use token names in Markdown rather than maintaining a second numeric palette. Verify fonts and assets from available files, license information and rendered output. If font loading, motion timing or compatibility was not checked, say so.
