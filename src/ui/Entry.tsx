import { publicSandbox } from "./publicSandbox.js";
import { SandboxGitHub } from "./SandboxHeaderControls.js";
import { LanguageDropdown } from "./LanguageDropdown.js";
import { localized } from "./localizedCopy.js";
import { z } from "zod";
import { createContext, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { DesignClient, errorMessage } from "./api.js";
import { saveStoredToken } from "./authStorage.js";
import type { ProjectAction } from "./entry.types.js";
import {
  registrySchema,
  type DesignSystemCatalogItem,
  type ProjectCanvasSummary,
  type RecentItem,
  type WorkingCopy,
} from "./models.js";
import { Badge, Button, Icon, Notice } from "./primitives.js";
import { Brand } from "./Brand.js";
import {
  DesignSystemsCatalog,
  type DesignSystemDialogRequest,
} from "./DesignSystemsCatalog.js";
import { HomeRecents } from "./HomeRecents.js";
import { HomeProjectList } from "./HomeProjectList.js";
import { McpSettingsDialog } from "./McpSettingsDialog.js";
import { IdeStatusControl } from "./IdeStatusControl.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { setUiTheme, useUiTheme } from "./uiTheme.js";
export { ProjectDialog } from "./ProjectDialog.js";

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
  const rememberRef = useRef(false);
  const mountedRef = useRef(true);
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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
            {localized("Ключ доступа")}<input
              autoFocus
              type="password"
              autoComplete="off"
              ref={tokenInput}
              placeholder={localized("Ключ доступа к сервису")}
              required
            />
          </label>
          <label className="entry-remember">
            <input
              type="checkbox"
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

export const HomeHeaderAccessory = createContext<ReactNode>(null);

export function ProjectPicker({
  client,
  copies,
  recents = [],
  projectNames,
  designSystems = [],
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
}: {
  client: DesignClient;
  copies: WorkingCopy[];
  recents?: RecentItem[];
  projectNames: Partial<Record<string, string>>;
  designSystems?: DesignSystemCatalogItem[];
  designSystemsError?: string;
  now: number;
  onSelect: (copy: WorkingCopy) => void;
  onOpenCanvas: (copy: WorkingCopy, canvasId: string) => void;
  onOpenRecentCanvas: (workingCopyId: string, canvasId: string) => void;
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
}) {
  const { t } = useWorkbenchLanguage();
  const homeHeaderAccessory = useContext(HomeHeaderAccessory);
  const theme = useUiTheme();
  const canDesignSystems = client.can("design_list_design_systems");
  const isServer = client.identity?.mode === "server";
  const showSignOut = client.identity?.authMode === "remote_session";
  const [tab, setTab] = useState<"projects" | "systems">(() => new URLSearchParams(location.search).get("view") === "design-systems" ? "systems" : "projects");
  const [mcpOpen, setMcpOpen] = useState(false);
  useEffect(() => {
    client.host?.bridge.titleChanged?.({ title: "Helpra Design" });
    client.host?.bridge.selectionChanged?.({ artboardIds: [] });
  }, [client]);

  return (
    <div className="home-page">
      <div className="home-picker">
        <header className="home-topbar">
          <Brand variant="home" />
          <div className="home-topbar-controls">
            <LanguageDropdown />
            <button
              type="button"
              className="home-icon-btn"
              aria-label={theme === "dark" ? t("switchToLight") : t("switchToDark")}
              data-tooltip={theme === "dark" ? t("switchToLight") : t("switchToDark")}
              onClick={() => setUiTheme(theme === "dark" ? "light" : "dark")}
            >
              <Icon name={theme === "dark" ? "sun" : "moon"} size={16} />
            </button>
            {publicSandbox ? <><SandboxGitHub />{homeHeaderAccessory}</> : <>
            <Button
              variant="default"
              className="home-mcp-btn"
              data-testid="home-mcp-settings-btn"
              onClick={() => setMcpOpen(true)}
            >
              {t("mcpSettings")}
            </Button>
            <IdeStatusControl client={client} />
            </>}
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

        <main className="home-main">
          {!isServer && (
            <HomeRecents
              items={recents}
              onOpenCanvas={onOpenRecentCanvas}
              onOpenDesignSystem={onOpenRecentDesignSystem}
            />
          )}

          <section className="home-catalog">
            <h1 className="home-heading">
              {isServer
                ? t("publishedProjects")
                : tab === "systems"
                  ? t("designSystems")
                  : t("yourProjects")}
            </h1>

            <div className="home-toolbar">
              <div className="home-toolbar-actions">
                {tab === "systems" && canDesignSystems ? (
                  <>
                    {client.can("design_register_design_system") && (
                      <Button
                        icon="plus"
                        variant="primary"
                        onClick={() => onDesignSystemDialog?.({ mode: "register" })}
                      >
                        {t("addSystem")}
                      </Button>
                    )}
                    {client.can("design_clone_design_system") && (
                      <Button
                        icon="copy"
                        onClick={() => onDesignSystemDialog?.({ mode: "clone" })}
                      >
                        {t("clone")}
                      </Button>
                    )}
                  </>
                ) : (
                  <>
                    {client.can("design_open_project") && (
                      <Button
                        icon="plus"
                        variant="primary"
                        onClick={() => onAction("create")}
                      >
                        {t("newProject")}
                      </Button>
                    )}
                    {client.can("design_clone_project") && (
                      <Button icon="copy" onClick={() => onAction("clone")}>
                        {t("clone")}
                      </Button>
                    )}
                  </>
                )}
              </div>

              {canDesignSystems && (
                <div
                  className="segmented picker-tabs"
                  role="tablist"
                  aria-label={t("catalogSections")}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "projects"}
                    className={tab === "projects" ? "active" : ""}
                    onClick={() => setTab("projects")}
                  >
                    <span>{t("projectsTab")}</span>
                    <span className="tab-count">{copies.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "systems"}
                    className={tab === "systems" ? "active" : ""}
                    onClick={() => setTab("systems")}
                  >
                    <span>{t("systemsTab")}</span>
                    <span className="tab-count">{designSystems.length}</span>
                  </button>
                </div>
              )}
            </div>

            {tab === "systems" && canDesignSystems ? (
              <DesignSystemsCatalog
                client={client}
                systems={designSystems}
                error={designSystemsError}
                hideToolbar
                onOpenSystem={(item) => onOpenDesignSystem?.(item)}
                onRequestDialog={(request) => onDesignSystemDialog?.(request)}
                onRefresh={() => onRefreshDesignSystems?.() ?? Promise.resolve()}
              />
            ) : (
              <HomeProjectList
                client={client}
                copies={copies}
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
            )}
          </section>
        </main>
      </div>
      {!publicSandbox && mcpOpen && (
        <McpSettingsDialog
          client={client}
          onClose={() => setMcpOpen(false)}
        />
      )}
    </div>
  );
}
