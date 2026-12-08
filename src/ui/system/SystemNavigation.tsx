import { Input } from "@helpra/ui/primitives";
import { localized } from "../localizedCopy.js";
import type { SystemSection } from "./systemBrowser.types.js";
import { useId } from "react";
import { Button, Icon } from "../primitives.js";
import { usePopover } from "../usePopover.js";
import { sectionHref } from "./systemCatalog.js";

export function SystemNavigation({
  sections,
  query,
  onQuery,
  active,
  wide,
  onBack,
  name,
  onNavigate,
}: {
  sections: SystemSection[];
  query: string;
  onQuery: (query: string) => void;
  active: string;
  wide: boolean;
  onBack: () => void;
  name: string;
  onNavigate: (id: string) => void;
}) {
  const menu = usePopover();
  const searchId = useId();
  const panel = wide
    ? { ref: menu.panel.ref, id: menu.panel.id, onToggle: menu.panel.onToggle }
    : menu.panel;
  return (
    <>
      <div className="system-tools">
        <Button variant="ghost" onClick={onBack} className="system-back">
          <Icon name="arrow" />
          {localized("На холст")}</Button>
        {!wide && (
          <Button {...menu.trigger} variant="ghost" icon="menu">
            {localized("Разделы")}</Button>
        )}
      </div>
      <nav
        className="system-navigation"
        aria-label={localized("%1: разделы дизайн-системы", name)}
      >
        <div
          {...panel}
          className={`system-navigation-panel ${wide ? "persistent" : "floating"}`}
        >
          <label className="system-search" htmlFor={searchId}>
            <Icon name="search" />
            <span className="system-visually-hidden">
              {localized("Поиск в дизайн-системе")}</span>
            <Input containerClassName="design-inline-field"
              id={searchId}
              type="search"
              value={query}
              onChange={(event) => onQuery(event.target.value)}
              placeholder={localized("Найти в системе…")}
            />
          </label>
          <ul className="system-section-links">
            {sections.map((section, index) => (
              <li
                key={section.id}
                className={
                  index > 0 &&
                  sections[index - 1]?.category !== section.category
                    ? "starts-group"
                    : undefined
                }
              >
                <a
                  href={sectionHref(section)}
                  aria-current={active === section.id ? "location" : undefined}
                  onClick={(event) => {
                    if (
                      event.button ||
                      event.ctrlKey ||
                      event.metaKey ||
                      event.shiftKey ||
                      event.altKey
                    )
                      return;
                    event.preventDefault();
                    if (!wide) menu.close();
                    onNavigate(section.id);
                  }}
                >
                  <Icon name={section.icon} />
                  <span>{section.label}</span>
                  {section.count !== undefined && (
                    <small>{section.count}</small>
                  )}
                </a>
              </li>
            ))}
          </ul>
          {!sections.length && (
            <p className="system-muted">{localized("Разделы не найдены.")}</p>
          )}
        </div>
      </nav>
    </>
  );
}
