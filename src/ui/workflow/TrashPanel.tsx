import { browserUuid } from '../../shared/browser-uuid.js';
import { useCallback, useContext, useMemo, useState } from "react";
import { lifecycleKindSchema } from "../../contracts/project-events.js";
import { restoreEntityResultSchema, trashListEntrySchema, trashListSchema, type TrashListEntry } from "../../contracts/trash.js";
import type { DesignClient } from "../api.js";
import { CustomSelect } from "../CustomSelect.js";
import { Button } from "../primitives.js";
import type { Topology } from "../models.js";
import type { EnqueueWorkingCopyMutation } from "../workingCopyMutations.js";
import { useWorkflowPages, workflowPagesSchema } from "./useWorkflowPages.js";
import { AccountSkeleton } from "../external/AccountControls.js";
import { refreshProjectCatalog } from "../external/project-catalog.js";
import { ResourceCacheContext } from "../external/resource-cache.js";
import { useWorkflowText } from "./workflowCopy.js";
import { workflowError } from "./workflowError.js";
import { entityNames } from "./workflowHistory.js";

const trashPages = workflowPagesSchema(trashListEntrySchema, trashListSchema);

export function TrashPanel({ client, workingCopyId, topology, projectName, changes, enqueueMutation, onRestored }: {
  client: DesignClient; workingCopyId: string; topology: Topology; projectName: string; changes: number;
  enqueueMutation: EnqueueWorkingCopyMutation; onRestored: () => Promise<boolean>;
}) {
  const text = useWorkflowText();
  const cache = useContext(ResourceCacheContext);
  const [kind, setKind] = useState<TrashListEntry["entityKind"]>();
  const [restoring, setRestoring] = useState<string>();
  const [error, setError] = useState<unknown>();
  const [lastRestored, setLastRestored] = useState("");
  const names = useMemo(() => entityNames(topology), [topology]);
  const load = useCallback((signal: AbortSignal, cursor?: string) => client.operation("design_list_trash",
    { workingCopyId, entityKind: kind, cursor, includeDetails: true, limit: 20 }, trashListSchema, signal), [client, workingCopyId, kind]);
  const key = `workflow:trash:${workingCopyId}:${client.projectAccess?.aclVersion ?? ""}:${kind ?? ""}`;
  const feed = useWorkflowPages(key, trashPages, load, changes);
  const canRestore = client.can("design_restore_entity");

  async function restore(item: TrashListEntry) {
    if (restoring || !feed.last || !canRestore) return;
    const { visibilityVersion } = feed.last;
    const operationId = browserUuid();
    setRestoring(item.trashId);
    setError(undefined);
    setLastRestored("");
    try {
      const restored = await enqueueMutation(async (expectedRevision, isCurrent) => {
        const result = await client.operation("design_restore_entity", { workingCopyId, trashId: item.trashId, operationId, expectedRevision,
          expectedVersion: item.version, expectedVisibilityVersion: visibilityVersion }, restoreEntityResultSchema);
        if (cache && client.identity?.mode === "external" && result.restored.some(entry => entry.entityKind === "canvas")) {
          void refreshProjectCatalog(cache, client);
        }
        if (isCurrent()) await onRestored();
        return isCurrent();
      });
      if (restored) setLastRestored(item.displayName ?? item.entityId);
    } catch (reason) {
      setError(reason);
    } finally {
      setRestoring(undefined);
      feed.reload();
    }
  }

  return <section className="workflow-feed" aria-label={text("trash")} aria-busy={feed.busy || Boolean(restoring)}>
    <div className="workflow-filter-row">
      <CustomSelect aria-label={text("objectFilter")} value={kind ?? ""} options={[
        { value: "", label: text("allObjects") },
        ...lifecycleKindSchema.options.map(value => ({ value, label: text(value) })),
      ]} onChange={value => { setKind(lifecycleKindSchema.safeParse(value).data); setError(undefined); }} />
    </div>
    {lastRestored && <p className="workflow-feed-state" role="status">{text("restored", lastRestored)}</p>}
    {Boolean(error || feed.error) && <div className="workflow-feed-state"><p className="workflow-error" role="alert">{workflowError(error || feed.error, text)}</p>
      {Boolean(feed.error) && <Button variant="ghost" onClick={feed.reload}>{text("retry")}</Button>}</div>}
    {!feed.last && !feed.error && (client.identity?.mode === "external" ? <AccountSkeleton rows={3} />
      : <p role="status" className="workflow-feed-state">{text("loading")}</p>)}
    {feed.last && feed.items.length === 0 && <p className="workflow-feed-state">{text("emptyTrash")}</p>}
    <ul className="workflow-event-list">{feed.items.map(item =>
      <li key={item.trashId} className="workflow-trash-row" data-trash-entity={item.entityId}>
        <div>
          <strong>{item.displayName ?? item.entityId}</strong>
          <small>{text(item.entityKind)} · {text("parent", item.parentId ? item.parentName ?? names.get(item.parentId) ?? item.parentId : projectName)}</small>
          {item.parentInTrash && <small>{text("restoreParent")}</small>}
        </div>
        {canRestore && <Button variant="ghost" icon="undo" disabled={Boolean(restoring) || item.parentInTrash || feed.busy}
          onClick={() => void restore(item)}>{text("restore")}</Button>}
      </li>)}</ul>
    {feed.last?.nextCursor && <Button className="workflow-more" variant="ghost" disabled={feed.busy} onClick={() => void feed.more()}>{text("more")}</Button>}
  </section>;
}
