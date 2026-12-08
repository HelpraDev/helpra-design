import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import type {
  SystemBrowserCatalog,
  SystemBrowserResult,
} from "../../src/contracts/system-browser.types.js";
import { jsonValueSchema } from "../../src/contracts/common.js";
import { DesignClient } from "../../src/ui/api.js";
import { systemResultSchema } from "../../src/ui/models.js";
import { RULE_NAMES } from "../../src/contracts/system.constants.js";
import {
  systemAssets,
  systemComponents,
  systemSections,
} from "../../src/ui/system/systemCatalog.js";
import { createSystemBrowserSource } from "../../src/ui/system/systemBrowserSource.js";
import { createSystemReadQueue } from "../../src/ui/system/systemReadQueue.js";
import {
  resolveTokenValue,
  tokenGroups,
} from "../../src/ui/system/systemTokens.js";

const revision = `sha256:${"a".repeat(64)}`;
const hash = `sha256:${"b".repeat(64)}`;
const project = {
  projectId: "project-fixture",
  workingCopyId: "copy-fixture",
  contentRevision: revision,
};
const file = {
  path: "design-system/README.md",
  hash,
  size: 7,
  mimeType: "text/markdown",
  text: true,
};
const catalog: SystemBrowserCatalog = {
  kind: "catalog",
  manifest: null,
  tokens: null,
  files: [file],
  previews: [],
};
const result: SystemBrowserResult = {
  ...project,
  systemDigest: hash,
  browser: catalog,
};
afterEach(() => vi.restoreAllMocks());

