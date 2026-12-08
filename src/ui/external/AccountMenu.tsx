import { Button, Icon } from "../primitives.js";
import { usePopover } from "../usePopover.js";
import { setLanguage, useWorkbenchLanguage } from "../workbenchI18n.js";
import { setUiTheme, useUiTheme } from "../uiTheme.js";
import { AccountLink } from "./AccountLink.js";
import { useAccountText } from "./account-copy.js";

export function AccountMenu({ label, admin, compact, preferences }: {
  label?: string; admin?: boolean; compact?: boolean; preferences?: boolean;
}) {
  const { language, t } = useWorkbenchLanguage();
  const text = useAccountText();
  const theme = useUiTheme();
  const menu = usePopover(false);
  const display = label ?? "Helpra Design";
  return <div className="external-account-menu">
    <Button {...menu.trigger} variant="ghost" icon={compact ? "settings" : undefined} aria-label={label ? undefined : text("settings")} data-private={label ? "" : undefined}
      data-tooltip={compact ? text("settings") : undefined} className="external-account-trigger">
      {!compact && <>{display}<span className="account-menu-chevron"><Icon name="arrow" size={10} /></span></>}
    </Button>
    <div {...menu.panel} role="group" className="external-account-popover" aria-label={text("settings")}>
      <AccountLink onClick={menu.close}>{text("home")}</AccountLink>
      <AccountLink page="profile" onClick={menu.close}>{text("profile")}</AccountLink>
      <AccountLink page="tokens" onClick={menu.close}>{text("tokens")}</AccountLink>
      {admin && <AccountLink page="people" onClick={menu.close}>{text("people")}</AccountLink>}
      {preferences && <>
        <Button variant="ghost" onClick={() => { setLanguage(language === "ru" ? "en" : "ru"); menu.close(); }}>
          {language === "ru" ? "English" : "Русский"}
        </Button>
        <Button variant="ghost" onClick={() => { setUiTheme(theme === "dark" ? "light" : "dark"); menu.close(); }}>
          {theme === "dark" ? t("switchToLight") : t("switchToDark")}
        </Button>
      </>}
    </div>
  </div>;
}
