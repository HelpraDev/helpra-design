import { Github } from "lucide-react";
import { LanguageDropdown } from "./LanguageDropdown.js";
import { Icon } from "./primitives.js";
import { helpraDesignRepository } from "./publicSandbox.js";
import { setUiTheme, useUiTheme } from "./uiTheme.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function SandboxGitHub() {
  return (
    <a className="button primary sandbox-github" href={helpraDesignRepository} target="_blank" rel="noopener noreferrer">
      <Github size={15} aria-hidden="true" />
      GitHub
    </a>
  );
}

export function SandboxPreferences() {
  const { t } = useWorkbenchLanguage();
  const theme = useUiTheme();
  const label = theme === "dark" ? t("switchToLight") : t("switchToDark");
  return (
    <div className="sandbox-preferences">
      <LanguageDropdown />
      <button className="home-icon-btn" type="button" aria-label={label} data-tooltip={label}
        onClick={() => setUiTheme(theme === "dark" ? "light" : "dark")}>
        <Icon name={theme === "dark" ? "sun" : "moon"} size={16} />
      </button>
    </div>
  );
}
