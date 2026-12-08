import { Modal } from "@helpra/ui/primitives";
import { useRef, useState } from "react";
import { HeaderGitHubLink } from "../ui/HeaderControls.js";
import { Badge, Button } from "../ui/primitives.js";
import { useWorkbenchLanguage } from "../ui/workbenchI18n.js";
import { SetupCommand } from "./SetupCommand.js";
import "./demo-notice.css";

const dismissalKey = "helpra_design_demo_notice_dismissed";
const messages = {
  en: {
    label: "Interactive Landing",
    title: "This is an interactive demo, not the full app",
    description: "Explore the live canvas or open Settings from your Home profile to try the demo admin. Changes aren't saved to a server and MCP agents aren't connected here. To work on your own projects, run Helpra Design locally:",
    explore: "Explore demo",
    close: "Close",
  },
  ru: {
    label: "Интерактивный лендинг",
    title: "Это интерактивный лендинг, а не само приложение",
    description: "Исследуйте живой холст или откройте демо-админку из меню профиля на Главной. Изменения не сохраняются на сервер, а MCP-агенты здесь не подключены. Для работы со своими проектами запустите Helpra Design локально:",
    explore: "Перейти к демо",
    close: "Закрыть",
  },
} as const;

function readDismissal(): boolean {
  try {
    return sessionStorage.getItem(dismissalKey) === "1";
  } catch {
    return false;
  }
}

export function DemoNotice() {
  const { language } = useWorkbenchLanguage();
  const copy = messages[language];
  const [dismissed, setDismissed] = useState(readDismissal);
  const heading = useRef<HTMLHeadingElement>(null);

  function dismiss() {
    try {
      sessionStorage.setItem(dismissalKey, "1");
    } catch {
      // The dialog still dismisses when storage is restricted.
    }
    setDismissed(true);
  }

  if (dismissed) return null;
  return (
    <Modal open heading={copy.title} onClose={dismiss} className="dialog demo-notice" closeLabel={copy.close} description={copy.description} initialFocus={heading}>
      <div className="demo-notice-content">
        <div className="demo-notice-top">
          <Badge tone="accent">{copy.label}</Badge>
          <Button icon="close" variant="ghost" aria-label={copy.close} onClick={dismiss} />
        </div>
        <h2 ref={heading} tabIndex={-1}>{copy.title}</h2>
        <p aria-hidden="true">{copy.description}</p>
        <SetupCommand />
        <div className="demo-notice-actions">
          <HeaderGitHubLink />
          <Button variant="primary" onClick={dismiss}>{copy.explore}</Button>
        </div>
      </div>
    </Modal>
  );
}
