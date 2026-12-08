import { useCallback, useEffect, useMemo, useState } from "react";
import { errorMessage, type DesignClient } from "./api.js";
import { designSystemsListSchema, listRecentsOutputSchema, touchRecentOutputSchema, type DesignSystemCatalogItem, type RecentItem } from "./homeModels.js";
import { HOME_RECENTS_LIMIT, type TouchRecentInput } from '../contracts/recents.js';
import type { WorkingCopy } from './homeModels.js';
import { confirmCanvasVisit, mergeHomeRecents, readLegacyRecents, reconcileRecentHistory } from './legacyRecents.js';
import { useCachedResource } from "./external/resource-cache.js";

const noSystems: DesignSystemCatalogItem[] = [];
const noRecents: RecentItem[] = [];

export function useHomeCollections(client: DesignClient, home: boolean, showSystems: boolean, copies: WorkingCopy[]) {
  const readSystems = useCallback((signal: AbortSignal) => client.operation("design_list_design_systems", {}, designSystemsListSchema, signal), [client]);
  const systems = useCachedResource(client.can('design_list_design_systems') ? 'home:systems' : undefined,
    designSystemsListSchema, readSystems, 0, undefined, 30_000, client.identity?.mode !== 'external' || showSystems);
  const refreshDesignSystems = systems.refresh;
  const readRecents = useCallback(async (signal: AbortSignal, previous: unknown) => {
    const history = await client.operation("design_list_recents", { limit: HOME_RECENTS_LIMIT }, listRecentsOutputSchema, signal);
    return reconcileRecentHistory(history, previous);
  }, [client]);
  const recents = useCachedResource(client.can('design_list_recents') ? 'home:recents' : undefined,
    listRecentsOutputSchema, readRecents, 0, undefined, 0, home);
  const { update: updateRecent, refresh: refreshRecents } = recents;
  const [legacy, setLegacy] = useState(noRecents);
  const catalog = systems.lastFailure ? undefined : systems.data?.systems;
  const availableSystems = useMemo(() => new Set(catalog?.filter(system => system.available).map(system => system.systemId)), [catalog]);
  useEffect(() => {
    const stored = home && client.identity?.mode === 'local' ? readLegacyRecents(copies) : noRecents;
    if (!stored.some(item => item.kind === 'design_system')) {
      setLegacy(stored.length ? stored : noRecents);
      return;
    }
    let current = true;
    setLegacy(stored.filter(item => item.kind === 'canvas'));
    // Legacy systems wait for live availability without delaying Home's startup.
    void refreshDesignSystems().then(() => { if (current) setLegacy(stored); });
    return () => { current = false; };
  }, [client, copies, home, refreshDesignSystems]);
  const recentItems = useMemo(() => mergeHomeRecents(recents.data, legacy, availableSystems), [recents.data, legacy, availableSystems]);
  const touchRecent = useCallback((input: TouchRecentInput) => {
    if (!client.can('design_touch_recent')) return;
    void client.operation('design_touch_recent', input, touchRecentOutputSchema).then(({ item }) => {
      // A system can disappear between recording a visit and receiving its reply.
      if (item.kind === 'design_system') return refreshRecents(true);
      updateRecent(current => confirmCanvasVisit(current, item), true);
    }).catch(() => undefined);
  }, [client, refreshRecents, updateRecent]);
  return {
    designSystems: systems.data?.systems ?? noSystems,
    designSystemsLoading: systems.loading,
    designSystemsError: systems.failure && errorMessage(systems.failure.error) || "",
    recents: recentItems,
    recentsLoading: recents.loading,
    recentsError: recents.lastFailure && errorMessage(recents.lastFailure.error),
    touchRecent,
    refreshDesignSystems,
    refreshRecents,
  };
}
