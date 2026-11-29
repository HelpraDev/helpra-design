import type { Artboard } from '../contracts/project.js';
import { defaultArtboardScene, type RenderScene } from '../contracts/render.js';
import type { Thread } from '../contracts/review.js';
import { sameScene, scrolledRegionScene } from '../contracts/review-geometry.js';

export function commentScenes(threads: readonly Thread[], { includeNodeScenes = false } = {}) {
  const scenesByArtboard = new Map<string, RenderScene[]>();
  for (const thread of threads) {
    const { theme, scenario, viewport } = thread.observed;
    const scene = includeNodeScenes && thread.target.kind === 'node'
      ? { theme, scenario, viewport } : scrolledRegionScene(thread);
    if (!scene) continue;
    const artboardId = thread.target.artboardId;
    const scenes = scenesByArtboard.get(artboardId) ?? [];
    if (!scenes.some((other) => sameScene(other, scene))) scenes.push(scene);
    scenesByArtboard.set(artboardId, scenes);
  }
  return (board: Artboard): readonly RenderScene[] => {
    const base = defaultArtboardScene(board);
    return [base, ...(scenesByArtboard.get(board.id) ?? []).filter((scene) => !sameScene(base, scene))];
  };
}
