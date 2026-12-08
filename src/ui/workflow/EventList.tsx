import { useCallback, useEffect, useMemo, useState } from "react";
import { projectEventSchema, projectEventsSchema, type ProjectEvent } from "../../contracts/project-events.js";
import type { DesignClient } from "../api.js";
import { CustomSelect } from "../CustomSelect.js";
import { Button } from "../primitives.js";
import type { Topology } from "../models.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { formatRelativeTime } from "../approvals/approvalUtils.js";
import { useWorkflowPages, workflowPagesSchema } from "./useWorkflowPages.js";
import { AccountSkeleton } from "../external/AccountControls.js";
import { entityNames, eventFilters, historyFilters, historyObjectName, originalLocation, type EventFilter, type ObjectFilter } from "./workflowHistory.js";
import { useWorkflowText, type WorkflowText } from "./workflowCopy.js";
import { workflowError } from "./workflowError.js";
import { ApprovalStatusGlyph } from "../approvals/ApprovalStatusGlyph.js";
import { workflowStatusName } from "./workflowPresentation.js";

const eventPages = workflowPagesSchema(projectEventSchema, projectEventsSchema);

function EventStatus({ value, text }: { value: ProjectEvent["from"]; text: WorkflowText }) {
  if (!value || !("statusId" in value)) return null;
  const label = value.explicit ? workflowStatusName(value, text) : text("unset");
  return <span className="workflow-event-status" data-tooltip={value.explicit ? text(value.category) : undefined}>
    <ApprovalStatusGlyph status={value.explicit ? value.category : null} color={value.color} size={12} />
    {label}
  </span>;
}

function EventRow({ event, names, projectName, now, date, language, text }: {
  event: ProjectEvent; names: ReadonlyMap<string, string>; projectName: string; now: number;
  date: Intl.DateTimeFormat; language: "en" | "ru"; text: WorkflowText;
}) {
  const location = originalLocation(event);
  const fromStatus = event.from && "statusId" in event.from;
  const toStatus = event.to && "statusId" in event.to;
  const hasTransition = (fromStatus || toStatus) && event.action !== "approval_note_changed";
  const exact = date.format(new Date(event.at));
  return <li className="workflow-event" data-event-id={event.eventId} data-event-action={event.action}>
    <div className="workflow-event-head">
      <strong>{text(event.action)}</strong>
      <time dateTime={event.at} tabIndex={0} data-tooltip={exact} aria-label={exact}>{formatRelativeTime(event.at, now, language)}</time>
    </div>
    <span className="workflow-event-object">{historyObjectName(event, names, projectName, text)}</span>
    {hasTransition && <div className="workflow-event-transition">
      <EventStatus value={event.from} text={text} />
      {fromStatus && toStatus && <span>→</span>}
      <EventStatus value={event.to} text={text} />
    </div>}
    {location && <small>{text("parent", location.parentId ? names.get(location.parentId) ?? location.parentId : projectName)}</small>}
    <small><span data-private="">{event.actorDisplay}</span> · {text(event.channel)}</small>
  </li>;
}

export function EventList({ client, workingCopyId, selectedId, topology, projectName, changes }: {
  client: DesignClient; workingCopyId: string; selectedId: string; topology: Topology; projectName: string; changes: number;
}) {
  const text = useWorkflowText();
  const { language } = useWorkbenchLanguage();
  const [eventFilter, setEventFilter] = useState<EventFilter>("");
  const [objectFilter, setObjectFilter] = useState<ObjectFilter>("");
  const [now, setNow] = useState(Date.now);
  const selected = objectFilter === "selected" ? selectedId : "";
  const filters = useMemo(() => historyFilters(eventFilter, objectFilter, selected), [eventFilter, objectFilter, selected]);
  const load = useCallback((signal: AbortSignal, cursor?: string) => client.operation("design_list_project_events",
    { workingCopyId, ...filters, cursor, limit: 20, includeDetails: true }, projectEventsSchema, signal), [client, workingCopyId, filters]);
  const key = `workflow:history:${workingCopyId}:${client.projectAccess?.aclVersion ?? ""}:${JSON.stringify(filters)}`;
  const feed = useWorkflowPages(key, eventPages, load, changes);
  const names = useMemo(() => entityNames(topology), [topology]);
  const date = useMemo(() => new Intl.DateTimeFormat(language === "ru" ? "ru-RU" : "en-US",
    { dateStyle: "medium", timeStyle: "long" }), [language]);
  const objectOptions = [
    { value: "", label: text("allObjects") },
    { value: "selected", label: text("selectedArtboard"), description: names.get(selectedId), disabled: !selectedId },
    { value: "artboard", label: text("artboard") }, { value: "page", label: text("page") }, { value: "canvas", label: text("canvas") },
  ];
  const eventOptions = [
    { value: "", label: text("allEvents") },
    { value: "statusEvents", label: text("statusEvents") }, { value: "lifecycleEvents", label: text("lifecycleEvents") },
    { value: "configEvents", label: text("configEvents") }, { value: "sourceEvents", label: text("sourceEvents") },
  ];
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  return <section className="workflow-feed" aria-label={text("history")} aria-busy={feed.busy}>
    <div className="workflow-filter-row">
      <CustomSelect aria-label={text("objectFilter")} value={objectFilter === "selected" && !selectedId ? "" : objectFilter}
        options={objectOptions} onChange={value => {
          if (value === "" || value === "selected" || value === "artboard" || value === "page" || value === "canvas") setObjectFilter(value);
        }} />
      <CustomSelect aria-label={text("eventFilter")} value={eventFilter} options={eventOptions} onChange={value => {
        if (value === "" || Object.hasOwn(eventFilters, value)) setEventFilter(value as EventFilter);
      }} />
    </div>
    {Boolean(feed.error) && <div className="workflow-feed-state"><p role="alert" className="workflow-error">{workflowError(feed.error, text)}</p>
      <Button variant="ghost" onClick={feed.reload}>{text("retry")}</Button></div>}
    {!feed.last && !feed.error && (client.identity?.mode === "external" ? <AccountSkeleton rows={3} />
      : <p role="status" className="workflow-feed-state">{text("loading")}</p>)}
    {feed.last && !feed.items.length && <p className="workflow-feed-state">{text(eventFilter || objectFilter ? "emptyHistoryFilter" : "noHistory")}</p>}
    <ol className="workflow-event-list">{feed.items.map(event =>
      <EventRow key={event.eventId} event={event} names={names} projectName={projectName} now={now} date={date} language={language} text={text} />)}</ol>
    {feed.last?.nextCursor && <Button className="workflow-more" variant="ghost" disabled={feed.busy} onClick={() => void feed.more()}>{text("more")}</Button>}
  </section>;
}
