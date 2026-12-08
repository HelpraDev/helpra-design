import { Button as UiButton } from "@helpra/ui/primitives";
import { localized } from "../localizedCopy.js";
import { Icon } from "../primitives.js";
import { record } from "./systemTokens.js";

export function SystemValue({
  value,
  label,
  onCopy,
}: {
  value: unknown;
  label: string;
  onCopy: (value: string) => void;
}) {
  if (value === null || value === undefined)
    return <span className="system-muted">{localized("Не задано")}</span>;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    const scalar = String(value);
    return (
      <UiButton variant="ghost" size="sm"
        type="button"
        className="system-copy-value"
        aria-label={localized("Скопировать %1: %2", label, scalar)}
        onClick={() => onCopy(scalar)}
      >
        <code>{scalar}</code>
        <Icon name="copy" size={13} />
      </UiButton>
    );
  }
  return (
    <dl className="system-compound-value">
      {Object.entries(Array.isArray(value) ? value : record(value)).map(
        ([key, child]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>
              <SystemValue
                value={child}
                label={`${label}.${key}`}
                onCopy={onCopy}
              />
            </dd>
          </div>
        ),
      )}
    </dl>
  );
}
