import { useState } from "react";
import { AppShell } from "../AppShell";

export default function Example() {
  const [active, setActive] = useState("start");
  return (
    <AppShell data-component-variant="default" eyebrow="Проект" title={active === "start" ? "Обзор" : "Настройки"}
        activeItemId={active} profileName="Автор" profileCaption="Участник"
        navItems={[{ id: "start", label: "Обзор", icon: "home" }, { id: "settings", label: "Настройки", icon: "settings" }]}
        onNavItemSelect={setActive}>
        {active === "start" ? "Сводка проекта" : "Параметры проекта"}
      </AppShell>
  );
}
