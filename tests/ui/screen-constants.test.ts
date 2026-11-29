import { describe, expect, test, vi } from "vitest";
import { ApiError } from "../../src/ui/ApiError.js";
import {
  readScreenConstants,
  screenConstantEntries,
  screenConstantMatches,
} from "../../src/ui/system/screenConstants.js";
import { screenConstantSpelling, SCREEN_CONSTANTS_PATH } from "../../src/contracts/screen-constants.js";

const hash = `sha256:${"a".repeat(64)}`;
const project = {
  projectId: "project-fixture",
  workingCopyId: "copy-fixture",
  contentRevision: hash,
};
const source = (content: string) => ({
  ...project,
  chunk: {
    path: SCREEN_CONSTANTS_PATH,
    hash,
    offset: 0,
    complete: true,
    encoding: "utf8",
    content,
  },
});

describe("saved screen constants in the design system", () => {
  test("reads only the registry from the displayed revision", async () => {
    const operation = vi.fn().mockResolvedValue(source('{"spacing.12":"12px"}'));
    const signal = new AbortController().signal;
    const result = await readScreenConstants({ operation }, project, signal);
    expect(operation).toHaveBeenCalledWith("design_get_context", {
      workingCopyId: project.workingCopyId,
      contentRevision: project.contentRevision,
      detail: "files",
      read: "full",
      paths: [SCREEN_CONSTANTS_PATH],
    }, expect.anything(), signal);
    expect(result?.constants).toEqual({ "spacing.12": "12px" });
    expect(result?.source).toBe('{"spacing.12":"12px"}');
  });

  test("leaves legacy projects without a registry and preserves real errors", async () => {
    const operation = vi.fn().mockRejectedValueOnce(new ApiError("missing_reference", "Missing file"))
      .mockRejectedValueOnce(new ApiError("snapshot_unavailable", "Damaged snapshot"));
    const signal = new AbortController().signal;
    await expect(readScreenConstants({ operation }, project, signal)).resolves.toBeNull();
    await expect(readScreenConstants({ operation }, project, signal)).rejects.toThrow("Damaged snapshot");
  });

  test("rejects a registry from another revision or invalid registry data", async () => {
    const operation = vi.fn()
      .mockResolvedValueOnce({ ...source("{}"), contentRevision: `sha256:${"b".repeat(64)}` })
      .mockResolvedValueOnce(source('{"shadow":{"dark":"none"}}'));
    const signal = new AbortController().signal;
    await expect(readScreenConstants({ operation }, project, signal)).rejects.toThrow("другой ревизии");
    await expect(readScreenConstants({ operation }, project, signal)).rejects.toThrow("Некорректная константа");
  });

  test("identifies CSS samples by ID or value and searches both case-insensitively", () => {
    const entries = screenConstantEntries({
      "surface-dark": "#202020",
      "constant-1": "0 2px 6px rgba(0,0,0,.14)",
      "padding-compact": "8px 12px",
      "radius-card": "16px",
      "constant-2": "320px",
      "font-weight-label": "600",
      "letter-spacing-dense": "-0.04em",
      "gradient-app": "linear-gradient(red, blue)",
      "literal-color": "rebeccapurple",
      "historical.color.toolbar-shadow.000": "#242424",
      "historical.word-spacing.action.000": "0.2em",
      "historical.control-size.panel-min-height.000": "380px",
      "system.font-ui.variant.inter.000": "\"Inter\", sans-serif",
    });
    expect(Object.fromEntries(entries.map(({ id, category }) => [id, category]))).toEqual({
      "surface-dark": "color",
      "constant-1": "shadow",
      "padding-compact": "spacing",
      "radius-card": "radius",
      "constant-2": "size",
      "font-weight-label": "type",
      "letter-spacing-dense": "type",
      "gradient-app": "other",
      "literal-color": "color",
      "historical.color.toolbar-shadow.000": "color",
      "historical.word-spacing.action.000": "type",
      "historical.control-size.panel-min-height.000": "size",
      "system.font-ui.variant.inter.000": "type",
    });
    expect(entries.filter((entry) => screenConstantMatches(entry, "  SURFACE-DARK  ")).map(entry => entry.id)).toEqual(["surface-dark"]);
    expect(entries.filter((entry) => screenConstantMatches(entry, "RGBA")).map(entry => entry.id)).toEqual(["constant-1"]);
    expect(entries.filter((entry) => screenConstantMatches(entry, "скругления")).map(entry => entry.id)).toEqual(["radius-card"]);
    expect(entries.find(entry => entry.id.includes("panel-min-height"))?.property).toBe("height");
    expect(entries.find(entry => entry.id.includes("font-ui"))?.property).toBe("font-family");
  });

  test("keeps recommended shadows separate from archive CSS and searches resolved aliases", () => {
    const entries = screenConstantEntries({
      "shadow.lift.light": "[[hd-token:shadow.shared]]",
      "shadow.shared": "0 1px 2px #ccc",
      "shadow.lift.light.variant.legacy": "0 1px 2px #CCCCCC",
      "historical.box-shadow.card.legacy": "0 3px 4px #ccc",
      "color.surface.shadow-dark": "#242424",
      "shadow.stale": "[[hd-token:shadow.missing]]",
    });
    expect(entries.find(entry => entry.id === "shadow.lift.light")).toMatchObject({
      category: "shadow", property: "box-shadow", value: "0 1px 2px #ccc", archived: false,
    });
    expect(entries.filter(entry => entry.archived).map(entry => entry.id)).toEqual([
      "historical.box-shadow.card.legacy", "shadow.lift.light.variant.legacy",
    ]);
    expect(entries.find(entry => entry.id === "color.surface.shadow-dark")?.category).toBe("color");
    expect(entries.find(entry => entry.id === "shadow.stale")?.value).toBeNull();
    expect(entries.filter(entry => screenConstantMatches(entry, "0 1px 2px #ccc")).map(entry => entry.id)).toEqual([
      "shadow.lift.light", "shadow.lift.light.variant.legacy", "shadow.shared",
    ]);
  });

  test("uses archive CSS spelling until the underlying shared constant changes", () => {
    const css = "0 1px 3px #000";
    const original = "0px 1px 3px #000000";
    const variant = "shadow.lift.light.variant.original";
    const values = { "shadow.lift.light": css, [variant]: screenConstantSpelling("shadow.lift.light", css, original) };
    expect(screenConstantEntries(values).find(entry => entry.id === variant)?.value).toBe(original);
    expect(screenConstantEntries({ ...values, "shadow.lift.light": "0 3px 6px #000" })
      .find(entry => entry.id === variant)?.value).toBe("0 3px 6px #000");
  });
});
