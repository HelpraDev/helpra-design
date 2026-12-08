import { helpraFocus } from "../../../contracts/helpra-focus.js";
import type { Message } from "../../workbenchI18n.js";
import type { IconName } from "../../icons.js";

export interface OpenDsTopicDef {
  id: string;
  icon: IconName;
  labelKey: Message;
}

export const OPEN_DS_TOPICS: readonly OpenDsTopicDef[] = [
  { id: "sec-overview", icon: "book", labelKey: "dsTopicOverview" },
  { id: "sec-colors", icon: "palette", labelKey: "dsTopicColors" },
  { id: "sec-typography", icon: "text", labelKey: "dsTopicTypography" },
  { id: "sec-spacing", icon: "spacing", labelKey: "dsTopicSpacing" },
  { id: "sec-radii", icon: "radius", labelKey: "dsTopicRadii" },
  { id: "sec-shadows", icon: "copy", labelKey: "dsTopicShadows" },
  { id: "sec-font-size", icon: "fontSize", labelKey: "dsTopicFontSize" },
  { id: "sec-font-weight", icon: "fontWeight", labelKey: "dsTopicFontWeight" },
  { id: "sec-line-height", icon: "lineHeight", labelKey: "dsTopicLineHeight" },
  { id: "sec-transitions", icon: "motion", labelKey: "dsTopicTransitions" },
  { id: "sec-components", icon: "box", labelKey: "dsTopicComponents" },
  { id: "sec-assets", icon: "image", labelKey: "dsTopicAssets" },
  { id: "sec-skill", icon: "bookOpen", labelKey: "dsTopicSkill" },
];

export const COLOR_GROUPS = [
  {
    ru: "Палитра",
    en: "Palette",
    tokens: [
      { name: "bg", light: "#E8E3DA", dark: "#1D1D1D" },
      { name: "panel", light: "#EDEAE5", dark: "#2A2A2A" },
      { name: "window", light: "#EDEAE5", dark: "#2A2A2A" },
      { name: "card-bg", light: "#F7F5F1", dark: "#3A3A3A" },
      { name: "card-in", light: "#FFFFFF", dark: "#454545" },
      { name: "panel-strong", light: "#FCFBF9", dark: "#363636" },
      { name: "line", light: "#B0ABA4", dark: "#434343" },
      { name: "ink", light: "#3B3937", dark: "#E7E4DE" },
      { name: "text-muted", light: "#434341", dark: "#B9B5B1" },
      { name: "accent", light: "#C97454", dark: "#D36D57" },
      { name: "logo-copper", light: "#D37451", dark: "#D37451" },
      { name: "green", light: "#5A9A64", dark: "#79BD85" },
      { name: "amber", light: "#9F651D", dark: "#E0A23A" },
      { name: "red", light: "#B14639", dark: "#EE735F" },
    ],
  },
  {
    ru: "Выделение и акценты",
    en: "Selection & accents",
    tokens: [
      { name: "selectable-selected-bg", light: "#F2DFD3", dark: "#48372F" },
      { name: "selectable-hover-bg", light: "#F4ECE5", dark: "#413C39" },
      { name: "works-primary-bg", light: "#BF7958", dark: "#D374516B" },
      { name: "focus-ring", light: helpraFocus.light.control, dark: helpraFocus.dark.control },
      { name: "field-focus-ring", light: helpraFocus.light.field, dark: helpraFocus.dark.field },
      { name: "bubble-out-bg", light: "#ECD5C7", dark: "#5A4035" },
    ],
  },
  {
    ru: "Статусные маркеры",
    en: "Status badges",
    tokens: [
      { name: "badge-neutral-bg", light: "#37322C14", dark: "#E7E4DE1F" },
      { name: "badge-accent-bg", light: "#D3745133", dark: "#D3745138" },
      { name: "badge-info-bg", light: "#78A0D238", dark: "#78A0D23D" },
      { name: "badge-success-bg", light: "#53915733", dark: "#5391574D" },
      { name: "badge-warning-bg", light: "#CC902638", dark: "#CC902647" },
      { name: "badge-danger-bg", light: "#BC3D2F29", dark: "#BC3D2F38" },
    ],
  },
] as const;

