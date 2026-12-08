import { useOverlayDismissal } from "@helpra/ui/primitives";
import { Component, lazy, Suspense, type ComponentProps, type ComponentType, type ReactNode } from "react";
import { AccountSkeleton } from "./AccountSkeleton.js";
import { localized } from "./localizedCopy.js";
import { Button, Dialog, Empty, Notice } from "./primitives.js";
import { publicSandbox } from "./publicSandbox.js";
import { StartupReady } from "./StartupSplash.js";

export { SystemRouteLoading } from "./SystemRouteLoading.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface RetryableLazy<T extends ComponentType<any>> {
  readonly Component: ComponentType<ComponentProps<T>>;
  readonly preload: () => void;
  readonly reset: () => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createDisabledLazy<T extends ComponentType<any>>(): RetryableLazy<T> {
  return {
    Component: () => null,
    preload: () => undefined,
    reset: () => undefined,
  };
}

/**
 * Distinguishes transient dynamic-import fetch errors from module-evaluation errors,
 * which Chromium caches in its ES module map for the same URL until the page reloads.
 */
export function isDynamicImportFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError|Load failed/i.test(
    error.message,
  );
}

let pageReloader = (): void => {
  window.location.reload();
};

/** Test hook to observe or override page reload recovery. */
export function setPageReloaderForTest(reloader?: () => void): void {
  pageReloader = reloader ?? (() => window.location.reload());
}

