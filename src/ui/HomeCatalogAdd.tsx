import { ActionMenu, type ActionMenuItem } from "@helpra/ui/primitives";
import type { DesignClient } from "./api.js";
import type { DesignSystemDialogRequest } from "./DesignSystemsCatalog.js";
import type { ProjectAction } from "./entry.types.js";
import { LazyProjectDialog } from "./lazyViews.js";
import type { WorkingCopy } from "./models.js";
import { Button, Icon } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function HomeCatalogAdd({ client, tab, copies, onProjectAction, onSystemAction }: {
  client: DesignClient;
  tab: "projects" | "systems";
  copies: WorkingCopy[];
  onProjectAction: (action: ProjectAction) => void;
  onSystemAction?: ((request: DesignSystemDialogRequest) => void) | undefined;
}) {
  const { t } = useWorkbenchLanguage();
  const external = client.identity?.mode === "external";
  const items: ActionMenuItem[] = [];

  if (tab === "systems" && onSystemAction) {
    if (client.can("design_create_design_system")) {
      items.push({ id: "create", label: t("createSystem"), icon: <Icon name="plus" />, onSelect: () => onSystemAction({ mode: "create" }) });
    }
    if (client.can("design_register_design_system")) {
      items.push({ id: "register", label: t("addSystem"), icon: <Icon name="folder" />, onSelect: () => onSystemAction({ mode: "register" }) });
    }
    if (client.can("design_clone_design_system")) {
      items.push({ id: "clone", label: t("clone"), icon: <Icon name="copy" />, onSelect: () => onSystemAction({ mode: "clone" }) });
    }
  } else if (tab === "projects") {
    if (client.can(external ? "design_create_project" : "design_open_project")) {
      items.push({ id: "create", label: t("newProject"), icon: <Icon name="plus" />, onSelect: () => onProjectAction("create") });
    }
    if (client.identity?.mode === "local" && client.can("design_open_project")) {
      items.push({ id: "open", label: t("registerExistingProject"), icon: <Icon name="folder" />, onSelect: () => onProjectAction("open") });
    }
    if (client.can("design_clone_project") &&
      (!external || copies.some(copy => copy.capabilities?.operations.includes("design_clone_project")))) {
      items.push({ id: "clone", label: t("clone"), icon: <Icon name="copy" />, onSelect: () => onProjectAction("clone") });
    }
  }

  const onlyAction = items.length === 1 ? items[0] : undefined;
  if (tab === "systems" && onlyAction) {
    return <Button className="home-catalog-add" icon="plus" variant="primary" onClick={onlyAction.onSelect}>{t("add")}</Button>;
  }
  if (!items.length) return null;
  const preload = tab === "projects" ? LazyProjectDialog.preload : undefined;

  return <ActionMenu
    key={tab}
    triggerAppearance="plain"
    triggerLabel={t("add")}
    triggerTitle=""
    triggerProps={{ onFocus: preload, onPointerEnter: preload, onClick: preload }}
    menuLabel={t(tab === "projects" ? "projectAddActions" : "systemAddActions")}
    renderTrigger={({ title: _title, style: _style, ...props }) => (
      <Button {...props} className="home-catalog-add" icon="plus" variant="primary">{t("add")}</Button>
    )}
    items={items}
  />;
}
