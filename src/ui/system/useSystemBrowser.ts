import { useCallback, useEffect, useState } from "react";
import { z } from 'zod';
import { dsThemesSchema } from "../../contracts/design-system-themes.js";
import { systemBrowserResultSchema } from "../../contracts/system-browser.schemas.js";
import { systemReaderSchema, type ReaderDocument, type SystemReaderBootstrap } from '../../contracts/system-reader.js';
import { errorMessage, type DesignClient } from "../api.js";
import { recordGitHubStarValueAction } from "../githubStarPrompt.js";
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
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  return { ...state, retry };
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

const readerReply = z.object({ reader: systemReaderSchema });

export function useStandaloneSystemBrowser(client: DesignClient, systemId: string, bootstrap?: SystemReaderBootstrap) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    source: SystemBrowserSource | null;
    supplemental: StandaloneSystemSupplemental;
    documents?: ReaderDocument[];
    error: string;
    loading: boolean;
  }>({ source: null, supplemental: {}, error: "", loading: true });

  useEffect(() => {
    const controller = new AbortController();
    setState({ source: null, supplemental: {}, error: "", loading: true });
    const external = client.identity?.mode === 'external';
    const read = external ? attempt === 0 && bootstrap ? Promise.resolve(bootstrap) : client.requestJson(
      `/api/editor-target?${new URLSearchParams({ systemId })}`, { method: 'GET', signal: controller.signal }, readerReply,
    ).then(data => data.reader) : client.operation(
        "design_browse_design_system",
        { systemId, browser: { kind: "catalog" } },
        systemBrowserResultSchema,
        controller.signal,
      ).then(catalog => ({ catalog, supplemental: undefined, documents: undefined }));
    void read.then(async ({ catalog: result, supplemental: config, documents }) => {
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
        const supplemental = config ?? await loadSupplementalFiles(source);
        if (!controller.signal.aborted) {
          recordGitHubStarValueAction(client.identity?.mode);
          setState({
            source,
            supplemental,
            documents,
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
  }, [client, systemId, bootstrap, attempt]);

  const retry = useCallback(() => setAttempt(value => value + 1), []);
  return { ...state, retry };
}
