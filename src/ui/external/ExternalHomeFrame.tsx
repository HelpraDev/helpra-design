import { useRef, type ReactNode } from "react";
import { useScrollFade } from "../useScrollFade.js";
import { Brand } from "../Brand.js";
import { Button } from "../primitives.js";
import { errorMessage } from "../api.js";
import { AccountMenu } from "./AccountMenu.js";
import { AccountSkeleton } from "./AccountControls.js";
import { useAccountText } from "./account-copy.js";
import { useCanvasSurface } from "./canvas-surface.js";
import { Toast } from "../Toaster.js";
import { useStartupOpening, useStartupReady } from "../StartupSplash.js";

export function ExternalHomeFrame({ admin, failure, onRetry }: {
  admin: boolean; failure?: { error: unknown }; onRetry?: () => void;
}) {
  const text = useAccountText();
  const main = useRef<HTMLElement>(null);
  useScrollFade(main);
  const surface = useCanvasSurface();
  const startup = useStartupOpening();
  useStartupReady(Boolean(failure) && surface.visible);
  if (startup && !failure) return null;
  const content: ReactNode = failure ? <a href="/" data-editor-route-focus="">{text('home')}</a> : <AccountSkeleton rows={4} startedAt={surface.loadingStartedAt} />;
  return <div className="home-page">
    <div className="home-picker">
      <header className="home-topbar" data-page-header="">
        <Brand variant="home" />
        <div className="home-topbar-controls"><AccountMenu admin={admin} preferences /></div>
      </header>
      <main className="home-main" ref={main} data-header-scroll="" tabIndex={failure ? undefined : -1}
        aria-label={failure ? undefined : text('home')} data-editor-route-focus={failure ? undefined : "loading"}>{content}</main>
    </div>
    <Toast open={Boolean(failure)} tone="error">
      <span className="toast-message">{failure && errorMessage(failure.error)}</span>
      <div className="toast-actions"><Button variant="ghost" onClick={onRetry}>{text("integrationRetry")}</Button></div>
    </Toast>
  </div>;
}
