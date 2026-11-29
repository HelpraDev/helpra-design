import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  artboardSchema,
  canvasSchema,
  pageSchema,
} from "../../src/contracts/project.js";
import type { DesignScenario } from "../e2e/fixture.js";

async function jsonFile(root: string, path: string, value: unknown) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), JSON.stringify(value, null, 2));
}

/** Changes only the disposable fixture; canonical demo descriptors remain untouched. */
export async function createLargeScene(design: DesignScenario) {
  const root = design.projectRoot;
  const canvasPath = "canvases/landing/canvas.json";
  const canvas = canvasSchema.parse(
    JSON.parse(await readFile(join(root, canvasPath), "utf8")),
  );
  const template = artboardSchema.parse(
    JSON.parse(
      await readFile(
        join(
          root,
          "canvases/landing/pages/main/artboards/desktop/artboard.json",
        ),
        "utf8",
      ),
    ),
  );
  const pagePaths: string[] = [];
  const artboardIds: string[] = [];
  // A real small source isolates scene/queue behavior from shared-demo build cost.
  await writeFile(
    join(root, "src/scene-fixture.html"),
    `<!doctype html><html lang="ru"><head><meta charset="utf-8">
    <style>body{margin:0;background:#e8e3da;color:#3b3937;font:650 16px system-ui}
    main{margin:24px;padding:24px;background:#f7f5f1;border-radius:13px}h1{font-size:22px}
    span{color:#9d452f}p{font-weight:500}</style></head><body><main>
    <span>Helpra</span><h1>Общий холст</h1><p>Проверка рамок</p></main>
    <script>window.__HELPRA_SCENARIO_READY__=true;</script></body></html>`,
  );
  for (let group = 0; group < 8; group++) {
    const pageId = `page-scene-${group}`;
    const base = `canvases/landing/pages/scene-${group}`;
    const artboardPaths: string[] = [];
    const count = group === 7 ? 6 : 10;
    for (let index = 0; index < count; index++) {
      const ordinal = artboardIds.length;
      const id = ordinal === 0 ? template.id : `artboard-scene-${ordinal}`;
      const path = `${base}/artboards/frame-${index}/artboard.json`;
      artboardIds.push(id);
      artboardPaths.push(path);
      await jsonFile(
        root,
        path,
        artboardSchema.parse({
          ...template,
          entrypoint: { kind: "html", path: "src/scene-fixture.html" },
          id,
          pageId,
          name: `Макет ${String(ordinal + 1).padStart(2, "0")}`,
          order: index,
          position: { x: index * 576, y: 0 },
          viewport: { width: 480, height: 360 },
        }),
      );
    }
    const path = `${base}/page.json`;
    pagePaths.push(path);
    await jsonFile(
      root,
      path,
      pageSchema.parse({
        schemaVersion: 1,
        id: pageId,
        canvasId: canvas.id,
        name: `Группа ${group + 1}`,
        artboardPaths,
        order: group,
      }),
    );
  }
  await jsonFile(root, canvasPath, { ...canvas, pagePaths });
  return { artboardIds, canvasId: canvas.id };
}
