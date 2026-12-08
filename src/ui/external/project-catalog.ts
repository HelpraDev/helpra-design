import { z } from "zod";
import { ApiError, isAuthRejectionError } from "../ApiError.js";
import type { DesignClient } from "../api.js";
import { registrySchema } from "../models.js";
import { identitySchema } from "../session.schemas.js";
import type { SessionResources } from "./resource-cache.js";

export const projectCatalogKey = "home:projects";
export const projectCatalogSchema = registrySchema.extend({ identity: identitySchema, total: z.number().int().nonnegative(), nextCursor: z.string().optional() });
type ProjectCatalog = z.infer<typeof projectCatalogSchema>;
type RestartBudget = { remaining: number };

function readProjectCatalogPage(client: DesignClient, signal: AbortSignal, cursor?: string): Promise<ProjectCatalog> {
  const query = cursor ? `?${new URLSearchParams({ cursor })}` : "";
  return client.requestJson(`/api/editor-catalog${query}`, { method: "GET", signal }, projectCatalogSchema);
}

function appendProjectCatalogPage(current: ProjectCatalog, page: ProjectCatalog): ProjectCatalog {
  const loaded = new Set(current.projects.map(project => project.workingCopyId));
  return { ...page, projects: [...current.projects, ...page.projects.filter(project => !loaded.has(project.workingCopyId))] };
}

function catalogChanged(error: unknown): error is ApiError {
  // The catalog endpoint also returns missing_reference when its final access check sees a newer version.
  return error instanceof ApiError && !isAuthRejectionError(error) &&
    (error.status === 409 || ['source_conflict', 'cursor_conflict', 'missing_reference'].includes(error.code));
}

function consumeCatalogRestart(error: unknown, signal: AbortSignal, budget: RestartBudget): void {
  if (!catalogChanged(error)) throw error;
  signal.throwIfAborted();
  if (budget.remaining === 0) throw new ApiError("source_conflict", error.message, error.details, error.status);
  budget.remaining -= 1;
}

async function readCatalogDepth(client: DesignClient, signal: AbortSignal, loadedCount: number,
  budget: RestartBudget = { remaining: 1 }): Promise<ProjectCatalog> {
  for (;;) {
    try {
      let catalog = await readProjectCatalogPage(client, signal);
      while (catalog.nextCursor && catalog.projects.length < loadedCount) {
        catalog = appendProjectCatalogPage(catalog, await readProjectCatalogPage(client, signal, catalog.nextCursor));
      }
      return catalog;
    } catch (error) {
      consumeCatalogRestart(error, signal, budget);
    }
  }
}

export function readProjectCatalog(client: DesignClient, signal: AbortSignal, previous?: unknown): Promise<ProjectCatalog> {
  return readCatalogDepth(client, signal, projectCatalogSchema.safeParse(previous).data?.projects.length ?? 0);
}

export async function refreshProjectCatalog(cache: SessionResources, client: DesignClient): Promise<void> {
  await cache.refresh(projectCatalogKey, (signal, previous) => readProjectCatalog(client, signal, previous), true, { blockPrevious: true });
}

export async function loadMoreProjects(cache: SessionResources, client: DesignClient): Promise<void> {
  const initial = projectCatalogSchema.safeParse(cache.get(projectCatalogKey)?.data).data;
  if (!initial?.nextCursor) return;
  const requestedCount = initial.projects.length + 1;
  const budget = { remaining: 1 };
  for (;;) {
    let loaded: ProjectCatalog | undefined;
    const needsRefresh = Boolean(cache.get(projectCatalogKey)?.failure);
    // Join a refresh already underway. If one supersedes this read, resume with its cursor.
    const outcome = await cache.refresh(projectCatalogKey, async (signal, previous) => {
      const catalog = projectCatalogSchema.parse(previous);
      if (!catalog.nextCursor || catalog.projects.length >= requestedCount) return catalog;
      if (needsRefresh) {
        loaded = await readCatalogDepth(client, signal, requestedCount, budget);
      } else {
        try {
          loaded = appendProjectCatalogPage(catalog, await readProjectCatalogPage(client, signal, catalog.nextCursor));
        } catch (error) {
          consumeCatalogRestart(error, signal, budget);
          loaded = await readCatalogDepth(client, signal, requestedCount, budget);
        }
      }
      return loaded;
    }, false, { keepRefreshedAt: !needsRefresh });
    if (outcome === "failed") return;
    const snapshot = cache.get(projectCatalogKey);
    const catalog = projectCatalogSchema.safeParse(snapshot?.data).data;
    if (snapshot?.pending || !catalog?.nextCursor || catalog.projects.length >= requestedCount || snapshot?.data === loaded) return;
  }
}

export function syncProjectMemberCount(cache: SessionResources, client: DesignClient, workingCopyId: string, memberCount: number): void {
  if (!cache.get(projectCatalogKey)?.data) {
    void cache.refresh(projectCatalogKey, signal => readProjectCatalog(client, signal), true);
    return;
  }
  cache.update(projectCatalogKey, projectCatalogSchema, current => current && ({
    ...current, projects: current.projects.map(project => project.workingCopyId === workingCopyId ? { ...project, memberCount } : project),
  }), true);
}

export function invalidateProjectCatalog(cache: SessionResources, client: DesignClient): void {
  cache.forget(projectCatalogKey);
  void cache.refresh(projectCatalogKey, signal => readProjectCatalog(client, signal));
}
