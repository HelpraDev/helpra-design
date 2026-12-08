import { Button as UiButton } from "@helpra/ui/primitives";
import { registerLocalizedCopy } from "./localizedCopy.js";
import { localizedCopySystem } from "./localizedCopySystem.js";
registerLocalizedCopy(localizedCopySystem);
import { publicSandbox } from "./publicSandbox.js";
import { HeaderGitHubLink, HeaderPreferences } from "./HeaderControls.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesignClient } from "./api.js";
import type { DesignSystemCatalogItem } from "./models.js";
import type { SystemBrowserSource } from "./system/systemBrowser.types.js";
import type { StandaloneSystemSupplemental } from "./system/useSystemBrowser.js";
import { DESIGN_SYSTEM_SKILL_PATH } from '../contracts/design-system-skill.js';
import { SKILL_TOPIC } from './system/open-ds/openDsLinks.js';
import type { ReaderDocument } from '../contracts/system-reader.js';
import { Brand } from './Brand.js';
import { record, text } from "./system/systemTokens.js";
import {
  OPEN_DS_TOPICS,
  resolveOpenDsTokenState,
} from "./system/open-ds/openDsCatalogData.js";
import { OpenDsSymbols } from "./system/open-ds/OpenDsIcons.js";
import { OpenDsSections } from "./system/open-ds/OpenDsSections.js";
import { useOpenDsPersistence } from "./system/open-ds/useOpenDsPersistence.js";
import { SlidingNavigation } from "./system/open-ds/SlidingNavigation.js";
import { OverviewDocsRail, OverviewDocument, OverviewDocuments, overviewId, useOverviewDocuments, useOverviewLinks } from "./system/open-ds/OverviewDocuments.js";
import { useScrollFade } from "./useScrollFade.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { Button, Icon } from "./primitives.js";
import { Toast } from "./Toaster.js";
import { overlayMotion } from "./motion.js";
import { useExitPresence } from "./useExitPresence.js";
import { useStartupReady } from "./StartupSplash.js";
import { GitInitialPublish } from "./GitInitialPublish.js";

