import { Button } from "@helpra/ui/primitives";
import { AccountSkeleton } from "./AccountSkeleton.js";
import { Brand } from "./Brand.js";
import { useCanvasSurface } from "./external/canvas-surface.js";
import { localized } from "./localizedCopy.js";
import { useStartupOpening } from "./StartupSplash.js";

export function SystemRouteLoading({ onBack }: { onBack: () => void }) {
  const surface = useCanvasSurface();
  const startup = useStartupOpening();
  if (startup) return null;

  return (
    <main className="ds-shell" tabIndex={-1} data-editor-route-focus="loading"
      aria-label={localized("Открытие дизайн-системы")}>
      <header className="ds-shell-header" data-page-header="">
        <Button variant="ghost" size="sm" type="button" className="ds-shell-brand brand-link"
          onClick={onBack} aria-label={localized("Назад")}>
          <Brand compact />
        </Button>
      </header>
      <div className="system-loading">
        <AccountSkeleton rows={3} startedAt={surface.loadingStartedAt} />
      </div>
    </main>
  );
}