/**
 * Wraps React.lazy so a failed dynamic import can be retried with a fresh import()
 * instead of staying stuck on React.lazy's cached rejection.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createRetryableLazy<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
): RetryableLazy<T> {
  let inner = lazy(load);
  const Dynamic = (props: ComponentProps<T>) => {
    const Target = inner as ComponentType<ComponentProps<T>>;
    return <Target {...props} />;
  };
  return {
    Component: Dynamic,
    preload: () => {
      void load().catch(() => undefined);
    },
    reset: () => {
      inner = lazy(load);
    },
  };
}

interface LazyErrorBoundaryProps {
  resetKey?: string | number;
  onRetry?: () => void;
  fallback: (args: { error: unknown; retry: () => void; reload: () => void; needsReload: boolean }) => ReactNode;
  children: ReactNode;
}

interface LazyErrorBoundaryState {
  error: unknown;
  attempt: number;
  retries: number;
}

export class LazyErrorBoundary extends Component<LazyErrorBoundaryProps, LazyErrorBoundaryState> {
  override state: LazyErrorBoundaryState = { error: null, attempt: 0, retries: 0 };

  static getDerivedStateFromError(error: unknown): Partial<LazyErrorBoundaryState> {
    return { error };
  }

  override componentDidCatch(error: unknown): void {
    // Keep raw Chromium/module diagnostic details in console diagnostics, never in user-facing UI text.
    console.warn("[helpra-design] lazy view load failed:", error);
  }

  override componentDidUpdate(prevProps: LazyErrorBoundaryProps): void {
    if (this.state.error !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null, retries: 0 });
    }
  }

  private readonly retry = () => {
    this.props.onRetry?.();
    this.setState((prev) => ({ error: null, attempt: prev.attempt + 1, retries: prev.retries + 1 }));
  };

  private readonly reload = () => {
    pageReloader();
  };

  override render(): ReactNode {
    if (this.state.error !== null) {
      // Offer page reload immediately for cached ES module-evaluation errors, or after an
      // in-place Retry did not resolve the failure.
      const needsReload = this.state.retries > 0 || !isDynamicImportFetchError(this.state.error);
      return this.props.fallback({
        error: this.state.error,
        retry: this.retry,
        reload: this.reload,
        needsReload,
      });
    }
    return <div key={this.state.attempt} style={{ display: "contents" }}>{this.props.children}</div>;
  }
}

function PendingModalDismissal({ onClose }: { onClose: () => void }) {
  useOverlayDismissal({
    document: typeof document === "undefined" ? null : document,
    contains: () => true,
    onDismiss: onClose,
  });
  return null;
}

export function LazyModalSlot({
  title,
  onClose,
  onRetry,
  resetKey,
  showLoading = true,
  children,
}: {
  title: string;
  onClose: () => void;
  onRetry?: () => void;
  resetKey?: string | number;
  showLoading?: boolean;
  children: ReactNode;
}) {
  const handleCloseAfterError = () => {
    onRetry?.();
    onClose();
  };
  return (
    <LazyErrorBoundary
      resetKey={resetKey}
      onRetry={onRetry}
      fallback={({ retry, reload, needsReload }) => (
        <Dialog title={title} onClose={handleCloseAfterError}>
          <div className="dialog-body">
            <Notice error>
              {needsReload
                ? localized("Не удалось загрузить модуль интерфейса. Обновите страницу, чтобы восстановить работу.")
                : localized("Не удалось загрузить форму. Повторите попытку.")}
            </Notice>
            <div className="dialog-actions">
              <Button variant="ghost" type="button" onClick={handleCloseAfterError}>
                {localized("Закрыть")}
              </Button>
              <Button variant={needsReload ? "ghost" : "primary"} type="button" onClick={retry}>
                {localized("Повторить")}
              </Button>
              {needsReload && (
                <Button variant="primary" type="button" onClick={reload}>
                  {localized("Обновить страницу")}
                </Button>
              )}
            </div>
          </div>
        </Dialog>
      )}
    >
      <Suspense
        fallback={showLoading ? (
          <Dialog title={title} onClose={onClose}>
            <div className="dialog-body">
              <AccountSkeleton rows={2} />
              <div className="dialog-actions">
                <Button variant="ghost" type="button" onClick={onClose}>
                  {localized("Отмена")}
                </Button>
              </div>
            </div>
          </Dialog>
        ) : <PendingModalDismissal onClose={onClose} />}
      >
        {children}
      </Suspense>
    </LazyErrorBoundary>
  );
}

export function LazyRouteSlot({
  fallback,
  errorTitle,
  onBack,
  onRetry,
  resetKey,
  children,
}: {
  fallback: ReactNode;
  errorTitle: string;
  onBack?: () => void;
  onRetry?: () => void;
  resetKey?: string | number;
  children: ReactNode;
}) {
  return (
    <LazyErrorBoundary
      resetKey={resetKey}
      onRetry={onRetry}
      fallback={({ retry, reload, needsReload }) => <>
        <StartupReady />
        <Empty
          title={errorTitle}
          action={
            <div className="project-actions">
              <Button variant={needsReload ? "ghost" : "primary"} onClick={retry} data-editor-route-focus="">
                {localized("Повторить")}
              </Button>
              {needsReload && (
                <Button variant="primary" onClick={reload}>
                  {localized("Обновить страницу")}
                </Button>
              )}
              {onBack && (
                <Button variant="ghost" onClick={onBack}>
                  {localized("Назад")}
                </Button>
              )}
            </div>
          }
        >
          {needsReload
            ? localized("Не удалось загрузить модуль интерфейса. Обновите страницу, чтобы восстановить работу.")
            : localized("Не удалось загрузить модуль интерфейса. Проверьте соединение и попробуйте ещё раз.")}
        </Empty>
      </>}
    >
      <Suspense fallback={fallback}>{children}</Suspense>
    </LazyErrorBoundary>
  );
}

export const LazyWorkbench = createRetryableLazy(() => import("./ProjectWorkbenchRoute.js").then((m) => ({ default: m.ProjectWorkbenchRoute })));
export const LazyStandaloneSystemView = createRetryableLazy(() => import("./SystemView.js").then((m) => ({ default: m.StandaloneSystemView })));
export const LazyProjectDialog = publicSandbox
  ? createDisabledLazy<typeof import("./ProjectDialog.js").ProjectDialog>()
  : createRetryableLazy(() => import("./ProjectDialog.js").then((m) => ({ default: m.ProjectDialog })));
const loadHomeModals = () => import("./HomeModals.js");
export const LazyEditProjectDialog = publicSandbox
  ? createDisabledLazy<typeof import("./HomeModals.js").EditProjectDialog>()
  : createRetryableLazy(() => loadHomeModals().then((m) => ({ default: m.EditProjectDialog })));
export const LazyRemoveProjectDialog = publicSandbox
  ? createDisabledLazy<typeof import("./HomeModals.js").RemoveProjectDialog>()
  : createRetryableLazy(() => loadHomeModals().then((m) => ({ default: m.RemoveProjectDialog })));
export const LazyChangeProjectDsDialog = publicSandbox
  ? createDisabledLazy<typeof import("./HomeModals.js").ChangeProjectDsDialog>()
  : createRetryableLazy(() => loadHomeModals().then((m) => ({ default: m.ChangeProjectDsDialog })));
export const LazyDeleteCanvasDialog = publicSandbox
  ? createDisabledLazy<typeof import("./HomeModals.js").DeleteCanvasDialog>()
  : createRetryableLazy(() => loadHomeModals().then((m) => ({ default: m.DeleteCanvasDialog })));
const loadDesignSystemsCatalog = () => import("./DesignSystemsCatalog.js");
export const LazyDesignSystemsCatalog = createRetryableLazy(() => loadDesignSystemsCatalog().then((m) => ({ default: m.DesignSystemsCatalog })));
export const LazyDesignSystemDialog = publicSandbox
  ? createDisabledLazy<typeof import("./DesignSystemsCatalog.js").DesignSystemDialog>()
  : createRetryableLazy(() => loadDesignSystemsCatalog().then((m) => ({ default: m.DesignSystemDialog })));
