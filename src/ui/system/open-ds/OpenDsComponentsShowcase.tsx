import { Badge, Button, Card, Input } from "@helpra/ui/primitives";
import { useState } from "react";
import { CustomSelect } from "../../CustomSelect.js";
import { Icon } from "../../icons.js";
import { useWorkbenchLanguage, type Language } from "../../workbenchI18n.js";
import { ASSET_GROUPS, type OpenDsTheme } from "./openDsCatalogData.js";
import { OpenDsIcon } from "./OpenDsIcons.js";
import { CopyTokenButton } from "./OpenDsTokenEditors.js";

const pick = (lang: Language, ru: string, en: string): string => (lang === "en" ? en : ru);

export function OpenDsComponentsAndAssets({
  themes,
  onCopy,
}: {
  themes: readonly OpenDsTheme[];
  onCopy: (value: string) => void;
}) {
  const { language: lang, t } = useWorkbenchLanguage();
  const [roleValue, setRoleValue] = useState("operator");
  const copyPrefix = t("dsCopyTokenPrefix");

  const componentRows = [
    {
      name: "Button",
      content: (
        <div className="ds-preview-flex">
          <Button size="sm" variant="primary">{pick(lang, "Сохранить", "Save")}</Button>
          <Button size="sm" variant="secondary">{pick(lang, "Отмена", "Cancel")}</Button>
          <Button size="sm" variant="ghost">{pick(lang, "Без фона", "Ghost")}</Button>
          <Button size="sm" variant="danger">{pick(lang, "Удалить", "Delete")}</Button>
          <Button size="sm" variant="secondary" disabled>{pick(lang, "Недоступно", "Disabled")}</Button>
          <Button size="sm" variant="secondary">{pick(lang, "Повторить", "Retry")}</Button>
        </div>
      ),
    },
    {
      name: "Badge",
      content: (
        <div className="ds-preview-flex">
          {([
            ["neutral", "Нейтральный", "Neutral"],
            ["accent", "Акцент", "Accent"],
            ["info", "Инфо", "Info"],
            ["success", "Готово", "Done"],
            ["warning", "Проверка", "Review"],
            ["danger", "Ошибка", "Error"],
          ] as const).map(([tone, ru, en]) => (
            <Badge key={tone} tone={tone}>{pick(lang, ru, en)}</Badge>
          ))}
        </div>
      ),
    },
    {
      name: "StatusBadge",
      content: (
        <div className="ds-preview-flex">
          {([
            ["success", "Активен", "Active"],
            ["warning", "Приглашён", "Invited"],
            ["danger", "Отключён", "Disabled"],
            ["neutral", "Черновик", "Draft"],
          ] as const).map(([tone, ru, en]) => (
            <Badge key={tone} tone={tone} dot>{pick(lang, ru, en)}</Badge>
          ))}
        </div>
      ),
    },
    {
      name: "Card",
      content: (
        <div className="ds-preview-grid-2">
          <Card as="div" padding="md">
            <div className="ds-preview-card-head">
              <p className="ds-preview-card-title">{pick(lang, "Тариф «Команда»", "Team plan")}</p>
              <Badge size="sm" tone="success">{pick(lang, "Оплачен", "Paid")}</Badge>
            </div>
            <p className="ds-preview-card-desc">
              {pick(lang, "До 5 сотрудников и 3 каналов поддержки.", "Up to 5 team members and 3 support channels.")}
            </p>
          </Card>
          <Card as="div" padding="sm">
            <div className="ds-preview-card-head">
              <p className="ds-preview-card-title">{pick(lang, "Компактная карточка", "Compact card")}</p>
            </div>
            <p className="ds-preview-card-desc">
              {pick(lang, 'padding="sm" — для списков и превью.', 'padding="sm" — for compact lists and previews.')}
            </p>
          </Card>
        </div>
      ),
    },
    {
      name: "Input",
      content: (
        <div className="ds-preview-grid-2">
          <div className="helpra-field">
            <span className="helpra-field__label">{pick(lang, "Название пространства", "Workspace name")}</span>
            <Input containerClassName="design-inline-field" type="text" className="helpra-input" readOnly value={pick(lang, "Основное пространство поддержки", "Primary support workspace")} aria-label={pick(lang, "Название пространства", "Workspace name")} />
            <span className="helpra-field__description">{pick(lang, "Название видно сотрудникам рабочего пространства.", "Visible to all members of this workspace.")}</span>
          </div>
          <div className="helpra-field">
            <span className="helpra-field__label">{pick(lang, "Email ответственного", "Owner email")}</span>
            <Input containerClassName="design-inline-field" type="email" className="helpra-input is-invalid" readOnly value="wrong-address" aria-invalid="true" aria-label={pick(lang, "Email ответственного", "Owner email")} />
            <span className="helpra-field__error">{pick(lang, "Введите корректный email.", "Enter a valid email address.")}</span>
          </div>
          <div className="helpra-field">
            <span className="helpra-field__label">{pick(lang, "Поиск", "Search")}</span>
            <div className="helpra-search-field">
              <Icon name="search" size={14} className="ds-icon helpra-search-field__icon" />
              <Input containerClassName="design-inline-field" type="search" className="helpra-input helpra-search-field__input" readOnly placeholder={pick(lang, "Найти обращение", "Find a conversation")} aria-label={pick(lang, "Поиск", "Search")} />
            </div>
          </div>
          <div className="helpra-field">
            <span className="helpra-field__label">{pick(lang, "Системное значение", "System value")}</span>
            <Input containerClassName="design-inline-field" type="text" className="helpra-input" disabled value={pick(lang, "Синхронизировано сервером", "Synchronized by server")} aria-label={pick(lang, "Системное значение", "System value")} />
          </div>
        </div>
      ),
    },
    {
      name: "Select",
      content: (
        <div className="ds-preview-grid-2">
          <div className="helpra-field">
            <span className="helpra-field__label">{pick(lang, "Роль", "Role")}</span>
            <CustomSelect
              aria-label={pick(lang, "Роль сотрудника", "Member role")}
              value={roleValue}
              onChange={setRoleValue}
              options={[
                { value: "operator", label: pick(lang, "Оператор", "Operator") },
                { value: "admin", label: pick(lang, "Администратор", "Administrator") },
                { value: "viewer", label: pick(lang, "Наблюдатель", "Viewer") },
              ]}
            />
            <span className="helpra-field__description">{pick(lang, "Роль действует только в текущем пространстве.", "Role applies only to the current workspace.")}</span>
          </div>
          <div className="helpra-field">
            <span className="helpra-field__label">{pick(lang, "Язык интерфейса", "Interface language")}</span>
            <CustomSelect
              disabled
              aria-label={pick(lang, "Язык интерфейса", "Interface language")}
              value="ru"
              onChange={() => undefined}
              options={[{ value: "ru", label: pick(lang, "Русский", "Russian") }]}
            />
          </div>
        </div>
      ),
    },
  ];

  return (
    <>
      <section id="sec-components" className="ds-section-card">
        <h2 className="ds-section-title">{t("dsTopicComponents")}</h2>
        <div className="ds-groups-stack">
          <div className="ds-col-head ds-grid-components">
            <span>{t("dsColName")}</span>
            <span>{t("dsColPreview")}</span>
            <span />
          </div>
          {componentRows.map((comp) => (
            <div key={comp.name} className="ds-row ds-grid-components ds-comp-row">
              <span className="ds-comp-name">{comp.name}</span>
              <div className="ds-preview-stack">
                {themes.map(({ id }) => (
                  <div key={id} className="ds-preview-stage" data-theme={id} data-preview-theme={id !== "light" && id !== "dark" ? "" : undefined}>
                    {comp.content}
                  </div>
                ))}
              </div>
              <CopyTokenButton copyValue={`<${comp.name} />`} ariaLabel={`${copyPrefix} ${comp.name}`} onCopy={onCopy} />
            </div>
          ))}
        </div>
      </section>

      <section id="sec-assets" className="ds-section-card">
        <h2 className="ds-section-title">{t("dsTopicAssets")}</h2>
        <div className="ds-groups-stack">
          {ASSET_GROUPS.map((group) => (
            <div key={group.folder} className="ds-subgroup">
              <h3 className="ds-subgroup__title">{pick(lang, group.ru, group.en)}</h3>
              <div className="ds-col-head ds-grid-assets">
                <span>{t("dsColName")}</span>
                <span>{t("dsColPreview")}</span>
                <span>{t("dsColType")}</span>
                <span />
              </div>
              {group.items.map((asset) => (
                <div key={asset.name} className="ds-row ds-grid-assets">
                  <span className="ds-token-name">{asset.name}</span>
                  <div
                    className={group.kind === "logo" ? "ds-asset-tile ds-asset-tile--logo" : "ds-asset-tile"}
                    data-theme={group.kind === "logo" ? "dark" : "light"}
                  >
                    <OpenDsIcon
                      symbol={asset.symbol}
                      size={group.kind === "logo" ? 26 : 20}
                      className={group.kind === "logo" ? "ds-asset-logo-svg" : "ds-asset-icon-svg"}
                    />
                  </div>
                  <span className="ds-asset-type">{asset.type}</span>
                  <CopyTokenButton
                    copyValue={`assets/${group.folder}/${asset.name}`}
                    ariaLabel={`${t("dsCopyPathPrefix")} ${asset.name}`}
                    onCopy={onCopy}
                  />
                </div>
              ))}
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
