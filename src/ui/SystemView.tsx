import { localized } from "./localizedCopy.js";
import type { DesignClient } from "./api.js";
import type { DesignSystemCatalogItem } from "./models.js";
import { Button, Empty } from "./primitives.js";
import { useStandaloneSystemBrowser } from "./system/useSystemBrowser.js";
import { StandaloneSystemReader } from "./StandaloneSystemReader.js";

export function StandaloneSystemView({
  client,
  systemId,
  systems = [],
  onSelectSystem,
  onBack,
}: {
  client: DesignClient;
  systemId: string;
  systems?: DesignSystemCatalogItem[];
  onSelectSystem?: (system: DesignSystemCatalogItem) => void;
  onBack: () => void;
}) {
  const browser = useStandaloneSystemBrowser(client, systemId);
  if (browser.loading)
    return (
      <div className="system-loading">
        <p>{localized("Загружаем дизайн-систему…")}</p>
        <progress aria-label={localized("Загрузка дизайн-системы")} />
      </div>
    );
  if (!browser.source)
    return (
      <Empty
        icon="component"
        title={localized("Не удалось открыть дизайн-систему")}
        action={
          <div className="project-actions">
            <Button onClick={browser.retry}>{localized("Повторить")}</Button>
            <Button variant="ghost" onClick={onBack}>{localized("Назад")}</Button>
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
      source={browser.source}
      supplemental={browser.supplemental}
      onSelectSystem={onSelectSystem}
      onBack={onBack}
    />
  );
}
