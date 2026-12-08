import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ContextMenuProvider } from "../ui/ContextMenu.js";
import { Session } from "../ui/Session.js";
import { useStartupDataDeadline, useStartupOpening } from "../ui/StartupSplash.js";
import { AccountFeedback } from "../ui/external/AccountFeedback.js";
import { CanvasSurfaceContext } from "../ui/external/canvas-surface.js";
import { useEditorRoute } from "../ui/external/navigation.js";
import { ResourceCacheContext, SessionResources } from "../ui/external/resource-cache.js";
import { DemoNotice } from "./DemoNotice.js";
import type { SandboxClient } from "./SandboxClient.js";
import { SandboxAdmin } from "./admin/SandboxAdmin.js";
import { SandboxSettings } from "./admin/SandboxSettings.js";
import { adminScreen } from "./admin/screens.js";

const noSignOut = () => undefined;

function SandboxEditor({ client }: { client: SandboxClient }) {
  const route = useEditorRoute();
  const starting = useStartupOpening();
  useStartupDataDeadline(Boolean(starting));
  const [admin] = useState(() => new SandboxAdmin());
  const [resources] = useState(() => new SessionResources());
  useEffect(() => () => resources.clear(), [resources]);
  const account = useSyncExternalStore(admin.subscribe, admin.getHome);
  const screen = adminScreen(route.searchParams.get("settings"));
  const settings = screen === "login" ? undefined : screen;
  const visible = !settings;
  const surface = useMemo(() => ({ visible, portal: null }), [visible]);
  const systemId = route.searchParams.get("systemId");
  const target = settings || route.searchParams.get("view") === "home" ? "home" : systemId ? "system:" + systemId : "canvas";
  const copies = useMemo(() => [{ ...client.copy, memberCount: account.memberCount }], [client, target, account.memberCount]);
  return <ResourceCacheContext value={resources}>
    <div hidden={!visible}>
      <CanvasSurfaceContext value={surface}>
        <Session key={target} client={client} copies={copies} onSignOut={noSignOut} sandboxView="editor"
          routeQuery={settings ? "?view=home" : route.search}
          externalHome={{ name: account.name, email: account.email, admin: true, busy: false }} />
      </CanvasSurfaceContext>
    </div>
    {settings ? <AccountFeedback><SandboxSettings client={client} admin={admin} page={settings} query={route.search} /></AccountFeedback> : !starting && <DemoNotice />}
  </ResourceCacheContext>;
}

export function SandboxApp({ client, view }: { client: SandboxClient; view: "home" | "system" | "editor" }) {
  return <ContextMenuProvider>
    {view === "editor" ? <SandboxEditor client={client} /> :
      <Session client={client} copies={[client.copy]} onSignOut={noSignOut} sandboxView={view} />}
  </ContextMenuProvider>;
}
