import { useEffect, useState } from "react";
import { errorMessage, type DesignClient } from "../api.js";
import type { OpenProject } from "../models.js";
import { readScreenConstants, type ScreenConstantRegistry } from "./screenConstants.js";

export type ScreenConstantsState =
  | { status: "loading" | "missing" }
  | { status: "error"; message: string }
  | { status: "ready"; registry: ScreenConstantRegistry };

export function useScreenConstants(client: DesignClient, project: OpenProject) {
  const { projectId, workingCopyId, contentRevision } = project;
  const enabled = project.manifest.extensions?.componentScreens === 1;
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([projectId, workingCopyId, contentRevision, attempt]);
  const [current, setCurrent] = useState<{ key: string; state: ScreenConstantsState }>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const set = (state: ScreenConstantsState) => {
      if (!controller.signal.aborted) setCurrent({ key, state });
    };
    void readScreenConstants(client, { projectId, workingCopyId, contentRevision }, controller.signal).then(
      (registry) => set(registry ? { status: "ready", registry } : { status: "missing" }),
      (error: unknown) => set({ status: "error", message: errorMessage(error) }),
    );
    return () => controller.abort();
  }, [client, enabled, key, projectId, workingCopyId, contentRevision]);
  const state: ScreenConstantsState = !enabled ? { status: "missing" }
    : current?.key === key ? current.state : { status: "loading" };
  return { state, retry: () => setAttempt((value) => value + 1) };
}
