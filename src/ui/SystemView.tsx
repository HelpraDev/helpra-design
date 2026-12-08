import { useEffect } from "react";
import type { TouchRecentInput } from "../contracts/recents.js";
import { localized, registerLocalizedCopy } from "./localizedCopy.js";
import { localizedCopySystem } from "./localizedCopySystem.js";
registerLocalizedCopy(localizedCopySystem);
import type { DesignClient } from "./api.js";
import type { SystemReaderBootstrap } from '../contracts/system-reader.js';
import type { DesignSystemCatalogItem } from "./models.js";
import { Button, Empty } from "./primitives.js";
import { useStandaloneSystemBrowser } from "./system/useSystemBrowser.js";
import { StandaloneSystemReader } from "./StandaloneSystemReader.js";
import { useCanvasSurface } from "./external/canvas-surface.js";
import { useStartupReady } from "./StartupSplash.js";
import { SystemRouteLoading } from "./SystemRouteLoading.js";

export function StandaloneSystemView({
  client,
  systemId,
  systems = [],
  allowGit = false,
  onRequestSystems,
  bootstrap,
  onSelectSystem,
  onBack,
  onVisit,
}: {
  client: DesignClient;
  systemId: string;
  systems?: DesignSystemCatalogItem[];
  allowGit?: boolean;
  onRequestSystems?: () => void;
  bootstrap?: SystemReaderBootstrap;
  onSelectSystem?: (system: DesignSystemCatalogItem) => void;
  onBack: () => void;
  onVisit: (input: TouchRecentInput) => void;
}) {
  const browser = useStandaloneSystemBrowser(client, systemId, bootstrap);
  const surface = useCanvasSurface();
  useStartupReady(!browser.loading && !browser.source);
  const ready = !browser.loading && Boolean(browser.source);
  useEffect(() => {
    if (ready && surface.visible) onVisit({ kind: "design_system", systemId });
  }, [onVisit, ready, surface.visible, systemId]);
  if (browser.loading) return <SystemRouteLoading onBack={onBack} />;
  if (!browser.source)
    return (
      <Empty
        icon="component"
        title={localized("Не удалось открыть дизайн-систему")}
        action={
          <div className="project-actions">
            <Button onClick={browser.retry}>{localized("Повторить")}</Button>
            <Button variant="ghost" onClick={onBack} data-editor-route-focus="">{localized("Назад")}</Button>
          </div>
        }
      >
        {browser.error}
      </Empty>
    );
  return (
    <StandaloneSystemReader
      key={systemId}
      client={client}
      systemId={systemId}
      systems={systems}
      allowGit={allowGit}
      onRequestSystems={onRequestSystems}
      source={browser.source}
      supplemental={browser.supplemental}
      documents={browser.documents}
      onRefreshReader={browser.retry}
      onSelectSystem={onSelectSystem}
      onBack={onBack}
    />
  );
}
