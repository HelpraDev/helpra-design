import type { Component } from "../contracts/system.js";
import type { Usages } from "./models.js";

/** The single `@helpra/ui` entry resolves to React sources beneath the project's `components/` root. */
export const NATIVE_LIBRARY = "@helpra/ui";

export function isNativeComponent(component: Pick<Component, "source">): boolean {
  return component.source.kind === "react" && component.source.path.startsWith("components/");
}

/** Literal variant instances found by the usage index, per declared variant. */
export function variantUsageCounts(variants: readonly string[], usages: Usages["usages"] | undefined): Map<string, number> | null {
  if (!usages) return null;
  const counts = new Map(variants.map((variant) => [variant, 0]));
  for (const usage of usages)
    if (usage.variant !== undefined && counts.has(usage.variant)) counts.set(usage.variant, (counts.get(usage.variant) ?? 0) + 1);
  return counts;
}
