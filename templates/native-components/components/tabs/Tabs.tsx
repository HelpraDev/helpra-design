import "../styles.css";
import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { cx } from "../class-names";

export interface TabItem {
  readonly disabled?: boolean;
  readonly id: string;
  readonly label: ReactNode;
  readonly panel: ReactNode;
}

export interface TabsProps {
  readonly activeTabId?: string;
  readonly className?: string;
  readonly defaultActiveTabId?: string;
  readonly items: readonly TabItem[];
  readonly label: string;
  readonly onTabChange?: (tabId: string) => void;
}

export function Tabs({ activeTabId, className, defaultActiveTabId, items, label, onTabChange }: TabsProps) {
  const tabsId = useId();
  const [internalActiveId, setInternalActiveId] = useState(defaultActiveTabId ?? firstSelectableTabId(items));
  const selectedId = activeTabId ?? internalActiveId;
  const selectedItem = selectedTab(items, selectedId);
  const listRef = useRef<HTMLDivElement | null>(null);
  const selectedItemId = selectedItem?.id ?? null;
  const hasSelectableTab = selectedItemId !== null;

  useEffect(() => {
    const list = listRef.current;
    if (!list) {
      return;
    }

    const updateOverflow = () => markTabListOverflow(list);
    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateOverflow);
    resizeObserver?.observe(list);
    list.addEventListener("scroll", updateOverflow, { passive: true });
    updateOverflow();

    return () => {
      resizeObserver?.disconnect();
      list.removeEventListener("scroll", updateOverflow);
    };
  }, [hasSelectableTab]);

  useEffect(() => {
    const list = listRef.current;
    if (!list || selectedItemId === null) {
      return;
    }

    revealSelectedTab(list, selectedItemId);
    markTabListOverflow(list);
  }, [selectedItemId]);

  if (!selectedItem) {
    return null;
  }

  function selectTab(tabId: string): void {
    if (activeTabId === undefined) {
      setInternalActiveId(tabId);
    }
    onTabChange?.(tabId);
  }

  function moveTabFocus(event: KeyboardEvent<HTMLDivElement>): void {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      return;
    }

    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='tab']:not(:disabled)"));
    const currentIndex = tabs.findIndex((tab) => tab === document.activeElement);

    if (tabs.length === 0 || currentIndex < 0) {
      return;
    }

    event.preventDefault();
    const nextTab = tabForKey(event.key, tabs, currentIndex);

    if (!nextTab) {
      return;
    }

    const nextTabId = nextTab.dataset.tabId;

    if (!nextTabId) {
      return;
    }

    nextTab.focus();
    selectTab(nextTabId);
  }

  return (
    <section className={cx("helpra-tabs", className)}>
      <div aria-label={label} className="helpra-tabs__list" onKeyDown={moveTabFocus} ref={listRef} role="tablist">
        {items.map((item) => {
          const isSelected = item.id === selectedItem.id;
          const tabId = tabButtonId(tabsId, item.id);

          return (
            <button
              aria-controls={tabPanelId(tabsId, item.id)}
              aria-selected={isSelected}
              className={cx("helpra-tabs__tab", isSelected && "is-active")}
              data-tab-id={item.id}
              disabled={item.disabled}
              id={tabId}
              key={item.id}
              onClick={() => selectTab(item.id)}
              role="tab"
              tabIndex={isSelected ? 0 : -1}
              type="button"
            >
              {item.label}
            </button>
          );
        })}
      </div>
      {items.map((item) => {
        const isSelected = item.id === selectedItem.id;

        return (
          <div
            aria-labelledby={tabButtonId(tabsId, item.id)}
            className="helpra-tabs__panel"
            hidden={!isSelected}
            id={tabPanelId(tabsId, item.id)}
            key={item.id}
            role="tabpanel"
            tabIndex={0}
          >
            {item.panel}
          </div>
        );
      })}
    </section>
  );
}

const tabListEdgeTolerance = 1;
// The width of the faded edge in tabs.css: a chosen tab stops short of it, so its label never fades out.
const tabListFadeWidth = 40;

// A narrow screen scrolls the strip; the faded edge shows that more tabs are hidden there.
function markTabListOverflow(list: HTMLElement): void {
  const maxScrollLeft = list.scrollWidth - list.clientWidth;
  list.toggleAttribute("data-overflow-start", maxScrollLeft > tabListEdgeTolerance && list.scrollLeft > tabListEdgeTolerance);
  list.toggleAttribute(
    "data-overflow-end",
    maxScrollLeft > tabListEdgeTolerance && list.scrollLeft < maxScrollLeft - tabListEdgeTolerance
  );
}

function revealSelectedTab(list: HTMLElement, tabId: string): void {
  const maxScrollLeft = list.scrollWidth - list.clientWidth;
  if (maxScrollLeft <= tabListEdgeTolerance) {
    return;
  }

  const tab = Array.from(list.querySelectorAll<HTMLElement>("[role='tab']")).find(
    (candidate) => candidate.dataset.tabId === tabId
  );
  if (!tab) {
    return;
  }

  // The tab's edges in the strip's scrolled content. At either end of the scroll that edge has no fade.
  const listRect = list.getBoundingClientRect();
  const tabRect = tab.getBoundingClientRect();
  const tabStart = tabRect.left - listRect.left + list.scrollLeft;
  const tabEnd = tabRect.right - listRect.left + list.scrollLeft;
  if (tabStart < list.scrollLeft + tabListFadeWidth) {
    list.scrollLeft = Math.max(0, tabStart - tabListFadeWidth);
  } else if (tabEnd > list.scrollLeft + list.clientWidth - tabListFadeWidth) {
    list.scrollLeft = Math.min(maxScrollLeft, tabEnd - list.clientWidth + tabListFadeWidth);
  }
}

function firstSelectableTabId(items: readonly TabItem[]): string {
  return items.find((item) => !item.disabled)?.id ?? items[0]?.id ?? "";
}

function selectedTab(items: readonly TabItem[], tabId: string): TabItem | undefined {
  return items.find((item) => item.id === tabId && !item.disabled) ?? items.find((item) => !item.disabled);
}

function tabButtonId(tabsId: string, tabId: string): string {
  return `${tabsId}-${tabId}-tab`;
}

function tabPanelId(tabsId: string, tabId: string): string {
  return `${tabsId}-${tabId}-panel`;
}

function tabForKey(
  key: string,
  tabs: readonly HTMLButtonElement[],
  currentIndex: number
): HTMLButtonElement | undefined {
  if (key === "Home") {
    return tabs[0] ?? tabs[currentIndex];
  }

  if (key === "End") {
    return tabs[tabs.length - 1] ?? tabs[currentIndex];
  }

  const offset = key === "ArrowRight" ? 1 : -1;
  const nextIndex = (currentIndex + offset + tabs.length) % tabs.length;
  return tabs[nextIndex] ?? tabs[currentIndex];
}
