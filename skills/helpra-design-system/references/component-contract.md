# Component contract

Read the project's `rules/components.md` before choosing a shared-change strategy. It is the authoritative policy; this reference describes the inspection workflow rather than supplying a replacement policy.

Inspect `component.json`, its README, source/module reference, exported symbol, variants, base components and examples. A component may reference an existing application's implementation; keep that reference instead of copying its TSX. For React, verify a real import of the shared implementation. For HTML, verify a real ES module/template/Web Component relationship. A `data-component` label on copied markup is insufficient.

Distinguish the definition from each usage. Retain source file/hash, mapping revision and warnings. Do not invent an exact line, export mapping or “verified” status from visual resemblance. Use the nearest confirmed component and disclose missing mapping.

For a requested difference, inspect existing named variants first. A new variant or specialized composition needs a clear purpose, props, applicable states, limitations and a real implementation relationship to its base. A descriptor alone does not create a working component. Keep stable IDs across renames; update explicit mappings when refactoring anchors.

Before applying common changes, group relevant open feedback by component, variant and property. Compatible requirements can share one change. Two incompatible values for the same property in the same scope are a conflict. Surface the conflicting threads and proposed scope; do not silently apply whichever was read last. Different intentional behaviors can be represented by named variants when that matches the user's request.