export const TYPOGRAPHY_SPECS = [
  {
    name: "font-ui" as const,
    sampleClass: "ds-type-sample--ui",
    sampleRu: "Аа Бб Вв — Спокойный интерфейс поддержки 0123456789",
    sampleEn: "Aa Bb Cc — Calm support interface 0123456789",
    stack: 'Inter, "Inter Cyrillic", ui-sans-serif, system-ui, sans-serif',
  },
  {
    name: "font-display" as const,
    sampleClass: "ds-type-sample--display",
    sampleRu: "Helpra Design — Типографика и воздух",
    sampleEn: "Helpra Design — Typography and calm rhythm",
    stack: 'Georgia, "Times New Roman", serif',
  },
  {
    name: "font-mono" as const,
    sampleClass: "ds-type-sample--mono",
    sampleRu: "--radius-card: 13px; box-shadow: var(--shadow-lift);",
    sampleEn: "--radius-card: 13px; box-shadow: var(--shadow-lift);",
    stack: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  },
] as const;

export const SPACING_SPECS = [
  { name: "space-0", defaultPx: 0 },
  { name: "space-1", defaultPx: 4 },
  { name: "space-2", defaultPx: 8 },
  { name: "space-3", defaultPx: 12 },
  { name: "space-4", defaultPx: 16 },
  { name: "space-5", defaultPx: 24 },
  { name: "space-6", defaultPx: 32 },
  { name: "gap-row", defaultPx: 8 },
  { name: "gap-card", defaultPx: 12 },
  { name: "gap-section", defaultPx: 32 },
  { name: "window-pad-x", defaultPx: 40 },
  { name: "works-window-header-height", defaultPx: 49 },
] as const;

export const RADIUS_SPECS = [
  { name: "radius-window", defaultPx: 17, demo: "window" },
  { name: "radius-composer", defaultPx: 15, demo: "composer" },
  { name: "radius-card", defaultPx: 13, demo: "card" },
  { name: "radius-control", defaultPx: 8, demo: "control" },
  { name: "radius-tab", defaultPx: 7, demo: "tab" },
  { name: "radius-detail", defaultPx: 6, demo: "detail" },
  { name: "radius-tail", defaultPx: 4, demo: "tail" },
  { name: "radius-pill", defaultPx: 999, demo: "pill" },
] as const;

export const SHADOW_SPECS = [
  { name: "shadow-lift", demo: "lift", ru: "Кнопки с заливкой, карточки, композер, выбранная строка", en: "Filled buttons, cards, composer, selected row" },
  { name: "shadow-panel-edge", demo: "panel-edge", ru: "Кромка окна раздела поверх левой панели", en: "Stage window edge over the left rail" },
  { name: "shadow-overlay", demo: "overlay", ru: "Контекстные меню, поповеры, тосты", en: "Context menus, popovers, toasts" },
  { name: "shadow-modal", demo: "modal", ru: "Модальные окна", en: "Modal dialogs" },
  { name: "shadow-tight", demo: "tight", ru: "Компактные всплывающие блоки и подсказки", en: "Compact floating blocks and tooltips" },
  { name: "shadow-fab", demo: "fab", ru: "Плавающие кнопки и панели инструментов", en: "Floating action buttons and toolbars" },
] as const;

