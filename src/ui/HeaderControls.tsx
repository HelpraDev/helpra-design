import { LanguageDropdown } from "./LanguageDropdown.js";
import { ButtonLink } from "./ButtonLink.js";
import { Button, Icon } from "./primitives.js";
import { helpraDesignRepository } from "./publicSandbox.js";
import { setUiTheme, useUiTheme } from "./uiTheme.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function HeaderGitHubLink({ iconOnly = false, label = "GitHub", primary = false }: {
  iconOnly?: boolean; label?: string; primary?: boolean;
}) {
  const { t } = useWorkbenchLanguage();
  const link = { href: helpraDesignRepository, target: "_blank", rel: "noopener noreferrer", "aria-label": label };
  if (iconOnly) return <ButtonLink {...link} iconOnly className="header-icon-btn" data-tooltip={t("starOnGitHub")}>
    <Icon name="github" size={16} />
  </ButtonLink>;
  return <ButtonLink {...link} className="header-github-link" variant={primary ? "primary" : "secondary"}>
    <Icon name="github" size={15} />
    <span>{label}</span>
  </ButtonLink>;
}

export function HeaderThemeButton() {
  const { t } = useWorkbenchLanguage();
  const theme = useUiTheme();
  const label = theme === "dark" ? t("switchToLight") : t("switchToDark");
  return (
    <Button className="header-icon-btn" variant="ghost" icon={theme === "dark" ? "sun" : "moon"}
      aria-label={label} data-tooltip={label} onClick={() => setUiTheme(theme === "dark" ? "light" : "dark")} />
  );
}

export function HeaderPreferences() {
  return (
    <div className="header-preferences">
      <LanguageDropdown />
      <HeaderThemeButton />
    </div>
  );
}
