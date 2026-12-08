import { useEffect, useState } from 'react';
import type { CanvasScene } from './scene.js';

export function useArtboardSelection(scene: CanvasScene, pageId: string, single: string,
  clearSingle: () => void, selectSingle: (id: string) => boolean) {
  const scope = JSON.stringify([scene.canvasId, pageId]);
  const [selection, setSelection] = useState<{ scope: string; ids: ReadonlySet<string> }>();
  const frames = !single && selection?.scope === scope
    ? scene.frames.filter(frame => selection.ids.has(frame.artboard.id)) : [];
  const groupIds = new Set(frames.map(frame => frame.artboard.id));
  const ids = single ? new Set([single]) : groupIds;
  useEffect(() => {
    if (selection && (selection.scope !== scope || single)) setSelection(undefined);
  }, [selection, scope, single]);

  function replace(next: ReadonlySet<string>) {
    if (next.size === 1) {
      for (const id of next) selectSingle(id);
      return;
    }
    clearSingle();
    setSelection(next.size ? { scope, ids: next } : undefined);
  }

  return {
    frames,
    ids,
    clear: () => setSelection(undefined),
    replace,
    toggle(id: string) {
      const next = new Set(ids);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      replace(next);
    },
    selectCreated(ids: readonly string[], targetPageId: string) {
      setSelection({ scope: JSON.stringify([scene.canvasId, targetPageId]), ids: new Set(ids) });
    },
  };
}