export const FONT_SIZE_SPECS = [
  { name: "font-size-caption", defaultPx: 11, cls: "caption", ru: "Служебная подпись и счётчик", en: "Caption and counter metadata" },
  { name: "font-size-label", defaultPx: 12, cls: "label", ru: "Подпись поля и колонки", en: "Field and column label" },
  { name: "font-size-body", defaultPx: 13, cls: "body", ru: "Основной текст рабочих списков", en: "Primary workspace list text" },
  { name: "font-size-body-large", defaultPx: 15, cls: "body-large", ru: "Заголовок карточки и лид", en: "Card title and lead copy" },
  { name: "font-size-title", defaultPx: 18, cls: "title", ru: "Заголовок окна и модального диалога", en: "Window and dialog heading" },
] as const;

export const FONT_WEIGHT_SPECS = [
  { name: "font-weight-body", defaultWeight: 650, cls: "body", ru: "Строка списка и активная подпись", en: "List row and active label" },
  { name: "font-weight-label", defaultWeight: 700, cls: "label", ru: "Подпись поля и заголовок группы", en: "Field label and group heading" },
  { name: "font-weight-action", defaultWeight: 750, cls: "action", ru: "Кнопка действия и важный акцент", en: "Action button and key emphasis" },
  { name: "font-weight-strong", defaultWeight: 850, cls: "strong", ru: "Ключевая метрика и цифра", en: "Primary metric and KPI figure" },
] as const;

export const LINE_HEIGHT_SPECS = [
  { name: "line-height-tight", defaultValue: 1.05 },
  { name: "line-height-compact", defaultValue: 1.2 },
  { name: "line-height-body", defaultValue: 1.45 },
  { name: "line-height-relaxed", defaultValue: 1.5 },
] as const;

export const TRANSITION_SPECS = [
  { name: "motion-fast", durationMs: 120, suffix: " cubic-bezier(0.2, 0, 0, 1)" },
  { name: "motion-base", durationMs: 200, suffix: " cubic-bezier(0.2, 0, 0, 1)" },
  { name: "motion-slow", durationMs: 300, suffix: " cubic-bezier(0.2, 0, 0, 1)" },
  { name: "motion-shimmer", durationMs: 1800, suffix: " linear infinite" },
  { name: "motion-skeleton-delay", durationMs: 300, suffix: "" },
  { name: "motion-skeleton-hold", durationMs: 400, suffix: "" },
] as const;

export const ASSET_GROUPS = [
  {
    ru: "Логотипы",
    en: "Logos",
    folder: "Logos",
    kind: "logo" as const,
    items: [
      { name: "helpra-mark.svg", symbol: "asset-helpra-mark", type: "SVG · 3.5 KB" },
      { name: "app-favicon.svg", symbol: "asset-app-favicon", type: "SVG · 203 B" },
    ],
  },
  {
    ru: "Иконки",
    en: "Icons",
    folder: "Icons",
    kind: "icon" as const,
    items: [
      { name: "home.svg", symbol: "asset-home", type: "SVG · 400 B" },
      { name: "inbox.svg", symbol: "asset-inbox", type: "SVG · 410 B" },
      { name: "messages-square.svg", symbol: "asset-messages-square", type: "SVG · 485 B" },
      { name: "message-square.svg", symbol: "asset-message-square", type: "SVG · 361 B" },
      { name: "centered-ticket.svg", symbol: "asset-centered-ticket", type: "SVG · 434 B" },
      { name: "book-open.svg", symbol: "asset-book-open", type: "SVG · 400 B" },
      { name: "bot.svg", symbol: "asset-bot", type: "SVG · 416 B" },
      { name: "bar-chart-3.svg", symbol: "asset-bar-chart-3", type: "SVG · 354 B" },
      { name: "shield-check.svg", symbol: "asset-shield-check", type: "SVG · 440 B" },
      { name: "rocket.svg", symbol: "asset-rocket", type: "SVG · 562 B" },
      { name: "cable.svg", symbol: "asset-cable", type: "SVG · 575 B" },
      { name: "sun-moon.svg", symbol: "asset-sun-moon", type: "SVG · 488 B" },
    ],
  },
] as const;

export type FontFamilyTokenName = "font-ui" | "font-display" | "font-mono";
