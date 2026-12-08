import { Input } from "@helpra/ui/primitives";
import { localized } from "./localizedCopy.js";
import type { ChangeScope } from "../contracts/common.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { CustomSelect } from "./CustomSelect.js";
import { Icon } from "./primitives.js";

export function ScopeEditor({
  scope,
  onChange,
  artboardId,
}: {
  scope: ChangeScope;
  onChange: (scope: ChangeScope) => void;
  artboardId: string;
}) {
  return (
    <div className="scope-editor">
      <label>
        {localized("Область изменения")}<CustomSelect
          value={scope.kind}
          aria-label={localized("Область изменения")}
          className="compact"
          onChange={(kind) => {
            if (kind === "project") onChange({ kind });
            if (kind === "artboard") onChange({ kind, artboardId });
            if (kind === "component")
              onChange({ kind, componentId: scope.componentId ?? "" });
            if (kind === "variant")
              onChange({
                kind,
                componentId: scope.componentId ?? "",
                variant: scope.variant ?? "",
              });
            if (kind === "token")
              onChange({ kind, tokenPath: scope.tokenPath ?? "" });
          }}
          options={[
            { value: "component", label: localized("Общий компонент") },
            { value: "variant", label: localized("Вариант компонента") },
            { value: "token", label: localized("Токен системы") },
            { value: "artboard", label: localized("Макет") },
            { value: "project", label: localized("Весь проект") },
          ]}
        />
      </label>
      {(scope.kind === "component" || scope.kind === "variant") && (
        <label>
          {localized("ID компонента")}<Input containerClassName="design-inline-field"
            required
            value={scope.componentId ?? ""}
            onChange={(event) =>
              onChange({ ...scope, componentId: event.target.value })
            }
          />
        </label>
      )}
      {scope.kind === "variant" && (
        <label>
          {localized("Вариант")}<Input containerClassName="design-inline-field"
            required
            value={scope.variant ?? ""}
            onChange={(event) =>
              onChange({ ...scope, variant: event.target.value })
            }
          />
        </label>
      )}
      {scope.kind === "token" && (
        <label>
          {localized("Путь токена")}<Input containerClassName="design-inline-field"
            required
            value={scope.tokenPath ?? ""}
            onChange={(event) =>
              onChange({ ...scope, tokenPath: event.target.value })
            }
          />
        </label>
      )}
    </div>
  );
}
export function ScopeSummary({
  scope,
  artboardName,
}: {
  scope: ChangeScope;
  artboardName?: (id: string) => string | undefined;
}) {
  const { t } = useWorkbenchLanguage();
  return (
    <div className="scope-summary">
      <Icon name="component" />
      <span>
        {localized("Изменение:")}{" "}
        <strong>
          {scope.kind === "component"
            ? scope.componentId
            : scope.kind === "variant"
              ? `${scope.componentId} / ${scope.variant}`
              : scope.kind === "token"
                ? scope.tokenPath
                : scope.kind === "artboard"
                  ? (scope.artboardId && artboardName?.(scope.artboardId)) || t("unknownBoard")
                  : localized("Весь проект")}
        </strong>
      </span>
    </div>
  );
}
