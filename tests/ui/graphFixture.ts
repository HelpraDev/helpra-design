import type { Page } from "@playwright/test";
import { graphQueryInputSchema } from "../../src/contracts/graph.schemas.js";
import type { GraphNode, GraphQueryInput, GraphQueryResult, GraphRow } from "../../src/contracts/graph.types.js";
import { contextSchema, topologySchema } from "../../src/ui/models.js";
import type { DesignScenario } from "../e2e/fixture.js";

export const graphDescriptions = {
  "canvas-landing": "Публичные страницы продукта.",
  "page-landing": "Обзор продукта и варианты посадочной страницы.",
  "artboard-landing-desktop": "Посадочная страница: преимущества продукта и вход в рабочее пространство.",
  "artboard-landing-mobile": "Мобильная версия посадочной страницы.",
} satisfies Record<string, string>;

/** Synthetic, browser-only graph transport. Relation evidence is not a catalog validation claim. */
export async function graphFixture(page: Page, design: DesignScenario) {
  const context = await design.client.operation(
    "design_get_context",
    { workingCopyId: design.workingCopyId, detail: "topology", limit: 200 },
    contextSchema.extend({ topology: topologySchema }),
  );
  const nodes = new Map<string, GraphNode>();
  const descriptions: Record<string, string> = graphDescriptions;
  for (const { path, value } of context.topology.canvases)
    nodes.set(value.id, { id: value.id, name: value.name, kind: "canvas", descriptorPath: path });
  for (const { path, value } of context.topology.pages)
    nodes.set(value.id, { id: value.id, name: value.name, kind: "page", parentId: value.canvasId, canvasId: value.canvasId, descriptorPath: path });
  for (const { path, value } of context.topology.artboards) {
    const canvasId = nodes.get(value.pageId)?.canvasId;
    nodes.set(value.id, {
      id: value.id, name: value.name, kind: "artboard", parentId: value.pageId,
      pageId: value.pageId, ...(canvasId ? { canvasId } : {}), descriptorPath: path,
      artboard: { entrypoint: value.entrypoint, theme: value.theme, viewport: value.viewport, scenario: value.scenario.id },
    });
  }
  for (const node of nodes.values())
    node.description = descriptions[node.id] ?? `Описание: ${node.name}.`;
  const evidence = [{ path: "catalog-provenance/fixture.json", hash: `sha256:${"f".repeat(64)}`, jsonPointer: "/relations/0" }];
  const relation: GraphRow = {
    type: "relation",
    relation: {
      id: "relation-landing-variant", sourceId: "artboard-landing-desktop", targetId: "artboard-landing-mobile",
      kind: "variant", label: "Адаптивный вариант", verification: "source", evidence,
    },
  };
  const references: GraphRow[] = ([
    ["unresolved", "missing-board", "Неизвестный экран"],
    ["ambiguous", "overview", "Несколько возможных экранов"],
    ["disabled", "#", "Неактивная кнопка"],
    ["unsupported", "https://external.example.test/", "Внешний сайт"],
    ["disabled", "#more", "Дополнительная неактивная кнопка"],
  ] as const).map(([status, rawTarget, label], index) => ({
    type: "reference",
    reference: { id: `reference-${index}`, sourceId: "artboard-landing-desktop", kind: "navigation", status, rawTarget, label, evidence },
  }));
  const submitted: GraphQueryInput[] = [];
  let wrongRevision = false;
  let partial = false;
  await page.route(`${design.controlOrigin}/api/operations/design_query_graph`, async (route) => {
    const input = graphQueryInputSchema.parse(route.request().postDataJSON());
    submitted.push(input);
    const selected = input.nodeId ? nodes.get(input.nodeId) : undefined;
    if (!selected) throw new Error("Fixture expects an existing native node ID");
    const lineage: GraphRow[] = [];
    let node: GraphNode | undefined = selected;
    while (node) {
      const value = partial && node.id === selected.id ? { ...node, description: undefined } : node;
      lineage.push({ type: "node", node: value });
      node = node.parentId ? nodes.get(node.parentId) : undefined;
    }
    const rows = [...lineage];
    if (["artboard-landing-desktop", "artboard-landing-mobile"].includes(selected.id)) {
      const otherId = selected.id === "artboard-landing-desktop" ? "artboard-landing-mobile" : "artboard-landing-desktop";
      const other = nodes.get(otherId);
      if (other) rows.push({ type: "node", node: other });
      rows.push(relation);
    }
    if (selected.id === "artboard-landing-desktop") rows.push(...references);
    const offset = input.cursor ? 9 : 0;
    const end = input.cursor ? rows.length : Math.min(input.limit ?? 50, 9);
    const result: GraphQueryResult = {
      projectId: context.projectId, workingCopyId: context.workingCopyId,
      contentRevision: wrongRevision ? `sha256:${"a".repeat(64)}` : context.contentRevision,
      items: rows.slice(offset, end), total: rows.length,
      coverage: {
        metadata: partial ? "partial" : "complete", totalNodes: nodes.size,
        describedNodes: nodes.size - (partial ? 1 : 0), missingDescriptionIds: partial ? [selected.id] : [],
        verifiedRelations: 1, unresolvedReferences: 2, disabledReferences: 2, unsupportedReferences: 1, runtimeVerified: false,
      },
      warnings: [], ...(end < rows.length ? { nextCursor: "fixture-after-context" } : {}),
    };
    await route.fulfill({ json: { ok: true, data: result } });
  });
  return {
    submitted,
    wrongRevision: () => { wrongRevision = true; },
    partial: () => { partial = true; },
  };
}
