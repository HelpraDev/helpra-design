import { Button as UiButton, FloatingPill } from "@helpra/ui/primitives";
import { localized } from "../localizedCopy.js";
import { IconButton, Icon } from "../primitives.js";
import type { TransitionHistoryEntry } from "./transitionUtils.js";
import "./transitions.css";

export function TransitionBackPill({
  history,
  onBack,
  onDismiss,
}: {
  history: readonly TransitionHistoryEntry[];
  onBack: () => void;
  onDismiss: () => void;
}) {
  const previous = history.at(-1);
  if (!previous) return null;

  return (
    <FloatingPill
      surface="float"
      elevation="lift"
      className="transition-back-pill"
      role="region"
      aria-label={localized("Навигация по переходам")}
      data-canvas-overlay
      data-testid="transition-back-pill"
    >
      <UiButton variant="ghost" size="sm"
        type="button"
        className="transition-back-btn"
        aria-label={localized("Назад: %1", previous.artboardName)}
        data-tooltip={localized("Вернуться к «%1» (Alt+←)", previous.artboardName)}
        onClick={onBack}
      >
        <span className="transition-back-icon" aria-hidden="true">
          <Icon name="arrowLeft" size={14} />
        </span>
        <span className="truncate">{previous.artboardName}</span>
        {history.length > 1 && (
          <span className="transition-back-depth" aria-label={localized("Шагов в истории: %1", history.length)}>
            {history.length}
          </span>
        )}
      </UiButton>
      <IconButton size="sm"
        type="button"
        className="transition-back-dismiss"
        aria-label={localized("Скрыть кнопку возврата")}
        data-tooltip={localized("Скрыть")}
        onClick={onDismiss} icon={<Icon name="close" size={12} />} />
    </FloatingPill>
  );
}
