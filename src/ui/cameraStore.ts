import { useSyncExternalStore, type SetStateAction } from "react";
import type { Camera } from "./camera.js";

export interface CameraStore {
  get(): Camera;
  set(next: SetStateAction<Camera>): void;
  subscribe(listener: () => void): () => void;
}

export function createCameraStore(initial: Camera): CameraStore {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next: SetStateAction<Camera>) {
      const value = typeof next === "function" ? next(current) : next;
      if (value.x === current.x && value.y === current.y && value.zoom === current.zoom) return;
      current = value;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function useCameraValue(store: CameraStore): Camera {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

export function useCameraZoom(store: CameraStore): number {
  return useSyncExternalStore(
    store.subscribe,
    () => store.get().zoom,
    () => store.get().zoom,
  );
}
