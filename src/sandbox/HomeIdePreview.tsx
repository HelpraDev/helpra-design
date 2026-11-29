import { Icon } from "../ui/primitives.js";
import { usePopover } from "../ui/usePopover.js";
import { useWorkbenchLanguage } from "../ui/workbenchI18n.js";

export function HomeIdePreview() {
  const { language } = useWorkbenchLanguage();
  const menu = usePopover(false, { initiallyOpen: true });
  const title = language === "en" ? "Active IDE for this session" : "Активная IDE в этой сессии";

  return (
    <div className="ide-status-wrap">
      <button type="button" {...menu.trigger} className="ide-status-dot-btn detected" aria-label={title}>
        <span className="service-dot detected" aria-hidden="true" />
      </button>
      <div {...menu.panel} className="ide-picker-popover" role="group" aria-label={title}>
        <div className="ide-picker-title">{title}</div>
        <div className="ide-picker-option selected">
          <span className="ide-picker-option-copy">
            <strong>Orca</strong>
            <small>Helpra Works</small>
          </span>
          <Icon name="check" size={14} />
        </div>
      </div>
    </div>
  );
}
