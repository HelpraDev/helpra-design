import { Checkbox, Input } from "@helpra/ui/primitives";
import { MotionTabs } from "./MotionSelection.js";
import { CatalogPanel } from "./home-motion.js";
import { HomeAccountMenu, type HomeAccount } from "./external/HomeAccountMenu.js";
import { publicSandbox } from "./publicSandbox.js";
import { GitHubStarPrompt } from "./GitHubStar.js";
import { HeaderGitHubLink, HeaderThemeButton } from "./HeaderControls.js";
import { LanguageDropdown } from "./LanguageDropdown.js";
import { localized } from "./localizedCopy.js";
import { StartupReady, useStartupDataDeadline, useStartupOpening, useStartupReady } from "./StartupSplash.js";
import { z } from "zod";
import { Suspense, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { DesignClient, errorMessage } from "./api.js";
import { saveStoredToken } from "./authStorage.js";
import type { ProjectAction } from "./entry.types.js";
import {
  registrySchema,
  type DesignSystemCatalogItem,
  type ProjectCanvasSummary,
  type RecentItem,
  type WorkingCopy,
} from "./homeModels.js";
import { Badge, Button, Icon, Notice } from "./primitives.js";
import { Toast } from "./Toaster.js";
import { Brand } from "./Brand.js";
import type { DesignSystemDialogRequest } from "./DesignSystemsCatalog.js";
import { HomeRecents } from "./HomeRecents.js";
import { AccountSkeleton } from './AccountSkeleton.js';
import { HomeProjectList } from "./HomeProjectList.js";
import { HomeCatalogAdd } from "./HomeCatalogAdd.js";
import { useScrollFade } from "./useScrollFade.js";
import { HomeIdeStatusControl } from "./HomeIdeStatusControl.js";

import {
  createDisabledLazy,
  createRetryableLazy,
  LazyDesignSystemsCatalog,
  LazyErrorBoundary,
  LazyModalSlot,
} from "./lazyViews.js";

const LazyMcpSettingsDialog = publicSandbox
  ? createDisabledLazy<typeof import("./McpSettingsDialog.js").McpSettingsDialog>()
  : createRetryableLazy(() => import("./McpSettingsDialog.js").then((m) => ({ default: m.McpSettingsDialog })));
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function Connect({
  onConnect,
}: {
  onConnect: (
    client: DesignClient,
    copies: WorkingCopy[],
    persistent: boolean,
  ) => void;
}) {
  const tokenInput = useRef<HTMLInputElement>(null);
  const startup = useStartupOpening();
  const rememberRef = useRef(false);
  const mountedRef = useRef(true);
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => { if (!startup) tokenInput.current?.focus(); }, [startup]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  async function connect(event: FormEvent) {
    event.preventDefault();
    const token = tokenInput.current?.value.trim() ?? "";
    if (!token) {
      setError(localized("Введите ключ доступа."));
      tokenInput.current?.focus();
      return;
    }
    setBusy(true);
    setError("");
    try {
      let client = new DesignClient(token);
      const identity = await client.identify();
      if (identity.mode === "remote") {
        await client.requestJson("/api/auth/session", { method: "POST", body: { token } }, z.unknown());
        client = new DesignClient();
        await client.identify();
      }
      const copies = await client.operation(
        "design_list_projects",
        {},
        registrySchema,
      );
      if (!mountedRef.current) return;
      const persistent = identity.mode !== "remote" && saveStoredToken(token, rememberRef.current);
      if (tokenInput.current) tokenInput.current.value = "";
      onConnect(client, copies.projects, persistent);
    } catch (reason) {
      if (mountedRef.current) setError(errorMessage(reason));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }
  return (
    <main className="entry-shell">
      <section className="entry-story">
        <Brand />
        <Badge tone="accent">{localized("Рабочая среда дизайна")}</Badge>
        <h1>Helpra Design</h1>
        <div className="entry-visual" aria-hidden="true">
          <div className="mini-sidebar">
            <i />
            <i />
            <i />
            <i />
          </div>
          <div className="mini-canvas">
            <div className="mini-board">
              <b />
              <i />
              <i />
              <em />
            </div>
            <div className="mini-board small">
              <b />
              <i />
              <em />
            </div>
          </div>
          <div className="mini-comment">
            <span>1</span>
            <b>{localized("Общее изменение")}</b>
            <i>{localized("Все использования")}</i>
          </div>
        </div>
      </section>
      <section className="entry-form">
        <div className="connection-icon">
          <Icon name="layers" size={28} />
        </div>
        <h2>{localized("Открыть рабочую среду")}</h2>
        <form onSubmit={(event) => void connect(event)}>
          <label>
            {localized("Ключ доступа")}<Input containerClassName="design-inline-field"
              type="password"
              autoComplete="off"
              ref={tokenInput}
              placeholder={localized("Ключ доступа к сервису")}
              required
            />
          </label>
          <label className="entry-remember">
            <Checkbox

              checked={remember}
              onChange={(event) => {
                rememberRef.current = event.target.checked;
                setRemember(event.target.checked);
              }}
            />
            <span>{localized("Запомнить ключ в этом браузере")}</span>
          </label>
          <small>
            {remember
              ? localized("Ключ сохранится в этом браузере до выхода.")
              : localized("Ключ хранится до закрытия этой вкладки.")}
          </small>
          {error && <Notice error>{error}</Notice>}
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? localized("Подключение…") : localized("Подключиться")}
            <Icon name="arrow" />
          </Button>
        </form>
        <div className="local-note">
          <span className="status-dot" />
          {localized("Режим и проекты доступны после подключения")}</div>
      </section>
    </main>
  );
}

export function ProjectPicker({
  client,
  copies,
  copyCount = copies.length,
  onMoreProjects,
  loadingProjects,
  moreProjectsError,
  recents = [],
  recentsLoading,
  recentsError,
  onRetryRecents,
  projectNames,
  designSystems = [],
  designSystemsLoading,
  designSystemsError = "",
  now,
  onSelect,
  onOpenCanvas,
  onOpenRecentCanvas,
  onOpenRecentDesignSystem,
  onAction,
  onOpenDesignSystem,
  onDesignSystemDialog,
  onRefreshDesignSystems,
  onEditProject,
  onRemoveProject,
  onChangeProjectDs,
  onDeleteCanvas,
  onRefreshProjects,
  onSignOut,
  externalHome,
  starPromptAvailable,
}: {
  client: DesignClient;
  copies: WorkingCopy[];
  copyCount?: number;
  onMoreProjects?: () => Promise<void>;
  loadingProjects?: boolean;
  moreProjectsError?: string;
  recents?: RecentItem[];
  recentsLoading?: boolean;
  recentsError?: string;
  onRetryRecents?: () => void;
  projectNames: Partial<Record<string, string>>;
  designSystems?: DesignSystemCatalogItem[];
  designSystemsLoading?: boolean;
  designSystemsError?: string;
  now: number;
  onSelect: (copy: WorkingCopy) => void;
  onOpenCanvas: (copy: WorkingCopy, canvasId: string) => void;
  onOpenRecentCanvas: (workingCopyId: string, canvasId: string, pageId?: string) => void;
  onOpenRecentDesignSystem: (systemId: string) => void;
  onAction: (action: ProjectAction) => void;
  onOpenDesignSystem?: (system: DesignSystemCatalogItem) => void;
  onDesignSystemDialog?: (request: DesignSystemDialogRequest) => void;
  onRefreshDesignSystems?: () => Promise<void>;
  onEditProject: (copy: WorkingCopy) => void;
  onRemoveProject: (copy: WorkingCopy) => void;
  onChangeProjectDs: (copy: WorkingCopy) => void;
  onDeleteCanvas: (copy: WorkingCopy, canvas: ProjectCanvasSummary) => void;
  onRefreshProjects?: () => Promise<void>;
  onSignOut: () => void;
  externalHome?: HomeAccount;
  starPromptAvailable: boolean;
}) {
  const { t, language } = useWorkbenchLanguage();
  const canDesignSystems = client.can("design_list_design_systems");
  const isServer = client.identity?.mode === "server";
  const showSignOut = client.identity?.authMode === "remote_session";
  const [tab, setTab] = useState<"projects" | "systems">(() => new URLSearchParams(location.search).get("view") === "design-systems" ? "systems" : "projects");
  const showingProjects = tab === "projects" || !canDesignSystems;
  useStartupReady(showingProjects && !recentsLoading);
  useStartupDataDeadline(showingProjects && Boolean(recentsLoading));
  const [expandedProject, setExpandedProject] = useState<string | null>(null);
  function selectTab(next: "projects" | "systems") {
    if (tab === next) return;
    setTab(next);
    if (publicSandbox) return;
    const url = new URL(location.href);
    if (next === "systems") url.searchParams.set("view", "design-systems");
    else url.searchParams.delete("view");
    history.replaceState(history.state, "", url);
  }
  const [mcpOpen, setMcpOpen] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  useScrollFade(mainRef, { resetKey: tab });
  useEffect(() => {
    client.host?.bridge.titleChanged?.({ title: "Helpra Design" });
    client.host?.bridge.selectionChanged?.({ artboardIds: [] });
  }, [client]);
  useEffect(() => {
    if (publicSandbox) return;
    const timer = setTimeout(() => {
      LazyDesignSystemsCatalog.preload();
    }, 300);
    return () => clearTimeout(timer);
  }, []);

  return (
    <div className="home-page">
      <div className="home-picker">
        <header className="home-topbar" data-page-header="">
          <Brand variant="home" />
          <div className="home-topbar-controls">
            {!publicSandbox && (
              <HomeIdeStatusControl client={client} />
            )}
            <HeaderGitHubLink iconOnly />
            <HeaderThemeButton />
            {!publicSandbox && (
              <Button
                variant="default"
                className="home-mcp-btn"
                data-testid="home-mcp-settings-btn"
                onClick={() => setMcpOpen(true)}
              >
                <Icon name="unplug" size={15} />
                <span lang={language}>{t("mcpSettings")}</span>
              </Button>
            )}
            <LanguageDropdown />
            {externalHome && (
              <HomeAccountMenu account={externalHome} onSignOut={onSignOut} />
            )}
            {!publicSandbox && showSignOut && (
              <Button
                variant="ghost"
                icon="logout"
                className="home-signout-btn"
                onClick={onSignOut}
              >
                {t("signOut")}
              </Button>
            )}
          </div>
        </header>

        <main className="home-main" ref={mainRef} data-header-scroll="">
          {!isServer && (recentsLoading ? <AccountSkeleton rows={2} /> :
            <HomeRecents
              items={recents}
              onOpenCanvas={onOpenRecentCanvas}
              onOpenDesignSystem={onOpenRecentDesignSystem}
            />
          )}
          <section className="home-catalog">
            <div className="home-toolbar">
              <h1 className="home-heading" tabIndex={-1} data-editor-route-focus="">
                {isServer
                  ? t("publishedProjects")
                  : tab === "systems" && canDesignSystems
                    ? t("designSystems")
                    : t("yourProjects")}
              </h1>
              <div className="home-toolbar-actions">
                <HomeCatalogAdd
                  client={client}
                  tab={canDesignSystems ? tab : "projects"}
                  copies={copies}
                  onProjectAction={onAction}
                  onSystemAction={onDesignSystemDialog}
                />
                {canDesignSystems && (
                  <MotionTabs className="picker-tabs" label={t("catalogSections")} activeTabId={tab}
                    onTabChange={id => { if (id === "projects" || id === "systems") selectTab(id); }}
                    items={[
                      { id: "projects", label: t("projectsTab"), badge: <span className="tab-count">{copyCount}</span> },
                      { id: "systems", label: t("systemsTab"), badge: designSystemsLoading ? undefined : <span className="tab-count">{designSystems.length}</span> },
                    ]} />
                )}
              </div>
            </div>

            <div className="home-catalog-panels">
              <CatalogPanel active={tab === "systems" && canDesignSystems}>
                {designSystemsLoading ? <AccountSkeleton rows={3} /> : (
                  <LazyErrorBoundary
                    resetKey="home:systems"
                    onRetry={LazyDesignSystemsCatalog.reset}
                    fallback={({ retry, reload, needsReload }) => (
                      <Notice error>
                        <StartupReady />
                        {needsReload
                          ? localized("Не удалось загрузить модуль интерфейса. Обновите страницу, чтобы восстановить работу.")
                          : localized("Не удалось загрузить модуль интерфейса. Проверьте соединение и попробуйте ещё раз.")}{" "}
                        <Button variant={needsReload ? "ghost" : "primary"} onClick={retry}>
                          {localized("Повторить")}
                        </Button>
                        {needsReload && (
                          <>
                            {" "}
                            <Button variant="primary" onClick={reload}>
                              {localized("Обновить страницу")}
                            </Button>
                          </>
                        )}
                      </Notice>
                    )}
                  >
                    <Suspense fallback={<AccountSkeleton rows={3} />}>
                      <StartupReady />
                      <LazyDesignSystemsCatalog.Component
                        client={client}
                        systems={designSystems}
                        allowGit={externalHome?.admin}
                        error={designSystemsError}
                        onOpenSystem={(item) => onOpenDesignSystem?.(item)}
                        onRefresh={() => onRefreshDesignSystems?.() ?? Promise.resolve()}
                      />
                    </Suspense>
                  </LazyErrorBoundary>
                )}
              </CatalogPanel>
              <CatalogPanel active={tab === "projects" || !canDesignSystems}>
                <HomeProjectList
                  client={client}
                  copies={copies}
                  expandedId={expandedProject}
                  onExpanded={setExpandedProject}
                  projectNames={projectNames}
                  designSystems={designSystems}
                  now={now}
                  onOpenProject={onSelect}
                  onOpenCanvas={onOpenCanvas}
                  onOpenDesignSystem={(item) => onOpenDesignSystem?.(item)}
                  onEditProject={onEditProject}
                  onRemoveProject={onRemoveProject}
                  onChangeProjectDs={onChangeProjectDs}
                  onDeleteCanvas={onDeleteCanvas}
                  onRefreshProjects={onRefreshProjects}
                />
                {onMoreProjects && <Button disabled={loadingProjects} onClick={() => void onMoreProjects()}>{t('showMore')}</Button>}
              </CatalogPanel>
            </div>
          </section>
        </main>
      </div>
      <Toast open={Boolean(recentsError)} tone="error">
        <span className="toast-message">{recentsError}</span>
        <div className="toast-actions"><Button variant="ghost" onClick={onRetryRecents}>{t('retry')}</Button></div>
      </Toast>
      <Toast open={tab === 'projects' && Boolean(moreProjectsError)} tone="error">
        <span className="toast-message">{moreProjectsError}</span>
        <div className="toast-actions"><Button variant="ghost" disabled={loadingProjects} onClick={() => void onMoreProjects?.()}>{t('retry')}</Button></div>
      </Toast>
      {starPromptAvailable && !recentsLoading && <GitHubStarPrompt />}
      {!publicSandbox && mcpOpen && (
        <LazyModalSlot
          title={t("mcpSettings")}
          resetKey="mcp-settings"
          onRetry={LazyMcpSettingsDialog.reset}
          onClose={() => setMcpOpen(false)}
        >
          <LazyMcpSettingsDialog.Component
            client={client}
            onClose={() => setMcpOpen(false)}
          />
        </LazyModalSlot>
      )}
    </div>
  );
}