export function StandaloneSystemReader({
  client,
  systemId,
  systems = [],
  allowGit,
  source,
  supplemental,
  documents,
  onRefreshReader,
  onRequestSystems,
  onSelectSystem,
  onBack,
}: {
  client: DesignClient;
  systemId: string;
  systems?: DesignSystemCatalogItem[];
  allowGit: boolean;
  source: SystemBrowserSource;
  supplemental: StandaloneSystemSupplemental;
  documents?: ReaderDocument[];
  onRefreshReader?: () => void;
  onRequestSystems?: () => void;
  onSelectSystem?: (system: DesignSystemCatalogItem) => void;
  onBack: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const feedRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const [menuOpen, setMenuOpen] = useState(false);
  const menuPresent = useExitPresence(menuOpen, overlayMotion.popup.exit);
  const [activeTopic, setActiveTopic] = useState(0);
  const [activeDocument, setActiveDocument] = useState(overviewId);
  const [requestedDocument, setRequestedDocument] = useState<string>();
  const documentScrollTarget = useRef<number | undefined>(undefined);
  const [topicsOpen, setTopicsOpen] = useState(false);
  const topicsTrigger = useRef<HTMLButtonElement>(null);
  const topicsRail = useRef<HTMLElement>(null);
  useScrollFade(feedRef, { resetKey: systemId });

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

  const { docs: inventoryDocs, error: overviewError, ready: overviewReady } = useOverviewDocuments(client, systemId,
    documents ? source.contentRevision : persistence.contentRevision ?? source.contentRevision,
    documents, activeDocument, requestedDocument, onRefreshReader);
  const docs = useMemo(() => inventoryDocs.filter(doc => doc.docPath !== DESIGN_SYSTEM_SKILL_PATH), [inventoryDocs]);
  const skill = inventoryDocs.find(doc => doc.docPath === DESIGN_SYSTEM_SKILL_PATH);
  useStartupReady(overviewReady);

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

  const anchors = useRef<{ sections: number[]; documents: { id: string; top: number }[] }>({ sections: [], documents: [] });
  const measureScrollSpy = useCallback(() => {
    const feed = feedRef.current;
    if (!feed) return;
    if (documentScrollTarget.current !== undefined) {
      if (Math.abs(documentScrollTarget.current - feed.scrollTop) > 2) return;
      documentScrollTarget.current = undefined;
    }
    const threshold = feed.scrollTop + 26;
    const atBottom = feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 1;
    if (atBottom) {
      setActiveTopic(OPEN_DS_TOPICS.length - 1);
      return;
    }
    const matchedIndex = Math.max(0, anchors.current.sections.findLastIndex(top => top <= threshold));
    setActiveTopic(matchedIndex);
    if (matchedIndex === 0) {
      const target = anchors.current.documents.findLast(card => card.top <= threshold);
      setActiveDocument(target?.id ?? overviewId);
    }
  }, []);

  const scrollFrame = useRef(0);
  const syncScrollSpy = useCallback(() => {
    if (scrollFrame.current) return;
    scrollFrame.current = requestAnimationFrame(() => { scrollFrame.current = 0; measureScrollSpy(); });
  }, [measureScrollSpy]);
  useEffect(() => {
    const feed = feedRef.current;
    if (!feed) return;
    const sections = OPEN_DS_TOPICS.map(({ id }) => document.getElementById(id));
    const documents = [...feed.querySelectorAll<HTMLElement>('[data-overview-document]')];
    const index = () => {
      const origin = feed.getBoundingClientRect().top - feed.scrollTop;
      anchors.current = {
        sections: sections.map(section => section ? section.getBoundingClientRect().top - origin : Infinity),
        documents: documents.map(card => ({ id: card.id, top: card.getBoundingClientRect().top - origin })),
      };
      syncScrollSpy();
    };
    const observer = new ResizeObserver(index);
    observer.observe(feed);
    for (const section of [...sections, ...documents]) if (section) observer.observe(section);
    index();
    return () => { observer.disconnect(); cancelAnimationFrame(scrollFrame.current); scrollFrame.current = 0; };
  }, [docs, syncScrollSpy]);

  const closeTopics = useCallback(() => {
    setTopicsOpen(false);
    if (topicsTrigger.current?.offsetHeight) topicsTrigger.current.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!topicsOpen) return;
    topicsRail.current?.querySelector<HTMLElement>('[aria-current]')?.focus({ preventScroll: true });
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !topicsRail.current?.contains(event.target) && !topicsTrigger.current?.contains(event.target)) setTopicsOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && topicsTrigger.current?.offsetHeight) { event.preventDefault(); closeTopics(); }
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', escape); };
  }, [topicsOpen, closeTopics]);

  const scrollToSection = useCallback((sectionId: string, behavior?: ScrollBehavior) => {
    const feed = feedRef.current;
    const section = document.getElementById(sectionId);
    if (!feed || !section) return;
    const top = Math.max(0, Math.min(feed.scrollHeight - feed.clientHeight,
      feed.scrollTop + section.getBoundingClientRect().top - feed.getBoundingClientRect().top - 24));
    if (sectionId === SKILL_TOPIC) setRequestedDocument(sectionId);
    if (section.hasAttribute('data-overview-document')) {
      setActiveTopic(0);
      setActiveDocument(sectionId);
      setRequestedDocument(sectionId);
      documentScrollTarget.current = top;
    } else documentScrollTarget.current = undefined;
    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    feed.scrollTo({
      top,
      behavior: behavior ?? (reducedMotion ? "instant" : "smooth"),
    });
  }, []);

  const navigateSection = useCallback((sectionId: string) => {
    const hash = `#${sectionId}`;
    if (location.hash !== hash) history.pushState(history.state, "", hash);
    scrollToSection(sectionId);
  }, [scrollToSection]);
  const links = useOverviewLinks(inventoryDocs, navigateSection);

  useEffect(() => {
    if (!overviewReady) return;
    const followHash = () => {
      const hash = location.hash;
      const target = hash ? links.resolve(hash, DESIGN_SYSTEM_SKILL_PATH) : overviewId;
      if (target) scrollToSection(target, "instant");
    };
    if (location.hash) followHash();
    window.addEventListener("hashchange", followHash);
    return () => window.removeEventListener("hashchange", followHash);
  }, [links, overviewReady, scrollToSection]);

  const resumeScrollSpy = () => {
    documentScrollTarget.current = undefined;
    syncScrollSpy();
  };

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
      <header className="ds-shell-header" data-page-header="">
        <UiButton variant="ghost" size="sm"
          type="button"
          className="ds-shell-brand brand-link"
          aria-label={t("dsBackToHome")}
          onClick={onBack}
        >
          <Brand compact />
        </UiButton>

        <div className="helpra-action-menu">
          <UiButton variant="ghost" size="sm"
            ref={triggerRef}
            type="button"
            id="system-trigger"
            className="helpra-action-menu__trigger ds-shell-trigger"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls="system-picker"
            onClick={() => { if (!menuOpen) onRequestSystems?.(); setMenuOpen(!menuOpen); }}
          >
            <span className="ds-shell-system-title">{activeSystemName}</span>
            <Icon name="chevronDown" size={11} className="ds-icon ds-selector-chevron" />
          </UiButton>

          {menuPresent && (
            <div id="system-picker" ref={menuRef} className="ds-system-picker" hidden={!menuOpen} inert={!menuOpen}>
              <div
                id="systems"
                className="helpra-action-menu__popup helpra-action-menu__popup--start ds-menu-surface"
                role="menu"
                aria-label={t("designSystems")}
              >
                {availableSystems.map((item) => {
                  const selected = item.systemId === systemId;
                  return (
                    <UiButton variant="ghost" size="sm"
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
                    </UiButton>
                  );
                })}
              </div>
            </div>
          )}
        </div>
        {publicSandbox && <><HeaderPreferences /><HeaderGitHubLink /></>}
        {!publicSandbox && (allowGit || client.identity?.mode === "local") &&
          <GitInitialPublish client={client} kind="system" id={systemId} />}
      </header>

      <OpenDsSymbols />

      <Toast open={Boolean(persistence.saveError)} tone="error" className="ds-save-error">
        <span className="toast-message">{persistence.saveError}</span>
        <div className="toast-actions">
          <Button variant="ghost" icon="close" aria-label={t("close")} onClick={persistence.dismissSaveError} />
        </div>
      </Toast>

      <main className="ds-workspace" tabIndex={-1} data-editor-route-focus="" data-topics-open={topicsOpen || undefined}>
        <div className="ds-topics-bar">
          <UiButton variant="ghost" size="sm" ref={topicsTrigger} type="button" aria-label={t('dsNavAria')} aria-controls="ds-nav"
            aria-expanded={topicsOpen} onClick={() => setTopicsOpen(open => !open)}>
            <span>{t(OPEN_DS_TOPICS[activeTopic]?.labelKey ?? 'dsTopicOverview')}</span>
            <Icon name="chevronDown" size={12} className="ds-icon ds-selector-chevron" />
          </UiButton>
        </div>
        <SlidingNavigation label={t("dsNavAria")} navRef={topicsRail}>
          {OPEN_DS_TOPICS.flatMap((topic, index) => [
            <UiButton variant="ghost" size="sm"
              key={topic.id}
              type="button"
              className="ds-nav__item"
              data-section-target={topic.id}
              aria-current={activeTopic === index ? "location" : undefined}
              onClick={() => { navigateSection(topic.id); if (topicsOpen) closeTopics(); }}
            >
              <Icon name={topic.icon} size={15} className="ds-icon ds-nav__icon" />
              <span className="ds-nav__label">{t(topic.labelKey)}</span>
            </UiButton>,
            ...(topic.id === overviewId ? docs.filter(doc => !doc.isDefaultOverview).map(doc => (
              <UiButton variant="ghost" size="sm" key={doc.docPath} type="button" className="ds-nav__item ds-mobile-document"
                onClick={() => { navigateSection(`doc-${encodeURIComponent(doc.docPath)}`); closeTopics(); }}>
                <span className="ds-nav__label">{doc.title}</span>
              </UiButton>
            )) : []),
          ])}
        </SlidingNavigation>

        <div
          ref={feedRef}
          className="ds-feed"
          tabIndex={0}
          aria-label={t("dsFeedAria")}
          data-header-scroll=""
          onScroll={syncScrollSpy}
          onScrollEnd={resumeScrollSpy}
          onWheel={resumeScrollSpy}
          onTouchStart={resumeScrollSpy}
        >
          <div className="ds-pages">
            <OverviewDocuments docs={docs} error={overviewError} name={activeSystemName}
              helpra={systemId === "system-helpra" || activeSystemName.toLowerCase().startsWith("helpra")}
              links={links} />
            <OpenDsSections
              tokens={persistence.tokens}
              readOnly={!persistence.canEdit}
              onPatch={persistence.applyPatch}
              onCopy={copyValue}
            />
            <div className="ds-final-topic">
              {skill ? <OverviewDocument doc={skill} links={links} showFilename={false} />
                : <p id={SKILL_TOPIC} className="ds-prose" role={overviewError ? "alert" : undefined}>
                  {t(overviewError ? "dsSkillLoadError" : overviewReady ? "dsSkillEmpty" : "loadingShort")}
                </p>}
            </div>
          </div>
        </div>
        <OverviewDocsRail docs={docs} active={activeDocument} visible={activeTopic === 0} onNavigate={navigateSection} />
      </main>
    </div>
  );
}