describe("content-driven system sections", () => {
  test("native-only fallback uses compiled values only from the catalog revision", () => {
    const native = systemResultSchema.parse({
      contentRevision: revision,
      system: {
        schemaVersion: 1,
        id: "system-fixture",
        name: "Saved native",
        tokenProfile: "dtcg-2025.10-core-v1",
        tokens: {
          foundation: "design-system/foundation.json",
          light: "design-system/light.json",
          dark: "design-system/dark.json",
        },
        requiredRoles: [],
        extensions: {},
        rules: Object.fromEntries(
          RULE_NAMES.map((key) => [
            key,
            { path: `design-system/rules/${key}.md`, status: "ready" },
          ]),
        ),
      },
      components: [],
      rules: {
        profile: "fixture",
        complete: true,
        ready: 0,
        total: 0,
        sections: [],
        diagnostics: [],
        substantiveReview: "not-performed",
      },
      tokenBuild: {
        light: {
          theme: "light",
          catalog: [
            {
              path: "spacing.saved",
              type: "dimension",
              value: "9px",
              cssName: "--saved",
              cssValue: "9px",
              source: "design-system/foundation.json",
            },
          ],
          css: "",
          diagnostics: [],
          passed: true,
        },
        dark: {
          theme: "dark",
          catalog: [],
          css: "",
          diagnostics: [],
          passed: true,
        },
        passed: true,
      },
    });
    expect(
      systemSections(catalog, native, revision).find(
        (section) => section.kind === "tokens",
      )?.group?.tokens[0],
    ).toMatchObject({
      name: "spacing.saved",
      value: { light: "9px", dark: "9px" },
    });
    expect(
      systemSections(catalog, native, hash).filter(
        (section) => section.kind === "tokens",
      ),
    ).toEqual([]);
    expect(
      systemSections(catalog, native).filter(
        (section) => section.kind === "tokens",
      ),
    ).toEqual([]);
  });

  test("source keys define navigation order; custom groups appear and removed or empty groups disappear", () => {
    const original = {
      name: "Fixture",
      meta: { status: "saved" },
      spacing: { tokens: [{ name: "gap", value: "9px" }] },
      futureScale: {
        label: "Будущая шкала",
        tokens: [{ name: "level", value: { light: "one", dark: "two" } }],
      },
      empty: { tokens: [] },
      radius: { tokens: [{ name: "corner", value: "3px" }] },
    };
    const source = {
      ...catalog,
      files: [],
      tokens: { path: "design-system/tokens.json", hash, data: original },
    };
    expect(
      systemSections(source, null).map((section) => section.label),
    ).toEqual(["Отступы", "Будущая шкала", "Скругления"]);
    const { spacing: _removed, ...changed } = original;
    expect(
      systemSections(
        { ...source, tokens: { ...source.tokens, data: changed } },
        null,
      ).map((section) => section.label),
    ).toEqual(["Будущая шкала", "Скругления"]);
    expect(systemSections({ ...catalog, files: [] }, null)).toEqual([]);
  });

  test("unknown nested values remain useful source rows and aliases resolve without replacing authored values", () => {
    const groups = tokenGroups(
      {
        extension: { nested: { sample: { value: "saved" } } },
        color: {
          tokens: [
            { name: "base", value: { light: "#ffffff", dark: "#202020" } },
            { name: "alias", value: { light: "{base}", dark: "{base}" } },
          ],
        },
      },
      null,
    );
    expect(groups[0]?.tokens[0]).toMatchObject({
      name: "nested",
      value: { sample: { value: "saved" } },
    });
    const tokens = new Map(
      groups.flatMap((group) =>
        group.tokens.map((token) => [token.name, token] as const),
      ),
    );
    expect(resolveTokenValue(tokens.get("alias")?.value, "dark", tokens)).toBe(
      "#202020",
    );
    expect(tokens.get("alias")?.value).toEqual({
      light: "{base}",
      dark: "{base}",
    });
  });

  test("bundled tokens and provider metadata expose compound groups, typography and unlisted Cover", async () => {
    const original = JSON.parse(
      await readFile(
        new URL("../../design-system/helpra/tokens.json", import.meta.url),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const manifest = jsonValueSchema.parse(
      JSON.parse(
        await readFile(
          new URL("../fixtures/provider-preview/manifest.json", import.meta.url),
          "utf8",
        ),
      ),
    );
    const sections = tokenGroups(original, null);
    expect(sections.map((group) => group.key)).toEqual(
      Object.keys(original).filter(
        (key) => !["name", "version", "meta"].includes(key),
      ),
    );
    expect(sections.find((group) => group.key === "type")).toMatchObject({
      view: "typography",
      count: 18,
    });
    expect(
      sections.find((group) => group.key === "shadow")?.tokens[0]?.value,
    ).toHaveProperty("dark");
    const source: SystemBrowserCatalog = {
      ...catalog,
      manifest: { path: "design-system/manifest.json", hash, data: manifest },
      previews: [
        {
          id: "cover",
          path: "design-system/components/Cover/preview.html",
          name: "Cover",
          listed: false,
          width: 960,
          height: 288,
        },
      ],
      files: [
        {
          ...file,
          path: "design-system/assets/Logos/helpra-mark.svg",
          mimeType: "image/svg+xml",
        },
      ],
    };
    expect(systemSections(source, null)[0]?.kind).toBe("overview");
    expect(systemComponents(source).map(({ name }) => name)).toEqual(["Button"]);
    expect(systemAssets(source)[0]).toMatchObject({
      name: "Logos",
      paths: ["design-system/assets/Logos/helpra-mark.svg"],
    });
  });
});

describe("saved source identity and bounded reads", () => {
  test("rejects a catalog from another working copy, project or revision", () => {
    const client = new DesignClient("synthetic", "http://127.0.0.1:4444");
    for (const changed of [
      { workingCopyId: "copy-other" },
      { projectId: "project-other" },
      { contentRevision: hash },
    ])
      expect(() =>
        createSystemBrowserSource(
          client,
          project,
          { ...result, ...changed },
          new AbortController().signal,
        ),
      ).toThrow("другой версии");
  });

  test("deduplicates selectors, refuses mismatched digest/member responses and lets failed reads retry", async () => {
    const client = new DesignClient("synthetic", "http://127.0.0.1:4444");
    const selected: SystemBrowserResult = {
      ...result,
      browser: {
        kind: "file",
        file,
        text: "fixture",
        resource: {
          id: "resource-fixture",
          url: "/api/resources/resource-fixture",
        },
      },
    };
    const operation = vi
      .spyOn(client, "operation")
      .mockResolvedValueOnce({ ...selected, systemDigest: revision })
      .mockResolvedValueOnce({
        ...selected,
        browser: { ...selected.browser, file: { ...file, hash: revision } },
      })
      .mockResolvedValue(selected);
    const source = createSystemBrowserSource(
      client,
      project,
      result,
      new AbortController().signal,
    );
    await expect(source.file(file.path)).rejects.toThrow("другой версии");
    await expect(source.file(file.path)).rejects.toThrow("не совпадает");
    expect(
      await Promise.all([source.file(file.path), source.file(file.path)]),
    ).toEqual([selected.browser, selected.browser]);
    expect(operation).toHaveBeenCalledTimes(3);
    expect(operation.mock.calls[2]?.[1]).toMatchObject({
      workingCopyId: project.workingCopyId,
      contentRevision: revision,
    });
    await expect(source.file("design-system/missing.md")).rejects.toThrow(
      "отсутствует",
    );
    expect(operation).toHaveBeenCalledTimes(3);
  });

  test("admits only two source/resource reads at a time and aborts queued work", async () => {
    const controller = new AbortController(),
      queue = createSystemReadQueue(controller.signal);
    let release = () => {},
      active = 0,
      peak = 0;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const jobs = Array.from({ length: 8 }, () =>
      queue.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await gate;
        active -= 1;
      }),
    );
    await vi.waitFor(() => expect(active).toBe(2));
    release();
    await Promise.all(jobs);
    expect(peak).toBe(2);
    const next = new AbortController(),
      cancelled = createSystemReadQueue(next.signal);
    let finish = () => {};
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = cancelled.run(() => pending),
      second = cancelled.run(() => pending);
    const queued = cancelled.run(async () => "never");
    const rejection = expect(queued).rejects.toBeDefined();
    next.abort();
    await rejection;
    finish();
    await Promise.all([first, second]);
    await expect(cancelled.run(async () => "never")).rejects.toBeDefined();
  });
});
