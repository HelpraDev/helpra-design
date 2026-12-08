import { SlidingRail } from "../SlidingRail.js";
import { memo, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useScrollFade } from "../useScrollFade.js";
import { Brand } from "../Brand.js";
import { Button, Icon } from "../primitives.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { useAccountText } from "./account-copy.js";
import { AccountMenu } from "./AccountMenu.js";
import { externalCopy } from "./copy.js";
import { AccountLink } from "./AccountLink.js";
import { publicSandbox } from "../publicSandbox.js";

const adminLinks = [
  ["integrations", <Icon name="settings" size={15} />],
  ["people", <Icon name="userPlus" size={15} />],
  ["projects", <Icon name="layers" size={15} />],
  ["roles", <Icon name="shield" size={15} />],
] as const;
const personalLinks = [
  ["profile", <Icon name="userRound" size={15} />],
  ["tokens", <Icon name="key" size={15} />],
] as const;

const compactSettingsLayout = "(max-width: 700px)";
const wideSettingsLayout = "(min-width: 960px)";

function subscribeWideSettingsLayout(change: () => void) {
  const media = matchMedia(wideSettingsLayout);
  media.addEventListener("change", change);
  return () => media.removeEventListener("change", change);
}

function AccountPermissionNotes({ people }: { people: boolean }) {
  const text = useAccountText();
  return <aside className="account-permission-notes" aria-label={text("roleNotes")}>
    {!people && <p>{text("projectRoleHelp")}</p>}
    <p><strong>{text("admin")}</strong> — {people ? text("adminHelp") : `${text("adminAccess")}.`}</p>
    {people && <p><strong>{text("defaultRole")}</strong> {text("defaultHelp")}</p>}
    <AccountLink page="roles">{text("configureRolePermissions")}</AccountLink>
  </aside>;
}

const AccountTopbar = memo(function AccountTopbar({ admin, busy, onSignOut }: {
  admin: boolean; busy?: boolean; onSignOut?: () => void;
}) {
  const { language } = useWorkbenchLanguage();
  return <header className="account-topbar" data-page-header="">
    <div className="account-product-name">
      <AccountLink className="brand-link" aria-label="Helpra Design"><Brand compact /></AccountLink>
      <AccountMenu admin={admin} preferences />
    </div>
    {onSignOut && <Button variant="ghost" icon="logout" className="account-sign-out" disabled={busy} onClick={onSignOut}>{externalCopy[language].signOut}</Button>}
    {publicSandbox && window.parent === window && <small className="account-demo-note">
      {language === "ru" ? "Демо · Изменения сбрасываются при перезагрузке" : "Demo · Changes reset on reload"}
    </small>}
  </header>;
});

function AccountContent({ children }: { children: ReactNode }) {
  const [animate] = useState(() => !document.documentElement.hasAttribute("data-account-transition"));
  return <main className="account-content" data-enter={animate ? "" : undefined}>
    {children}
  </main>;
}

export function AccountShell({ admin, page, viewKey, busy, onSignOut, children }: {
  admin: boolean; page: string; viewKey: string; busy?: boolean; onSignOut?: () => void; children: ReactNode;
}) {
  const text = useAccountText();
  const main = useRef<HTMLDivElement>(null);
  const wide = useSyncExternalStore(subscribeWideSettingsLayout, () => matchMedia(wideSettingsLayout).matches);
  const notes = admin && (page === "people" || page === "projects") ? <AccountPermissionNotes people={page === "people"} /> : null;
  const positions = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const mobile = matchMedia(compactSettingsLayout);
    const scrollsDocument = () => !publicSandbox && mobile.matches;
    const previous = positions.current.get(viewKey) ?? 0;
    if (scrollsDocument()) window.scrollTo({ top: previous, behavior: "instant" });
    else if (main.current) main.current.scrollTop = previous;
    const remember = () => { if (scrollsDocument()) positions.current.set(viewKey, window.scrollY); };
    window.addEventListener("scroll", remember, { passive: true });
    return () => window.removeEventListener("scroll", remember);
  }, [viewKey]);
  useScrollFade(main);
  return <div className="account-shell" data-page={page} data-wide-layout={wide ? "" : undefined}>
    <AccountTopbar admin={admin} busy={busy} onSignOut={onSignOut} />
    <nav className="account-nav" aria-label={text("settings")}>
      <AccountLink className="account-home-link"><Icon name="arrowLeft" size={18} />{text("home")}</AccountLink>
      <SlidingRail className="account-nav-items">
        {[...personalLinks, ...(admin ? adminLinks : [])].map(([key, icon]) =>
          <AccountLink key={key} page={key} aria-current={page === key ? "page" : undefined}>{icon}{text(key)}</AccountLink>)}
      </SlidingRail>
    </nav>
    <div ref={main} className="account-main account-content-scroll" data-header-scroll="" onScroll={event => positions.current.set(viewKey, event.currentTarget.scrollTop)}>
      <AccountContent key={viewKey}>{children}{!wide && notes}</AccountContent>
    </div>
    {wide && notes}
  </div>;
}

export function AccountHeading({ title, action }: { title: string; action?: ReactNode }) {
  return <header className="account-heading"><h1>{title}</h1>{action}</header>;
}
