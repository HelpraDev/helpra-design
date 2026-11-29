import { useEffect, useState } from "react";
import { dsThemesSchema } from "../../contracts/design-system-themes.js";
import { systemBrowserResultSchema } from "../../contracts/system-browser.schemas.js";
import { errorMessage, type DesignClient } from "../api.js";
import type { OpenProject } from "../models.js";
import type { SystemBrowserSource } from "./systemBrowser.types.js";
import { createSystemBrowserSource } from "./systemBrowserSource.js";
import { record, text } from "./systemTokens.js";

export interface StandaloneSystemSupplemental {
  themes?: { id: string; label: string; colorScheme: "light" | "dark" }[];
  foundation?: unknown;
  tokensCss?: string;
}

export function useSystemBrowser(client: DesignClient, project: OpenProject) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    source: SystemBrowserSource | null;
    error: string;
    loading: boolean;
  }>({ source: null, error: "", loading: true });
  const { projectId, workingCopyId, contentRevision } = project;
  useEffect(() => {
    const controller = new AbortController();
    setState({ source: null, error: "", loading: true });
    void client
      .operation(
        "design_get_system",
        { workingCopyId, contentRevision, browser: { kind: "catalog" } },
        systemBrowserResultSchema,
        controller.signal,
      )
      .then((result) => {
        if (!controller.signal.aborted)
          setState({
            source: createSystemBrowserSource(
              client,
              { projectId, workingCopyId, contentRevision },
              result,
              controller.signal,
            ),
            error: "",
            loading: false,
          });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setState({
            source: null,
            error: errorMessage(error),
            loading: false,
          });
      });
    return () => controller.abort();
  }, [client, projectId, workingCopyId, contentRevision, attempt]);
  return { ...state, retry: () => setAttempt((value) => value + 1) };
}

async function loadSupplementalFiles(
  source: SystemBrowserSource,
): Promise<StandaloneSystemSupplemental> {
  const knownPaths = new Set(source.catalog.files.map((item) => item.path));
  let themes: StandaloneSystemSupplemental["themes"];
  let foundationPath = "design-system/tokens/foundation.tokens.json";
  if (knownPaths.has("design-system/system.json")) {
    try {
      const sysRes = await source.file("design-system/system.json");
      if (sysRes.text) {
        const parsedSys = record(JSON.parse(sysRes.text));
        const parsedThemes = dsThemesSchema.safeParse(parsedSys.themes);
        if (parsedThemes.success) themes = parsedThemes.data;
        const tokensObj = record(parsedSys.tokens);
        const declared = text(tokensObj.foundation);
        if (declared) {
          const member = declared.startsWith("design-system/") ? declared : `design-system/${declared}`;
          if (knownPaths.has(member)) foundationPath = member;
        }
      }
    } catch {
      // Fall back to default foundation path if system.json text is unavailable.
    }
  }

  const [foundation, tokensCss] = await Promise.all([
    knownPaths.has(foundationPath)
      ? source
          .file(foundationPath)
          .then((res) => (res.text ? (JSON.parse(res.text) as unknown) : undefined))
          .catch(() => undefined)
      : Promise.resolve(undefined),
    knownPaths.has("design-system/tokens.css")
      ? source
          .file("design-system/tokens.css")
          .then((res) => res.text)
          .catch(() => undefined)
      : Promise.resolve(undefined),
  ]);

  return {
    themes,
    ...(foundation !== undefined ? { foundation } : {}),
    ...(tokensCss !== undefined ? { tokensCss } : {}),
  };
}

export function useStandaloneSystemBrowser(client: DesignClient, systemId: string) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    source: SystemBrowserSource | null;
    supplemental: StandaloneSystemSupplemental;
    error: string;
    loading: boolean;
  }>({ source: null, supplemental: {}, error: "", loading: true });

  useEffect(() => {
    const controller = new AbortController();
    setState({ source: null, supplemental: {}, error: "", loading: true });
    void client
      .operation(
        "design_browse_design_system",
        { systemId, browser: { kind: "catalog" } },
        systemBrowserResultSchema,
        controller.signal,
      )
      .then(async (result) => {
        const source = createSystemBrowserSource(
          client,
          {
            projectId: result.projectId,
            workingCopyId: result.workingCopyId,
            contentRevision: result.contentRevision,
          },
          result,
          controller.signal,
          (browser) =>
            client.operation(
              "design_browse_design_system",
              { systemId, browser },
              systemBrowserResultSchema,
              controller.signal,
            ),
        );
        const supplemental = await loadSupplementalFiles(source);
        if (!controller.signal.aborted) {
          setState({
            source,
            supplemental,
            error: "",
            loading: false,
          });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setState({
            source: null,
            supplemental: {},
            error: errorMessage(error),
            loading: false,
          });
      });
    return () => controller.abort();
  }, [client, systemId, attempt]);

  return { ...state, retry: () => setAttempt((value) => value + 1) };
}
