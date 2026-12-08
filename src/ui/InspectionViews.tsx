import { Button as UiButton, Selectable } from "@helpra/ui/primitives";
import { localized } from "./localizedCopy.js";
import { useMemo, useState } from "react";
import type { DomNode } from "../contracts/render.js";
import type { Usages } from "./models.js";
import { Badge, Button, Empty, Icon, Notice } from "./primitives.js";
export function UsageList({
  result,
  onArtboard,
  onMore,
}: {
  result: Usages;
  onArtboard: (id: string) => void;
  onMore?: () => void;
}) {
  return (
    <section className="panel-section usage-list">
      <div className="section-heading">
        <span>{localized("Использования")}</span>
        <Badge>{result.usages.length}</Badge>
      </div>
      {!result.coverage.complete && (
        <Notice>
          {localized("Покрытие неполное:") + " "}{result.coverage.unknown} {localized("неизвестных связей.")}</Notice>
      )}
      {result.usages.map((usage) => (
        <UiButton variant="ghost" size="sm" key={usage.id} onClick={() => onArtboard(usage.artboardId)}>
          <span>
            <Icon name="grid" />
            {usage.artboardId}
          </span>
          <code>
            {usage.source.path}
            {usage.source.line ? `:${usage.source.line}` : ""}
          </code>
          <small>
            {usage.variant ?? usage.kind} · {usage.confidence}
          </small>
        </UiButton>
      ))}
      {!result.usages.length && (
        <p className="muted">{localized("Использования не найдены.")}</p>
      )}
      {result.nextCursor && onMore && (
        <Button onClick={onMore}>{localized("Показать ещё")}</Button>
      )}
    </section>
  );
}

export function DomTree({
  nodes,
  selected,
  onNode,
  onHover,
}: {
  nodes: DomNode[];
  selected?: string;
  onNode: (node: DomNode) => void;
  /** Negotiated previews highlight a hovered row without changing selection. */
  onHover?: (domId: string | null) => void;
}) {
  const [limit, setLimit] = useState(200);
  // Up to 10,000 lazy rows: resolve parents by index instead of scanning per row.
  const parents = useMemo(() => new Map(nodes.map((node) => [node.id, node.parentId])), [nodes]);
  if (!nodes.length)
    return (
      <Empty icon="code" title={localized("Дерево ещё не загружено")}>
        {localized("Откройте макет и дождитесь готовности предпросмотра.")}</Empty>
    );
  function depth(node: DomNode) {
    let count = 0;
    let parent = node.parentId;
    const seen = new Set<string>();
    while (parent && count < 12 && !seen.has(parent)) {
      seen.add(parent);
      count++;
      parent = parents.get(parent);
    }
    return count;
  }
  return (
    <div
      className="dom-tree"
      role="tree"
      aria-label={localized("Дерево элементов")}
      onMouseLeave={() => onHover?.(null)}
      onKeyDown={(event) => {
        const buttons = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>(
            '[role="treeitem"]',
          ),
        );
        const index = buttons.indexOf(
          document.activeElement as HTMLButtonElement,
        );
        const next =
          event.key === "ArrowDown"
            ? buttons[index + 1]
            : event.key === "ArrowUp"
              ? buttons[index - 1]
              : undefined;
        if (next) {
          event.preventDefault();
          next.focus();
          next.click();
        }
      }}
    >
      {nodes.slice(0, limit).map((node) => (
        <Selectable variant="block" ariaMode="selected"
          key={node.id}
          role="treeitem"
          selected={selected === node.id}
          aria-level={depth(node) + 1}
          className={selected === node.id ? "selected" : ""}
          style={{ paddingLeft: 12 + depth(node) * 10 }}
          onClick={() => onNode(node)}
          onMouseEnter={onHover && (() => onHover(node.id))}
          onFocus={onHover && (() => onHover(node.id))}
        >
          <Icon name={node.componentId ? "component" : "code"} size={13} />
          <span>{node.tag}</span>
          <small>{node.nodeId ?? node.text.slice(0, 24)}</small>
        </Selectable>
      ))}
      {nodes.length > limit && (
        <Button onClick={() => setLimit(limit + 200)}>
          {localized("Показать ещё") + " "}{Math.min(200, nodes.length - limit)}
        </Button>
      )}
    </div>
  );
}
