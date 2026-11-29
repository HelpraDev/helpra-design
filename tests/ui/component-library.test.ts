import { describe, expect, test } from "vitest";
import type { Component } from "../../src/contracts/system.js";
import { isNativeComponent, variantUsageCounts } from "../../src/ui/componentLibrary.js";
import type { Usages } from "../../src/ui/models.js";

const component = (id: string, name: string, path: string, kind: "react" | "html" = "react") =>
  ({ id, name, source: { kind, path, exportName: name } }) as unknown as Component;

describe("native shared component library", () => {
  test("identifies React definitions beneath the components root", () => {
    expect(isNativeComponent(component("component-button", "Button", "components/button/Button.tsx"))).toBe(true);
    expect(isNativeComponent(component("legacy-card", "Card", "design-system/helpra/card.tsx"))).toBe(false);
    expect(isNativeComponent(component("html-card", "Card", "components/card/card.html", "html"))).toBe(false);
  });

  test("counts literal variant usages per declared variant", () => {
    const usages = [{ variant: "primary" }, { variant: "primary" }, { variant: "unknown" }, {}] as Usages["usages"];
    expect(Object.fromEntries(variantUsageCounts(["primary", "secondary"], usages) ?? [])).toEqual({ primary: 2, secondary: 0 });
    expect(variantUsageCounts(["primary"], undefined)).toBeNull();
  });
});
