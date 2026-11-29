import { inspectedStylePropertySchema, type ComputedNodeStyles, type StylePropertyInspection } from "../../src/contracts/render.js";

/** The contract record is exhaustive; unspecified properties are empty and therefore omitted. */
export function computedStyles(partial: Partial<Record<keyof ComputedNodeStyles, StylePropertyInspection>>): ComputedNodeStyles {
  return Object.fromEntries(inspectedStylePropertySchema.options.map((key) => [
    key, partial[key] ?? { computedValue: "", bindings: [], isHardcoded: null },
  ])) as ComputedNodeStyles;
}
