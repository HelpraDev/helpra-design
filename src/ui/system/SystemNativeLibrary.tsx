import { Button as UiButton } from "@helpra/ui/primitives";
import { localized } from "../localizedCopy.js";
import type { Component } from "../../contracts/system.js";
import { NATIVE_LIBRARY, isNativeComponent } from "../componentLibrary.js";
import { Badge, Icon } from "../primitives.js";

/** Native `@helpra/ui` definitions beside the preserved design-system mirror. */
export function SystemNativeLibrary({ components, query, onComponents }: {
  components: readonly Component[];
  query: string;
  onComponents?: (id: string) => void;
}) {
  const native = components.filter(
    (component) => isNativeComponent(component) && (!query || `${component.name} ${component.id} ${NATIVE_LIBRARY}`.toLowerCase().includes(query)),
  );
  if (!native.length) return null;
  return (
    <div className="system-component-group system-native-library" aria-label={localized("Библиотека %1", NATIVE_LIBRARY)}>
      <h3>{localized("Нативная библиотека") + " "}{NATIVE_LIBRARY}</h3>
      <p className="system-muted">{localized("React-компоненты проекта из каталога components/ с вариантами, примерами и использованиями.")}</p>
      <ul>
        {native.map((component) => (
          <li key={component.id}>
            <UiButton variant="ghost" size="sm" type="button" disabled={!onComponents} onClick={() => onComponents?.(component.id)}>
              <Icon name="component" />
              <span>
                <strong>{component.name}</strong>
                <small>
                  {Object.keys(component.variants).length} {localized("вариантов ·") + " "}{component.examples.length} {localized("примеров")}</small>
              </span>
              <Badge tone={component.mappingStatus === "verified" ? "success" : "neutral"}>{component.mappingStatus}</Badge>
            </UiButton>
          </li>
        ))}
      </ul>
    </div>
  );
}
