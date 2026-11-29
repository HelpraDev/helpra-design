import "../styles.css";
import { StageScrollbar } from "./StageScrollbar";
import { ArrowLeft, Menu, PanelLeft, PanelLeftOpen, SunMoon, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { useFocusLayer } from "../focus-layer";
import { cx } from "../class-names";
import { HelpraLogo } from "../helpra-logo/HelpraLogo";
import { PanelResizeHandle, panelResizeTrackSize } from "../panel-resize-handle/PanelResizeHandle";
import { ProfileAvatar } from "../profile-avatar/ProfileAvatar";
import { useShellSidebarResize } from "../shell-resizer";
import { ShellNavControl, shellNavigationSections } from "../shell-nav-icon-graphic/ShellNavIconGraphic";
import type { ShellNavigationSource } from "../shell-nav-icon-graphic/ShellNavIconGraphic";
export type { ShellNavIcon, ShellNavItem, ShellNavSection, ShellNavigationSource } from "../shell-nav-icon-graphic/ShellNavIconGraphic";

interface AppShellBaseProps {
  readonly activeItemId: string;
  readonly eyebrow: string;
  readonly title: string;
  readonly subtitle?: string | null | undefined;
  readonly profileName: string;
  readonly profileCaption: string;
  readonly profileAvatarLabel?: string | undefined;
  readonly profileActions?: ReactNode | undefined;
  readonly navigationLabel?: string | undefined;
  readonly onThemeToggle?: (() => void) | undefined;
  readonly onNavItemSelect: (itemId: string) => void;
  readonly sidebarBackAction?: SidebarBackAction | undefined;
  readonly sidebarBrand?: ReactNode | undefined;
  readonly sidebarCollapsible?: boolean | undefined;
  readonly sidebarContent?: ReactNode | undefined;
  readonly showStageTopbar?: boolean | undefined;
  readonly actionsOnlyTitle?: string | undefined;
  readonly actionsOnlyHeading?: ReactNode | undefined;
  readonly stageTopbarVariant?: "default" | "actions-only" | undefined;
  readonly stageVariant?: "default" | "immersive" | undefined;
  readonly themeToggleLabel?: string | undefined;
  readonly topbarActions?: ReactNode | undefined;
  readonly children: ReactNode;
}

interface SidebarBackAction {
  readonly focusRequestKey?: number | undefined;
  readonly label: string;
  readonly onSelect: () => void;
}

export type AppShellProps = AppShellBaseProps & ShellNavigationSource;

type ShellStyle = CSSProperties & {
  "--helpra-resize-handle-width": string;
  "--helpra-sidebar-min-width": string;
  "--helpra-sidebar-width": string;
};

const minSidebarWidth = 236;
const maxSidebarWidth = 340;
const defaultSidebarWidth = 236;
const stageMinWidth = 640;
const sidebarKeyboardStep = 24;

export function AppShell(props: AppShellProps) {
  const {
    activeItemId,
    eyebrow,
    title,
    subtitle,
    profileName,
    profileCaption,
    profileAvatarLabel,
    profileActions,
    navigationLabel = "Основная навигация",
    onThemeToggle,
    onNavItemSelect,
    sidebarBackAction,
    sidebarBrand,
    sidebarCollapsible = false,
    sidebarContent,
    showStageTopbar = true,
    actionsOnlyTitle,
    actionsOnlyHeading,
    stageTopbarVariant = "default",
    stageVariant = "default",
    themeToggleLabel = "Переключить тему",
    topbarActions,
    children
  } = props;
  const navigationId = useId();
  const sidebarId = useId();
  const titleId = useId();
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const stageScrollRef = useRef<HTMLElement | null>(null);
  const sidebarBackRef = useRef<HTMLButtonElement | null>(null);
  const sidebarCollapseRef = useRef<HTMLButtonElement | null>(null);
  const sidebarRestoreRef = useRef<HTMLButtonElement | null>(null);
  const sidebarFocusTargetRef = useRef<"collapse" | "restore" | null>(null);
  const [isMobileNavOpen, setMobileNavOpen] = useState(false);
  const [isSidebarHidden, setSidebarHidden] = useState(false);
  const {
    isResizing,
    maxSize: sidebarMaxWidth,
    separatorProps: sidebarResizeProps,
    size: sidebarWidth
  } = useShellSidebarResize({
    containerRef: shellRef,
    defaultSize: defaultSidebarWidth,
    fallbackMaxSize: maxSidebarWidth,
    maxSizeForContainer: sidebarMaxWidthFor,
    minSize: minSidebarWidth,
    step: sidebarKeyboardStep
  });
  const shellStyle: ShellStyle = {
    "--helpra-resize-handle-width": `${panelResizeTrackSize}px`,
    "--helpra-sidebar-min-width": `${minSidebarWidth}px`,
    "--helpra-sidebar-width": `${sidebarWidth}px`
  };

  useEffect(() => {
    if ((sidebarBackAction?.focusRequestKey ?? 0) > 0) {
      sidebarBackRef.current?.focus();
    }
  }, [sidebarBackAction?.focusRequestKey]);

  useEffect(() => {
    const focusTarget = sidebarFocusTargetRef.current;
    if (focusTarget === null) {
      return;
    }

    sidebarFocusTargetRef.current = null;
    const target = focusTarget === "restore" ? sidebarRestoreRef.current : sidebarCollapseRef.current;
    target?.focus();
  }, [isSidebarHidden]);

  useEffect(() => {
    if (!sidebarCollapsible) {
      setSidebarHidden(false);
      return;
    }

    const compactViewport = window.matchMedia("(max-width: 760px)");
    const restoreSidebarForCompactViewport = () => {
      if (compactViewport.matches) {
        setSidebarHidden(false);
      }
    };

    restoreSidebarForCompactViewport();
    compactViewport.addEventListener("change", restoreSidebarForCompactViewport);
    return () => compactViewport.removeEventListener("change", restoreSidebarForCompactViewport);
  }, [sidebarCollapsible]);

  const isImmersiveStage = stageVariant === "immersive";
  const hasActionsOnlyScrollbar = !isImmersiveStage && stageTopbarVariant === "actions-only";
  const isActionsOnlyTitleVisible = stageTopbarVariant === "actions-only" &&
    (actionsOnlyTitle !== undefined || actionsOnlyHeading != null);
  const isStageTitleVisible = stageTopbarVariant !== "actions-only" ||
    (isActionsOnlyTitleVisible && actionsOnlyHeading == null);
  const sidebarNavigationSections = shellNavigationSections(props);
  const hasGroupedNavigation = sidebarNavigationSections.some((section) => section.label);

  const drawerOpen = hasGroupedNavigation && isMobileNavOpen;
  useFocusLayer(sidebarRef, drawerOpen, () => setMobileNavOpen(false), menuButtonRef);

  useEffect(() => {
    if (!isMobileNavOpen) return;
    const viewport = window.matchMedia("(max-width: 760px)");
    const closeOutsideMobileLayout = () => {
      if (!hasGroupedNavigation || !viewport.matches) setMobileNavOpen(false);
    };
    closeOutsideMobileLayout();
    viewport.addEventListener("change", closeOutsideMobileLayout);
    return () => viewport.removeEventListener("change", closeOutsideMobileLayout);
  }, [hasGroupedNavigation, isMobileNavOpen]);

  const handleNavItemSelect = useCallback(
    (itemId: string) => {
      onNavItemSelect(itemId);
      setMobileNavOpen(false);
    },
    [onNavItemSelect]
  );

  const hideSidebar = useCallback(() => {
    sidebarFocusTargetRef.current = "restore";
    setSidebarHidden(true);
  }, []);

  const showSidebar = useCallback(() => {
    sidebarFocusTargetRef.current = "collapse";
    setSidebarHidden(false);
  }, []);

  return (
    <div
      className={cx(
        "helpra-shell",
        hasGroupedNavigation && "helpra-shell--grouped-nav",
        isImmersiveStage && "helpra-shell--immersive",
        isSidebarHidden && "helpra-shell--sidebar-hidden",
        isResizing && "is-resizing"
      )}
      ref={shellRef}
      style={shellStyle}
    >
      {hasGroupedNavigation ? (
        <header className="helpra-mobile-bar" inert={drawerOpen}>
          <HelpraLogo compact data-component-variant="compact" />
          <button
            ref={menuButtonRef}
            aria-controls={sidebarId}
            aria-expanded={isMobileNavOpen}
            aria-label="Открыть навигацию"
            className="helpra-mobile-bar__menu"
            onClick={() => setMobileNavOpen(true)}
            type="button"
          >
            <Menu aria-hidden="true" size={18} strokeWidth={2} />
            <span>Меню</span>
          </button>
        </header>
      ) : null}
      <aside
        ref={sidebarRef}
        role={drawerOpen ? "dialog" : undefined}
        aria-modal={drawerOpen || undefined}
        tabIndex={drawerOpen ? -1 : undefined}
        aria-label="Боковая панель"
        className={cx("helpra-sidebar", isMobileNavOpen && "is-mobile-open")}
        hidden={isSidebarHidden}
        id={sidebarId}
      >
        <div className={cx("helpra-sidebar__brand", sidebarCollapsible && "helpra-sidebar__brand--collapsible")}>
          <div className="helpra-sidebar__brand-content">{sidebarBrand ?? <HelpraLogo compact data-component-variant="compact" />}</div>
          {sidebarCollapsible ? (
            <button
              aria-controls={sidebarId}
              aria-expanded="true"
              aria-label="Скрыть боковую панель"
              className="helpra-sidebar__collapse"
              onClick={hideSidebar}
              ref={sidebarCollapseRef}
              title="Скрыть боковую панель"
              type="button"
            >
              <PanelLeft aria-hidden="true" size={17} strokeWidth={1.9} />
            </button>
          ) : null}
          {hasGroupedNavigation ? (
            <button
              aria-label="Закрыть навигацию"
              className="helpra-sidebar__close"
              onClick={() => setMobileNavOpen(false)}
              type="button"
            >
              <X aria-hidden="true" size={18} strokeWidth={2} />
            </button>
          ) : null}
        </div>
        <div className="helpra-sidebar__body">
          {sidebarBackAction ? (
            <div className="helpra-sidebar__back">
              <button
                aria-label={sidebarBackAction.label}
                className="helpra-sidebar__back-button"
                onClick={sidebarBackAction.onSelect}
                ref={sidebarBackRef}
                type="button"
              >
                <ArrowLeft aria-hidden="true" size={18} strokeWidth={1.9} />
                <span>{sidebarBackAction.label}</span>
              </button>
            </div>
          ) : null}
          <nav aria-label={navigationLabel} className="helpra-nav" id={navigationId}>
            {sidebarNavigationSections.map((section, index) => (
              <div className="helpra-nav__group" key={section.label ?? `nav-section-${index}`}>
                {section.label ? <span className="helpra-nav__section">{section.label}</span> : null}
                {section.items.map((item) => (
                  <ShellNavControl activeItemId={activeItemId} item={item} key={item.id} onSelect={handleNavItemSelect} />
                ))}
              </div>
            ))}
          </nav>
          {sidebarContent ? <div className="helpra-sidebar__content">{sidebarContent}</div> : null}
        </div>
        <div className={cx("helpra-profile", profileAvatarLabel && "helpra-profile--with-avatar")}>
          {profileAvatarLabel ? (
            <ProfileAvatar
              accessibleLabel={`Профиль: ${profileName}`}
              className="helpra-profile__avatar"
              label={profileAvatarLabel}
              size="sm"
              title={profileName}
            />
          ) : null}
          <div className="helpra-profile__summary">
            <strong>{profileName}</strong>
            <span>{profileCaption}</span>
          </div>
          <div className="helpra-profile__actions">
            {profileActions ?? (onThemeToggle && (
              <button aria-label={themeToggleLabel} className="helpra-profile__theme" onClick={onThemeToggle} type="button">
                <SunMoon aria-hidden="true" size={18} strokeWidth={2} />
              </button>
            ))}
          </div>
        </div>
      </aside>
      {isSidebarHidden ? (
        <div className="helpra-sidebar-restore-rail">
          <button
            aria-controls={sidebarId}
            aria-expanded="false"
            aria-label="Показать боковую панель"
            className="helpra-sidebar__restore"
            onClick={showSidebar}
            ref={sidebarRestoreRef}
            title="Показать боковую панель"
            type="button"
          >
            <PanelLeftOpen aria-hidden="true" size={18} strokeWidth={1.9} />
          </button>
        </div>
      ) : null}
      {drawerOpen ? (
        <button
          aria-label="Закрыть навигацию"
          tabIndex={-1}
          className="helpra-mobile-nav-backdrop is-open"
          onClick={() => setMobileNavOpen(false)}
          type="button"
        />
      ) : null}
      {isSidebarHidden ? null : (
        <PanelResizeHandle
          className="helpra-resize-handle"
          isResizing={isResizing}
          label="Изменить ширину боковой панели"
          max={sidebarMaxWidth}
          min={minSidebarWidth}
          orientation="vertical"
          resizeProps={{ ...sidebarResizeProps, inert: drawerOpen }}
          value={sidebarWidth}
        />
      )}
      <main
        inert={drawerOpen}
        aria-label={isImmersiveStage || !showStageTopbar || !isStageTitleVisible ? title : undefined}
        aria-labelledby={isImmersiveStage || !showStageTopbar || !isStageTitleVisible ? undefined : titleId}
        className={cx("helpra-stage", stageTopbarVariant === "actions-only" && "helpra-stage--actions-only")}
        ref={stageScrollRef}
      >
        {isImmersiveStage || !showStageTopbar ? null : (
          <header
            className={cx(
              "helpra-stage__topbar",
              stageTopbarVariant === "actions-only" && "helpra-stage__topbar--actions-only",
              isActionsOnlyTitleVisible && "helpra-stage__topbar--with-title"
            )}
          >
            {stageTopbarVariant === "actions-only" ? (
              !isActionsOnlyTitleVisible ? null : (
                <div className="helpra-stage__actions-only-title">
                  {actionsOnlyHeading ?? <h1 id={titleId}>{actionsOnlyTitle}</h1>}
                </div>
              )
            ) : (
              <div className="helpra-stage__title">
                <span>{eyebrow}</span>
                <h1 id={titleId}>{title}</h1>
                {subtitle ? <p>{subtitle}</p> : null}
              </div>
            )}
            {topbarActions ? <div className="helpra-stage__actions">{topbarActions}</div> : null}
          </header>
        )}
        <div className="helpra-stage__body">{children}</div>
      </main>
      {hasActionsOnlyScrollbar ? <StageScrollbar stageRef={stageScrollRef} /> : null}
    </div>
  );
}

function sidebarMaxWidthFor(shellWidth: number): number {
  return Math.max(
    minSidebarWidth,
    Math.min(maxSidebarWidth, shellWidth - stageMinWidth - panelResizeTrackSize)
  );
}
