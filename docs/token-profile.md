# Token and rule profile

The pinned token profile is `dtcg-2025.10-core-v1`. It is a restricted implementation of the [DTCG Format Module 2025.10](https://www.designtokens.org/tr/2025.10/format/) and [Color Module 2025.10](https://www.designtokens.org/tr/2025.10/color/). It does not claim full DTCG conformance. The profile is intentionally independent of canvas, page, theme and density.

The single `system.json` references three distinct JSON files. The foundation document has exactly one `foundation` root. Each theme document has exactly one `semantic` root. Light and dark semantic documents define the same role paths and types. `requiredRoles` can use `color.text` or `semantic.color.text`. Both layers must be nonempty. Themes may choose different semantic values and aliases; they cannot silently override foundation definitions.

Supported token properties are `$type`, `$value`, `$description` and nested groups. A group may supply inherited `$type`. Names contain letters, digits, underscore and hyphen. Duplicate JSON keys are rejected before JSON flattening. The following complete literal values are supported:

| Type | Profile value |
| --- | --- |
| `color` | sRGB object: `colorSpace: "srgb"`, three numeric components in 0..1, optional alpha in 0..1 and six-digit hex fallback |
| `dimension` | `{ "value": number, "unit": "px" or "rem" }` |
| `number` | finite number |
| `fontFamily` | nonempty string or nonempty array of nonempty strings |
| `fontWeight` | number in 1..1000 or a DTCG predefined weight alias |
| `duration` | nonnegative finite value with `ms` or `s` unit |
| `cubicBezier` | four finite numbers; first and third values in 0..1 |

Complete-token aliases use `{foundation.color.ink}` or `{semantic.color.text}`. Chained aliases are resolved, checked for cycles and checked against the declared final type. Missing references, type errors and semantic role gaps have a source path, token pointer and theme diagnostic. Composite types, other color spaces, `none` components, JSON Pointer/property references, `$extends`, `$root` and other unsupported properties are rejected explicitly. They are not silently approximated.

`compileDesignTokens(system, files)` returns light/dark compilation results. `DesignService.compileTokens(workingCopyId, theme, revision?)` compiles one immutable source revision and writes successful generated CSS only below `.system/cache/tokens/`. Failed compilation returns empty CSS and structured diagnostics. CSS names use `--hd-` followed by the token path converted to lowercase kebab case; name collisions fail compilation. The catalog comes from the same resolved JSON and includes original path/type/source, resolved value, CSS name/value and alias. Generated CSS is rebuildable output; edit JSON tokens to change it.

The fixed `helpra-rules-v1` profile requires 13 Markdown sections: principles, colors, typography, layout, surfaces, assets, interaction, patterns, components, content, accessibility, motion and themes. Each record in `system.json` has a path and a status: `draft`, `ready`, or `not-applicable`. A not-applicable section needs a nonempty reason and an existing nonempty file. `components.md` is always required for complete coverage. The structural report checks files, local Markdown links, token links such as `[text](token:semantic.color.text)` and `var(--hd-...)` references. Literal palettes trigger a consistency-review warning; JSON remains the sole numeric source.

A complete structural report does not prove useful design policy, contrast quality, font availability or motion suitability. The report explicitly says substantive review was not performed. Draft motion or another unfinished rule remains visible without failing an unrelated static text operation. Agents must disclose relevant incompleteness and validate the applicable behavior.
