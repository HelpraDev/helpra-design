import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { artboardSchema } from "../../src/contracts/project.js";
import type { ServiceIdentity } from "../../src/contracts/service.types.js";
import type { PublicationMetadata } from "../../src/contracts/publication.types.js";
import { DesignClient } from "../../src/ui/api.js";
import {
  contextSchema,
  projectSchema,
  registrySchema,
  renderSchema,
} from "../../src/ui/models.js";
import { validatePreviewRecord } from "../../src/ui/previewRecord.js";
import { publicationSummary } from "../../src/ui/publicationPresentation.js";

const revision = `sha256:${"a".repeat(64)}`;
const project = projectSchema.parse({
  projectId: "project-fixture",
  workingCopyId: "copy-fixture",
  contentRevision: revision,
  manifest: {
    schemaVersion: 1,
    projectId: "project-fixture",
    name: "Fixture",
    designSystem: "design-system/system.json",
    components: "components",
    canvases: [],
    sourceRoots: ["src"],
    assetRoots: [],
    extensions: {},
  },
});
const artboard = artboardSchema.parse({
  schemaVersion: 1,
  id: "frame-fixture",
  pageId: "page-fixture",
  name: "Frame",
  order: 0,
  position: { x: 0, y: 0 },
  viewport: { width: 800, height: 600 },
  theme: "light",
  scenario: { id: "default" },
  entrypoint: { kind: "html", path: "src/frame.html" },
  extensions: {},
});
const record = renderSchema.parse({
  renderId: "render-fixture",
  projectId: project.projectId,
  workingCopyId: project.workingCopyId,
  artboardId: artboard.id,
  contentRevision: revision,
  theme: artboard.theme,
  scenario: artboard.scenario.id,
  viewport: artboard.viewport,
  rendererVersion: "fixture",
  dependencyDigest: revision,
  status: "ready",
  channelId: "channel-fixture",
  diagnostics: [],
  createdAt: "2026-11-14T00:00:00.000Z",
});
const published: PublicationMetadata = {
  catalogId: "business",
  projectId: project.projectId,
  source: {
    kind: "git",
    repository: "example-org/design-assets",
    branch: "dev",
    gitCommit: "b".repeat(40),
  },
  contentRevision: revision,
  sourceTreeDigest: revision,
  storeTreeDigest: revision,
  guide: { version: `git:${"b".repeat(40)}`, sha256: revision },
  servedAt: "2026-11-14T00:00:00.000Z",
  checkedAt: "2026-11-14T00:05:00.000Z",
  lastAttempt: "ok",
  freshness: "current",
  observedRevision: "b".repeat(40),
};

function identity(mode: ServiceIdentity["mode"]): ServiceIdentity {
  return {
    actor: "human",
    mode,
    authMode: mode === "server" ? "remote_session" : "trusted_local",
    previewOrigin:
      mode === "server"
        ? "https://preview.example.test"
        : "http://127.0.0.1:4311",
    operations: ["design_render", "design_save_ui_state"],
  };
}

async function clientFor(session: ServiceIdentity) {
  const fetcher = vi
    .fn()
    .mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: session })),
    );
  vi.stubGlobal("fetch", fetcher);
  const client = new DesignClient(
    "memory-only-fixture",
    "http://127.0.0.1:4310",
  );
  await client.identify();
  return { client, fetcher };
}

afterEach(() => vi.unstubAllGlobals());

