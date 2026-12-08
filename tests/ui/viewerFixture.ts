import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { z } from "zod";
import type { PublicationMetadata } from "../../src/contracts/publication.types.js";
import type { ServiceIdentity } from "../../src/contracts/service.types.js";
import { idSchema, revisionSchema } from "../../src/contracts/common.js";
import {
  operationSchemas,
  type OperationName,
} from "../../src/contracts/operations.js";
import { manifestSchema } from "../../src/contracts/project.js";
import { createDemoProject } from "../../src/project/index.js";
import { getContext } from "../../src/service/context.js";
import { operationAllowed } from "../../src/service/operation-policy.js";
import { createDesignService } from "../../src/system/index.js";
import { contextSchema, renderSchema } from "../e2e/schemas.js";
import { createComment } from "../e2e/comments.js";
import type { DesignScenario } from "../e2e/fixture.js";

export const viewerPreviewOrigin = "https://published-preview.example.test";
const registrySchema = z.object({ projects: z.array(z.looseObject({ projectId: idSchema })) });
const annotationMutationSchema = z.object({ contentRevision: revisionSchema, pageId: idSchema, annotationId: idSchema });

async function nameProject(root: string, name: string, projectId?: string) {
  const file = join(root, "design.manifest.json");
  const manifest = manifestSchema.parse(
    JSON.parse(await readFile(file, "utf8")),
  );
  await writeFile(
    file,
    JSON.stringify({ ...manifest, name, ...(projectId ? { projectId } : {}) }),
  );
}

export async function seedViewerProjects(design: DesignScenario) {
  await design.client.operation("design_update_project", {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, name: "Primary · published fixture",
  }, z.object({ contentRevision: revisionSchema }));
  const annotation = await design.agent.operation(
    "design_mutate_annotation",
    {
      workingCopyId: design.workingCopyId,
      operationId: randomUUID(),
      expectedRevision: (
        await design.client.operation(
          "design_get_context",
          { workingCopyId: design.workingCopyId },
          contextSchema,
        )
      ).contentRevision,
      pageId: "page-landing",
      kind: "create",
      value: {
        kind: "note",
        text: "Published note · read only",
        position: { x: 1460, y: 0 },
        width: 240,
        fontSize: 16,
        weight: 400,
        italic: false,
        textColor: "#3B3937",
        noteFill: "#EDEAE5",
      },
    },
    annotationMutationSchema,
  );
  const thread = await createComment(design);
  const worksRoot = join(design.root, "works-viewer-fixture");
  await createDemoProject(worksRoot);
  await nameProject(
    worksRoot,
    "Secondary · published fixture",
    "project-works-viewer-fixture",
  );
  const works = await design.client.operation(
    "design_open_project",
    { rootPath: worksRoot },
    contextSchema,
  );
  const business = await design.client.operation(
    "design_get_context",
    { workingCopyId: design.workingCopyId },
    contextSchema,
  );
  const common = {
    sourceTreeDigest: `sha256:${"e".repeat(64)}`,
    storeTreeDigest: `sha256:${"e".repeat(64)}`,
    guide: { version: `git:${"b".repeat(40)}`, sha256: `sha256:${"f".repeat(64)}` },
    servedAt: "2026-11-14T00:00:00.000Z",
    checkedAt: new Date().toISOString(),
    lastAttempt: "ok" as const,
  };
  const publication: PublicationMetadata[] = [
    {
      ...common,
      catalogId: "business",
      projectId: business.projectId,
      contentRevision: business.contentRevision,
      source: {
        kind: "git",
        repository: "example-org/design-assets",
        branch: "dev",
        gitCommit: "b".repeat(40),
      },
      observedRevision: "b".repeat(40),
      freshness: "current",
    },
    {
      ...common,
      catalogId: "works",
      projectId: works.projectId,
      contentRevision: works.contentRevision,
      source: {
        kind: "git",
        repository: "example-org/design-assets",
        branch: "dev",
        gitCommit: "b".repeat(40),
      },
      observedRevision: "b".repeat(40),
      freshness: "current",
    },
  ];
  return { annotation, thread, works, publication };
}

