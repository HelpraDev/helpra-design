import { publicSandbox } from "./publicSandbox.js";
import { SandboxGitHub, SandboxPreferences } from "./SandboxHeaderControls.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesignClient } from "./api.js";
import type { DesignSystemCatalogItem } from "./models.js";
import type { SystemBrowserSource } from "./system/systemBrowser.types.js";
import type { StandaloneSystemSupplemental } from "./system/useSystemBrowser.js";
import { record, text } from "./system/systemTokens.js";
import {
  OPEN_DS_TOPICS,
  resolveOpenDsTokenState,
} from "./system/open-ds/openDsCatalogData.js";
import { OpenDsIcon, OpenDsSymbols } from "./system/open-ds/OpenDsIcons.js";
import { OpenDsSections } from "./system/open-ds/OpenDsSections.js";
import { useOpenDsPersistence } from "./system/open-ds/useOpenDsPersistence.js";
import { SlidingNavigation } from "./system/open-ds/SlidingNavigation.js";
import { OverviewDocsRail, OverviewDocuments, overviewId, useOverviewDocuments } from "./system/open-ds/OverviewDocuments.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

import markUrl from "./assets/helpra-mark.svg?inline";

export function StandaloneSystemReader({
  client,
  systemId,
  systems = [],
  source,
  supplemental,
  onSelectSystem,
  onBack,
}: {
  client: DesignClient;
  systemId: string;
  systems?: DesignSystemCatalogItem[];
  source: SystemBrowserSource;
  supplemental: StandaloneSystemSupplemental;
  onSelectSystem?: (system: DesignSystemCatalogItem) => void;
  onBack: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const feedRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const [menuOpen, setMenuOpen] = useState(false);
  const [activeTopic, setActiveTopic] = useState(0);
  const [activeDocument, setActiveDocument] = useState(overviewId);
  const [scrolled, setScrolled] = useState(false);

  const manifest = record(source.catalog.manifest?.data);
  const metadata = record(source.catalog.tokens?.data);
  const fallbackName = text(manifest.name) ?? text(metadata.name) ?? t("designSystem");

  const availableSystems = useMemo(() => {
    const list = systems.filter((item) => item.available);
    if (list.some((item) => item.systemId === systemId)) return list;
    const matched = systems.find((item) => item.systemId === systemId);
    return [
      matched ?? {
        systemId,
        name: fallbackName,
        rootPath: "",
        lastOpenedAt: new Date().toISOString(),
        available: true,
        connectedProjects: [],
      },
      ...list,
    ];
  }, [fallbackName, systemId, systems]);

  const activeSystemName = useMemo(
    () => availableSystems.find((item) => item.systemId === systemId)?.name ?? fallbackName,
    [availableSystems, fallbackName, systemId],
  );

  const initialTokens = useMemo(
    () => resolveOpenDsTokenState(source.catalog, supplemental),
    [source.catalog, supplemental],
  );

  const persistence = useOpenDsPersistence(
    client,
    systemId,
    source.contentRevision,
    initialTokens,
  );

  const { docs, error: overviewError } = useOverviewDocuments(client, systemId, persistence.contentRevision ?? source.contentRevision);

  useEffect(() => {
    const previous = document.title;
    document.title = `${activeSystemName} · Helpra Design`;
    return () => {
      document.title = previous;
    };
  }, [activeSystemName]);

  useEffect(() => {
    if (!menuOpen) return;
    const selectedBtn = menuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]');
    selectedBtn?.focus();

    function handlePointerDown(event: PointerEvent) {
      const target = event.target;
      if (
        target instanceof Node &&
        !menuRef.current?.contains(target) &&
        !triggerRef.current?.contains(target)
      ) {
        setMenuOpen(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" || event.key === "Tab") {
        setMenuOpen(false);
        triggerRef.current?.focus();
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const items = [
          ...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ?? []),
        ];
        if (!items.length) return;
        const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
        const step = event.key === "ArrowDown" ? 1 : -1;
        const nextIndex = ((currentIndex < 0 ? 0 : currentIndex) + step + items.length) % items.length;
        items[nextIndex]?.focus();
        event.preventDefault();
        event.stopPropagation();
      }
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [menuOpen]);

  const syncScrollSpy = useCallback(() => {
    const feed = feedRef.current;
    if (!feed) return;
    setScrolled(feed.scrollTop > 0);
    const threshold = feed.getBoundingClientRect().top + 26;
    const atBottom = feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 1;
    if (atBottom) {
      setActiveTopic(OPEN_DS_TOPICS.length - 1);
      return;
    }
    let matchedIndex = 0;
    for (let i = 0; i < OPEN_DS_TOPICS.length; i += 1) {
      const topic = OPEN_DS_TOPICS[i];
      const section = topic ? document.getElementById(topic.id) : null;
      if (section && section.getBoundingClientRect().top <= threshold) {
        matchedIndex = i;
      }
    }
    setActiveTopic(matchedIndex);
    if (matchedIndex === 0) {
      const target = [...feed.querySelectorAll('[data-overview-document]')]
        .findLast(card => card.getBoundingClientRect().top <= threshold);
      setActiveDocument(target?.id ?? overviewId);
    }
  }, []);

  useEffect(() => { syncScrollSpy(); }, [docs, syncScrollSpy]);

  const scrollToSection = useCallback((sectionId: string) => {
    const feed = feedRef.current;
    const section = document.getElementById(sectionId);
    if (!feed || !section) return;
    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    feed.scrollTo({
      top: Math.max(
        0,
        feed.scrollTop + section.getBoundingClientRect().top - feed.getBoundingClientRect().top - 24,
      ),
      behavior: reducedMotion ? "instant" : "smooth",
    });
  }, []);

  const copyValue = useCallback((value: string) => {
    void navigator.clipboard?.writeText(value).catch(() => undefined);
  }, []);

  return (
    <div
      className="ds-shell"
      data-ds-instance={persistence.instanceId}
      data-save-state={persistence.saving ? "saving" : "idle"}
    >
      <style>{persistence.scopedCss}</style>
      <header className="ds-shell-header">
        <button
          type="button"
          className="ds-shell-brand"
          aria-label={t("dsBackToHome")}
          onClick={onBack}
        >
          <img src={markUrl} width="25" height="23" alt="Helpra" />
        </button>

        <div className="helpra-action-menu">
          <button
            ref={triggerRef}
            type="button"
            id="system-trigger"
            className="helpra-action-menu__trigger ds-shell-trigger"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls="system-picker"
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            <span className="ds-shell-system-title">{activeSystemName}</span>
            <OpenDsIcon symbol="ds-icon-chevron-down" size={11} className="ds-shell-chevron" />
          </button>

          {menuOpen && (
            <div id="system-picker" ref={menuRef} className="ds-system-picker">
              <div
                id="systems"
                className="helpra-action-menu__popup helpra-action-menu__popup--start ds-menu-surface"
                role="menu"
                aria-label={t("designSystems")}
              >
                {availableSystems.map((item) => {
                  const selected = item.systemId === systemId;
                  return (
                    <button
                      key={item.systemId}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={
                        selected
                          ? "helpra-action-menu__item helpra-selectable-block ds-menu-row is-selected"
                          : "helpra-action-menu__item helpra-selectable-block ds-menu-row"
                      }
                      onClick={() => {
                        setMenuOpen(false);
                        if (!selected) onSelectSystem?.(item);
                        triggerRef.current?.focus();
                      }}
                    >
                      <span className="helpra-action-menu__label">
                        <span className="ds-system-name">{item.name}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
        {publicSandbox && <><SandboxPreferences /><SandboxGitHub /></>}
      </header>

      <OpenDsSymbols />

      {persistence.saveError ? (
        <div className="ds-save-error" role="alert">
          <span className="ds-save-error__text">{persistence.saveError}</span>
          <button
            type="button"
            className="ds-save-error__close"
            aria-label={t("close")}
            onClick={persistence.dismissSaveError}
          >
            ×
          </button>
        </div>
      ) : null}

      <main className="ds-workspace">
        <SlidingNavigation label={t("dsNavAria")}>
          {OPEN_DS_TOPICS.map((topic, index) => (
            <button
              key={topic.id}
              type="button"
              className="ds-nav__item"
              data-section-target={topic.id}
              aria-current={activeTopic === index ? "location" : undefined}
              onClick={() => scrollToSection(topic.id)}
            >
              <OpenDsIcon symbol={topic.symbol} size={15} className="ds-nav__icon" />
              <span className="ds-nav__label">{t(topic.labelKey)}</span>
            </button>
          ))}
        </SlidingNavigation>

        <div
          ref={feedRef}
          className="ds-feed"
          tabIndex={0}
          aria-label={t("dsFeedAria")}
          data-scrolled={scrolled ? "" : undefined}
          onScroll={syncScrollSpy}
        >
          <div className="ds-pages">
            <OverviewDocuments docs={docs} error={overviewError} name={activeSystemName}
              helpra={systemId === "system-helpra" || activeSystemName.toLowerCase().startsWith("helpra")}
              onNavigate={scrollToSection} />
            <OpenDsSections
              tokens={persistence.tokens}
              readOnly={!persistence.canEdit}
              onPatch={persistence.applyPatch}
              onCopy={copyValue}
            />
          </div>
        </div>
        <OverviewDocsRail docs={docs} active={activeDocument} visible={activeTopic === 0} onNavigate={scrollToSection} />
      </main>
    </div>
  );
}