describe("authenticated capabilities", () => {
  it("derives actions from operations and blocks denied requests before fetch", async () => {
    const { client, fetcher } = await clientFor(identity("server"));
    expect(client.can("design_render")).toBe(true);
    expect(client.can("design_mutate_annotation")).toBe(false);
    expect(client.can("design_create_comment")).toBe(false);
    await expect(
      client.operation("design_mutate_annotation", {}, z.json()),
    ).rejects.toMatchObject({ code: "operation_forbidden" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1]).toEqual({
      credentials: "omit", redirect: "error",
      headers: { Authorization: "Bearer memory-only-fixture" },
    });
  });

  it("retains advertised local mutation operations", async () => {
    const session = identity("local");
    session.operations.push(
      "design_mutate_annotation",
      "design_create_comment",
      "design_open_project",
    );
    const { client, fetcher } = await clientFor(session);
    expect(client.can("design_open_project")).toBe(true);
    fetcher.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { saved: true } })),
    );
    await expect(
      client.operation(
        "design_mutate_annotation",
        {},
        z.object({ saved: z.boolean() }),
      ),
    ).resolves.toEqual({ saved: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    "https://preview.example.test/",
    "http://preview.example.test",
    "data:text/html,opaque",
    "not a URL",
  ])("rejects invalid server advertised origin %s", async (previewOrigin) => {
    await expect(
      clientFor({ ...identity("server"), previewOrigin }),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("preview transport identity", () => {
  it("accepts only the authenticated HTTPS origin and render entrypoint in server mode", async () => {
    const session = identity("server");
    const { client } = await clientFor(session);
    const preview = {
      ...record,
      previewUrl: `${session.previewOrigin}/renders/${record.renderId}/src/frame.html`,
    };
    expect(
      validatePreviewRecord(client, project, artboard, revision, preview),
    ).toBe(preview);
    for (const previewUrl of [
      "https://preview.example.test.attacker.test/renders/render-fixture/src/frame.html",
      "https://preview.example.test:444/renders/render-fixture/src/frame.html",
      "http://preview.example.test/renders/render-fixture/src/frame.html",
      "https://other.example.test/renders/render-fixture/src/frame.html",
      "https://user:secret@preview.example.test/renders/render-fixture/src/frame.html",
      "https://preview.example.test/renders/another-render/src/frame.html",
      "https://preview.example.test/renders/render-fixture/src/another.html",
      "https://preview.example.test/renders/render-fixture/src/frame.html?token=forged",
      "https://preview.example.test/renders/render-fixture/src/frame.html#forged",
    ])
      expect(() =>
        validatePreviewRecord(client, project, artboard, revision, {
          ...preview,
          previewUrl,
        }),
      ).toThrow();
  });

  it("retains exact loopback HTTP rules locally", async () => {
    const session = identity("local");
    const { client } = await clientFor(session);
    const path = `/renders/${record.renderId}/src/frame.html`;
    expect(
      validatePreviewRecord(client, project, artboard, revision, {
        ...record,
        previewUrl: session.previewOrigin + path,
      }),
    ).toBeTruthy();
    for (const origin of [
      client.origin,
      "http://localhost:4311",
      "https://127.0.0.1:4311",
      "http://remote.example.test",
    ])
      expect(() =>
        validatePreviewRecord(client, project, artboard, revision, {
          ...record,
          previewUrl: origin + path,
        }),
      ).toThrow();
  });

  it("rejects another frame, revision, theme, scenario or viewport", async () => {
    const { client } = await clientFor(identity("server"));
    for (const fields of [
      { projectId: "other-project" },
      { workingCopyId: "other-copy" },
      { artboardId: "other-frame" },
      { contentRevision: `sha256:${"c".repeat(64)}` },
      { theme: "dark" as const },
      { scenario: "other-scenario" },
      { viewport: { width: 799, height: 600 } },
      { viewport: { width: 800, height: 601 } },
    ])
      expect(() =>
        validatePreviewRecord(client, project, artboard, revision, {
          ...record,
          ...fields,
        }),
      ).toThrow();
  });
});

describe("publication status", () => {
  it("retains publication metadata in list and context schemas", () => {
    const copy = {
      projectId: project.projectId,
      workingCopyId: project.workingCopyId,
      lastOpenedAt: published.servedAt,
      publication: published,
    };
    expect(
      registrySchema.parse({ projects: [copy] }).projects[0]?.publication,
    ).toEqual(published);
    expect(
      contextSchema.parse({ ...project, publication: published }).publication,
    ).toEqual(published);
  });

  it("distinguishes freshness and both Git catalog labels without a snapshot claim", () => {
    const now = Date.parse(published.checkedAt);
    expect(publicationSummary(published, undefined, now)).toContain(
      "dev · bbbbbbbbbbbb · Актуально · Проверено",
    );
    for (const [freshness, label] of [
      ["update_pending", "Ожидается обновление"],
      ["stale", "Проверка устарела"],
      ["error", "Ошибка обновления"],
    ] as const)
      expect(publicationSummary({ ...published, freshness }, undefined, now)).toContain(label);
    const works: PublicationMetadata = {
      ...published,
      catalogId: "works",
    };
    expect(publicationSummary(works, undefined, now)).toContain(
      "Works · example-org/design-assets dev · bbbbbbbbbbbb · Актуально",
    );
    expect(publicationSummary(works)).not.toContain("Business");
    expect(publicationSummary(works)).not.toContain("снимок");
    expect(publicationSummary(published, `sha256:${"c".repeat(64)}`)).toContain(
      "Ревизия публикации не совпадает",
    );
    expect(
      publicationSummary(published, `sha256:${"c".repeat(64)}`),
    ).not.toContain("Актуально");
    expect(publicationSummary(undefined)).toBe("Статус публикации недоступен");
  });

  it("expires a current claim after fifteen minutes without concealing backend states", () => {
    const checkedAt = Date.parse(published.checkedAt);
    const expiresAt = checkedAt + 15 * 60_000;
    expect(publicationSummary(published, undefined, expiresAt)).toContain("Актуально");
    const expired = publicationSummary(published, undefined, expiresAt + 1);
    expect(expired).toContain("Проверка устарела");
    expect(expired).not.toContain("Актуально");
    expect(expired).toContain("bbbbbbbbbbbb");
    expect(expired).toContain("Проверено");
    expect(publicationSummary(published, undefined, checkedAt - 1)).toContain("Проверка устарела");
    expect(publicationSummary({ ...published, freshness: "error" }, undefined, expiresAt + 1)).toContain("Ошибка обновления");
    expect(publicationSummary({ ...published, freshness: "update_pending" }, undefined, expiresAt + 1)).toContain("Ожидается обновление");
  });
});
