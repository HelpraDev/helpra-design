export const fullscreenPlayLoadTimeoutMs = 15_000;

export interface FullscreenPlayHistory {
  back: string[];
  forward: string[];
}

export function pushFullscreenPlayHistory(history: readonly string[], artboardId: string): string[] {
  return [...history.slice(-49), artboardId];
}

export function startFullscreenPlayDeadline(onTimeout: () => void): () => void {
  const timer = setTimeout(onTimeout, fullscreenPlayLoadTimeoutMs);
  return () => clearTimeout(timer);
}

export function popFullscreenPlayHistory(history: readonly string[], artboardNames: Readonly<Record<string, string>>) {
  const index = history.findLastIndex(id => Object.hasOwn(artboardNames, id));
  return { target: history[index], remaining: index < 0 ? [] : history.slice(0, index) };
}
