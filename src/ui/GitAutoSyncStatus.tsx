import { useEffect, useRef, useState } from "react";
import { Button as UiButton } from "@helpra/ui/primitives";
import { ApiError } from "./ApiError.js";
import { gitStatusEventSchema, gitStatusSnapshotSchema } from "../contracts/external-editor-events.js";
import { gitAutoSyncViewSchema, uiLibraryViewSchema } from "../contracts/external-integrations.js";
import type { DesignClient } from "./api.js";
import { Button, Icon } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { GitConflictReason } from "./GitConflictReason.js";
import "./git-creation.css";

const syncView = gitAutoSyncViewSchema.nullable();
const uiView = uiLibraryViewSchema.transform(view => view.syncStatus && { ...view.syncStatus, outcome: view.syncOutcome });
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

function relativeAge(language: string, elapsed: number): string {
  const [unit, interval] = elapsed >= day ? ["day", day] as const
    : elapsed >= hour ? ["hour", hour] as const : ["minute", minute] as const;
  return new Intl.RelativeTimeFormat(language).format(-Math.floor(elapsed / interval), unit);
}

export function GitAutoSyncStatus({ client, path, target, targetId, library = false, onPull }: {
  client: DesignClient; path: string; target: "system" | "project" | "ui"; targetId: string; library?: boolean; onPull?: () => void;
}) {
  const schema = library ? uiView : syncView;
  const syncPath = library ? path + "/sync" : path;
  const { t, language } = useWorkbenchLanguage();
  const [view, setView] = useState<(typeof syncView)["_output"]>();
  const [canManualSync, setCanManualSync] = useState(client.identity?.mode === "local");
  const [refreshError, setRefreshError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [, clock] = useState(0);
  const eventVersion = useRef(0);
  useEffect(() => client.watch(undefined, raw => {
    const matches = (event: (typeof gitStatusEventSchema)["_output"]) =>
      event.target === target && (event.targetId === targetId || event.copyId === targetId);
    const snapshot = gitStatusSnapshotSchema.safeParse(raw);
    const status = gitStatusEventSchema.safeParse(raw);
    const match = snapshot.success ? snapshot.data.statuses.find(matches)
      : status.success && matches(status.data) ? status.data : undefined;
    if (match || snapshot.success) {
      eventVersion.current++;
      setView(match?.view ?? null);
      setCanManualSync(match?.canManualSync ?? client.identity?.mode === "local");
    }
  }, () => undefined), [client, target, targetId]);
  useEffect(() => {
    if (!view?.lastSyncedAt) return;
    const age = Math.max(0, Date.now() - view.lastSyncedAt);
    const timer = setTimeout(() => clock(value => value + 1), minute - age % minute);
    return () => clearTimeout(timer);
  });
  if (!view) return null;
  const state = refreshing ? "syncing" : view.status;
  const projectConflict = target === "project" && state === "conflict" && view.lastErrorCode === "git_non_fast_forward_conflict";
  const reason = projectConflict ? t("gitAutoConflictReason") : undefined;
  const canPull = onPull || canManualSync;
  const elapsed = view.lastSyncedAt === null ? undefined : Date.now() - view.lastSyncedAt;
  const label = state === "synced" && elapsed !== undefined && elapsed < minute ? t("gitAutoSyncedNow")
    : state === "synced" && elapsed !== undefined ? t("gitAutoSynced") + " · " + relativeAge(language, elapsed)
    : t(state === "syncing" ? "gitAutoSyncing" : state === "synced" ? "gitAutoSynced" : state === "conflict" ? "gitAutoConflict"
      : state === "idle" ? "gitAutoIdle" : view.lastErrorCode === "auth_error" ? "gitAutoAuth" : "gitAutoError");
  const refreshLabel = t(library ? "gitAutoRefreshLibrary" : target === "project" ? "gitAutoRefreshProject" : "gitAutoRefreshSystem");
  const refresh = async () => {
    if (refreshing || !canManualSync || !view.version) return;
    setRefreshError(false);
    setRefreshing(true);
    const generation = eventVersion.current;
    try {
      const current = await client.requestJson(syncPath, { method: "POST", body: { expectedVersion: view.version } }, schema);
      if (eventVersion.current === generation) setView(current);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.details && typeof error.details === "object" && "view" in error.details) {
        const latest = syncView.safeParse(error.details.view);
        if (latest.success) {
          if (eventVersion.current === generation) setView(latest.data);
          return;
        }
      }
      setRefreshError(true);
    } finally { setRefreshing(false); }
  };
  return <span className="git-auto-sync">
    <span role="status" aria-description={reason} data-tooltip={canPull ? reason : undefined} data-tooltip-passive=""
      className={projectConflict ? "git-auto-sync-conflict" : undefined}>
      {projectConflict && !canPull ? <GitConflictReason className="git-auto-sync-explain" />
        : view.outcome === "busy" && !refreshing && !projectConflict ? t("gitAutoBusy") : label}
    </span>
    {refreshError && <small role="alert">{t("gitAutoRefreshFailed")}</small>}
    {projectConflict && canPull ? <UiButton type="button" variant="ghost" size="sm"
      className="git-auto-sync-pull" data-tooltip={reason} onClick={event => {
        event.stopPropagation();
        if (onPull) onPull();
        else void refresh();
      }}>{t("gitAutoPull")}</UiButton> : canManualSync && <Button type="button" variant="ghost" className="git-auto-sync-refresh" aria-label={refreshLabel}
      data-tooltip={refreshLabel} disabled={state === "syncing" || !view.version} onClick={event => {
        event.stopPropagation();
        void refresh();
      }}>
      <Icon name="refresh" size={14} />
    </Button>}
  </span>;
}
