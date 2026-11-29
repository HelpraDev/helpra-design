import { useState } from "react";
import type { DesignClient } from "./api.js";
import { AgentTargetChoices } from "./AgentDeliveryControl.js";
import { useAgentTargets } from "./agentDelivery.js";
import { Notice } from "./primitives.js";
import { usePopover } from "./usePopover.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function IdeStatusControl({ client }: { client: DesignClient }) {
  const { language } = useWorkbenchLanguage();
  const { targets, select, selecting } = useAgentTargets(client);
  const menu = usePopover(false);
  const [error, setError] = useState(false);
  const detected = targets.status === "detected";
  const label = detected
    ? language === "en" ? "IDEs detected" : "Обнаружены IDE"
    : language === "en" ? "No IDEs detected" : "IDE не обнаружены";

  return (
    <div className="ide-status-wrap">
      <button
        type="button"
        {...menu.trigger}
        className={`ide-status-dot-btn ${detected ? "detected" : "none"}`}
        data-testid="ide-status-indicator"
        data-ide-status={detected ? "detected" : "none"}
        data-tooltip={label}
        aria-label={label}
        aria-expanded={detected ? menu.trigger["aria-expanded"] : undefined}
        onClick={detected ? menu.trigger.onClick : undefined}
      >
        <span className={`service-dot ${detected ? "detected" : "offline"}`} aria-hidden="true" />
      </button>
      {detected && (
        <div {...menu.panel} className="ide-picker-popover" role="dialog" aria-label={label} data-testid="ide-picker-popover">
          <div className="ide-picker-title">
            {language === "en" ? "Active IDE for this session" : "IDE для этой сессии"}
          </div>
          <AgentTargetChoices items={targets.activeIdeTargets} selected={targets.selectedIdeId} disabled={selecting}
            onChoose={id => {
              setError(false);
              void select(id).then(menu.close, () => setError(true));
            }} />
          {error && <Notice error>{language === "en" ? "IDE is unavailable." : "IDE недоступна."}</Notice>}
        </div>
      )}
    </div>
  );
}
