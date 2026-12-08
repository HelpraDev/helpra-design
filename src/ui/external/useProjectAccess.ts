import { useMemo } from "react";
import type { ProjectCapabilities, ProjectPermission } from "../../contracts/external-access.js";
import type { DesignClient } from "../api.js";
import { useEditorSignal, useProjectUnavailable } from './editor-events.js';

export function hasProjectPermission(client: DesignClient, permission: ProjectPermission): boolean {
  return client.projectAccess?.permissions.includes(permission) ?? client.identity?.mode !== "external";
}

export function useExternalProjectAccess(client: DesignClient, initial: ProjectCapabilities | undefined) {
  const live = useEditorSignal(client, state => state?.project?.access.projectKey === initial?.projectKey ? state?.project : undefined);
  const unavailable = useProjectUnavailable(client);
  const next = live?.access ?? initial;
  const key = next && JSON.stringify(next);
  // Stream updates also carry source/review versions. Keep a stable client for the same access.
  const scoped = useMemo(() => next ? client.forProject?.(next) ?? client : client, [client, key]);
  return { client: scoped, visibilityVersion: live?.visibilityVersion,
    accessLost: unavailable !== undefined && unavailable === initial?.workingCopyId };
}