/** Browser-only transport fixture. TLS and real server authorization belong to the integration gate. */
export async function publishedViewer(
  page: Page,
  design: DesignScenario,
  publication: PublicationMetadata[],
  access: "human" | "read-only" = "human",
) {
  // The restricted viewer may save its camera and otherwise receives the read-only server operations.
  const actor = { kind: access === "human" ? "human" : "agent", trustedLocal: false } as const;
  const operations = (Object.keys(operationSchemas) as OperationName[]).filter(
    (name) => name === "design_save_ui_state" || operationAllowed(name, actor, "server"),
  );
  const publications = new Map<string, PublicationMetadata>();
  for (const copy of await design.workspace.listWorkingCopies()) {
    const item = publication.find(({ projectId }) => projectId === copy.projectId);
    if (!item) continue;
    await design.workspace.ensureSnapshot(copy.workingCopyId, item.contentRevision);
    publications.set(copy.workingCopyId, item);
  }
  const system = createDesignService(design.workspace);
  const identity: ServiceIdentity = {
    actor: "human",
    mode: "server",
    authMode: "remote_session",
    previewOrigin: viewerPreviewOrigin,
    operations,
    publication,
  };
  const submitted: OperationName[] = [];
  page.on("request", (request) => {
    const match = new URL(request.url()).pathname.match(
      /^\/api\/operations\/(design_\w+)$/,
    );
    if (match?.[1]) submitted.push(match[1] as OperationName);
  });
  await page.route(`${design.controlOrigin}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path !== "/") return route.fallback();
    const response = await route.fetch();
    const headers = response.headers();
    headers["content-security-policy"] =
      headers["content-security-policy"]?.replace(
        `frame-src ${design.previewOrigin}`,
        `frame-src ${viewerPreviewOrigin}`,
      ) ?? "";
    await route.fulfill({ response, headers });
  });
  await page.route(`${design.controlOrigin}/api/identity`, (route) =>
    route.fulfill({ json: { ok: true, data: identity } }),
  );
  await page.route(
    `${design.controlOrigin}/api/operations/**`,
    async (route) => {
      const name = new URL(route.request().url()).pathname.split("/").at(-1);
      if (!name || !Object.hasOwn(operationSchemas, name))
        return route.fallback();
      if (name === "design_get_context") {
        const input = operationSchemas.design_get_context.parse(route.request().postDataJSON());
        const item = publications.get(input.workingCopyId);
        if (input.topologyView === "compact" && item) {
          const data = await getContext(design.workspace, system, input, undefined, item);
          return route.fulfill({ json: { ok: true, data: { ...data, publication: item } } });
        }
      }
      const response = await route.fetch();
      const envelope = z
        .object({ ok: z.boolean(), data: z.unknown().optional() })
        .parse(await response.json());
      if (!envelope.ok) return route.fulfill({ response });
      if (name === "design_list_projects") {
        const data = registrySchema.parse(envelope.data);
        await route.fulfill({
          response,
          json: {
            ok: true,
            data: {
              projects: data.projects.map((copy) => ({
                ...copy,
                publication: publication.find(
                  (item) => item.projectId === copy.projectId,
                ),
              })),
            },
          },
        });
      } else if (name === "design_get_context") {
        const data = contextSchema.parse(envelope.data);
        await route.fulfill({
          response,
          json: {
            ok: true,
            data: {
              ...data,
              publication: publication.find(
                (item) => item.projectId === data.projectId,
              ),
            },
          },
        });
      } else if (name === "design_render") {
        const data = renderSchema.parse(envelope.data);
        await route.fulfill({
          response,
          json: {
            ok: true,
            data: {
              ...data,
              ...(data.previewUrl
                ? {
                    previewUrl:
                      viewerPreviewOrigin + new URL(data.previewUrl).pathname,
                  }
                : {}),
            },
          },
        });
      } else await route.fulfill({ response });
    },
  );
  await page.route(`${viewerPreviewOrigin}/**`, async (route) => {
    const target = new URL(route.request().url());
    const response = await route.fetch({
      url: design.previewOrigin + target.pathname,
      headers: {
        ...route.request().headers(),
        host: new URL(design.previewOrigin).host,
        origin: design.previewOrigin,
        "sec-fetch-site": "same-origin",
      },
    });
    await route.fulfill({ response });
  });
  return { submitted, operations };
}
