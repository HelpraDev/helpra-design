import { useCallback, useEffect, useState } from "react";
import { z } from 'zod';
import { profileSchema } from "../../contracts/external-account.js";
import { profileApi } from "./account-api.js";
import { useAccountResource } from "./account-resource.js";
import { useCachedResource, useResourceCache } from "./resource-cache.js";
import { ContextMenuProvider } from "../ContextMenu.js";
import type { DesignClient } from "../api.js";
import { workingCopySchema } from "../models.js";
import { identitySchema } from '../session.schemas.js';
import { systemReaderSchema } from '../../contracts/system-reader.js';
import { Session } from "../Session.js";
import { ExternalHomeFrame } from "./ExternalHomeFrame.js";
import { CanvasLoading } from "../CanvasLoading.js";
import { ApiError } from '../ApiError.js';
import { errorMessage } from '../api.js';
import { loadMoreProjects, projectCatalogKey, projectCatalogSchema, readProjectCatalog } from './project-catalog.js';
import { navigateExternal } from './navigation.js';
import { Button } from '../primitives.js';
import { Toast } from '../Toaster.js';
import { useWorkbenchLanguage } from '../workbenchI18n.js';

export type ExternalProjectCatalog = Pick<ReturnType<typeof useProjectCatalog>, 'refresh' | 'update' | 'more' | 'canLoadMore' | 'paging' | 'pageError' | 'total'>;

const editorTarget = z.object({ identity: identitySchema, project: workingCopySchema.optional(), reader: systemReaderSchema.optional() });

function useProjectCatalog(client: DesignClient, enabled: boolean, refreshErrorText: string) {
  const cache = useResourceCache();
  const read = useCallback((signal: AbortSignal, previous: unknown) => readProjectCatalog(client, signal, previous), [client]);
  const catalog = useCachedResource(enabled ? projectCatalogKey : undefined, projectCatalogSchema, read, 0, undefined, 30_000);
  const [paging, setPaging] = useState(false);
  const [pageFailure, setPageFailure] = useState<{ error: unknown }>();
  const failure = catalog.failure ?? catalog.lastFailure;
  const cursor = catalog.data?.nextCursor;
  const more = async () => {
    if (!cursor || paging) return;
    setPaging(true);
    setPageFailure(undefined);
    try {
      await loadMoreProjects(cache, client);
      setPageFailure(cache.get(projectCatalogKey)?.failure);
    } finally { setPaging(false); }
  };
  const pageError = pageFailure && pageFailure === failure ? `${refreshErrorText} ${errorMessage(pageFailure.error)}` : '';
  return { ...catalog, more, canLoadMore: Boolean(cursor), total: catalog.data?.total, paging, pageError };
}

export default function ExternalHome({ client, route, name, admin, busy, onSignOut }: {
  client: DesignClient; route: URL; name: string; admin: boolean; busy: boolean; onSignOut(): void;
}) {
  const workingCopyId = route.searchParams.get("workingCopyId");
  const systemId = route.searchParams.get("systemId");
  const direct = Boolean(workingCopyId || systemId);
  const { language, t } = useWorkbenchLanguage();
  const refreshErrorText = language === 'en' ? 'Could not refresh projects. Showing the last loaded list.'
    : 'Не удалось обновить список проектов. Показан последний загруженный список.';
  const catalog = useProjectCatalog(client, !direct, refreshErrorText);
  if (!direct && catalog.data && !catalog.blocked) client.useIdentity?.(catalog.data.identity);
  const profile = useAccountResource(!direct ? profileApi : undefined, profileSchema);
  const [target, setTarget] = useState<z.infer<typeof editorTarget>>();
  const [failure, setFailure] = useState<{ error: unknown }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!direct) return;
    const controller = new AbortController();
    const query = new URLSearchParams(workingCopyId ? { workingCopyId } : { systemId: systemId ?? '' });
    void client.requestJson(`/api/editor-target?${query}`, { method: 'GET', signal: controller.signal }, editorTarget).then(result => {
      if (controller.signal.aborted) return;
      client.useIdentity?.(result.identity);
      setTarget(result);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (workingCopyId && error instanceof ApiError && ['forbidden', 'missing_reference'].includes(error.code)) {
        client.externalEvents?.publish({ type: 'project-unavailable', workingCopyId });
      } else setFailure({ error });
    });
    return () => controller.abort();
  }, [client, direct, systemId, workingCopyId, attempt]);

  if (workingCopyId && !target && !failure) return <CanvasLoading onBack={() => navigateExternal('/')} />;
  if (direct && !target || !direct && (!catalog.data || catalog.blocked)) return <ExternalHomeFrame admin={admin}
    failure={direct ? failure : catalog.failure ?? catalog.lastFailure} onRetry={() => {
      if (!direct) { void catalog.refresh(true); return; }
      setFailure(undefined);
      setAttempt(value => value + 1);
    }} />;

  const projects = target?.project ? [target.project] : catalog.data?.projects ?? [];
  return <ContextMenuProvider>
    <Session client={client} copies={projects} systemBootstrap={target?.reader} routeQuery={route.search}
      onSignOut={onSignOut} externalCatalog={catalog}
      externalHome={{ name: profile.data?.name ?? name, email: profile.data?.email, busy, admin }} />
    <Toast open={!direct && Boolean(catalog.failure ?? catalog.lastFailure) && !catalog.pageError} tone="error">
      <span className="toast-message">{refreshErrorText}</span>
      <div className="toast-actions"><Button variant="ghost" onClick={() => void catalog.refresh(true)}>{t('retry')}</Button></div>
    </Toast>
  </ContextMenuProvider>;
}
