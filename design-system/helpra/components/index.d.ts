// @helpra/ui — public types (from packages/ui at dev@e91ca20e, tsc .d.ts). Documentation, not type-checked.
import type { ButtonHTMLAttributes, HTMLAttributes, InputHTMLAttributes, JSX, KeyboardEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode, Ref, RefObject, SelectHTMLAttributes, TableHTMLAttributes, TdHTMLAttributes, TextareaHTMLAttributes, ThHTMLAttributes } from "react";
import type { LucideIcon } from "lucide-react";

// ---- button.tsx
export type ButtonVariant = "primary" | "secondary" | "ghost" | "add";
export type ButtonSize = "sm" | "md";
export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
    readonly size?: ButtonSize;
    readonly variant?: ButtonVariant;
}
export declare function Button({ className, size, type, variant, ...props }: ButtonProps): JSX.Element;

// ---- badge.tsx
export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";
export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
    readonly children: ReactNode;
    readonly tone?: BadgeTone;
}
export declare function Badge({ children, className, tone, ...props }: BadgeProps): JSX.Element;

// ---- status-badge.tsx
export type StatusTone = Exclude<BadgeTone, "accent">;
export interface StatusBadgeProps extends Omit<BadgeProps, "tone"> {
    readonly tone?: StatusTone;
}
export declare function StatusBadge({ children, className, tone, ...props }: StatusBadgeProps): JSX.Element;

// ---- card.tsx
export type CardElement = "article" | "div" | "section";
export type CardPadding = "sm" | "md";
export interface CardProps extends HTMLAttributes<HTMLElement> {
    readonly as?: CardElement;
    readonly padding?: CardPadding;
}
export declare function Card({ as: Component, children, className, padding, ...props }: CardProps): JSX.Element;

// ---- input.tsx
export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
    readonly containerClassName?: string;
    readonly description?: ReactNode;
    readonly error?: ReactNode;
    readonly label?: ReactNode;
    /** Keep the error line's height while there is no error, so an error never moves the form. */
    readonly reserveMessage?: boolean;
    /** Passed to the input itself, for example to focus it when a submit is refused. */
    readonly ref?: Ref<HTMLInputElement>;
}
export declare function Input({ "aria-describedby": ariaDescribedBy, "aria-invalid": ariaInvalid, className, containerClassName, description, error, id, label, reserveMessage, ...props }: InputProps): JSX.Element;

// ---- select.tsx
export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
    readonly containerClassName?: string;
    readonly description?: ReactNode;
    readonly error?: ReactNode;
    readonly label?: ReactNode;
    /** Keep the error line's height while there is no error, so an error never moves the form. */
    readonly reserveMessage?: boolean;
    /** Passed to the select itself, for example to focus it when a submit is refused. */
    readonly ref?: Ref<HTMLSelectElement>;
}
export declare function Select({ "aria-describedby": ariaDescribedBy, "aria-invalid": ariaInvalid, children, className, containerClassName, description, error, id, label, reserveMessage, ...props }: SelectProps): JSX.Element;

// ---- textarea.tsx
export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
    readonly containerClassName?: string;
    readonly description?: ReactNode;
    readonly error?: ReactNode;
    readonly label?: ReactNode;
    /** Keep the error line's height while there is no error, so an error never moves the form. */
    readonly reserveMessage?: boolean;
    /** Passed to the textarea itself, for example to focus it when a submit is refused. */
    readonly ref?: Ref<HTMLTextAreaElement>;
}
/** A multi-line `Input`: same label, description and error wiring. */
export declare function Textarea({ "aria-describedby": ariaDescribedBy, "aria-invalid": ariaInvalid, className, containerClassName, description, error, id, label, reserveMessage, ...props }: TextareaProps): JSX.Element;

// ---- tabs.tsx
export interface TabItem {
    readonly disabled?: boolean;
    readonly id: string;
    readonly label: ReactNode;
    readonly panel: ReactNode;
}
export interface TabsProps {
    readonly activeTabId?: string;
    readonly className?: string;
    readonly defaultActiveTabId?: string;
    readonly items: readonly TabItem[];
    readonly label: string;
    readonly onTabChange?: (tabId: string) => void;
}
export declare function Tabs({ activeTabId, className, defaultActiveTabId, items, label, onTabChange }: TabsProps): JSX.Element | null;

// ---- table.tsx
export type TableCellAlign = "left" | "center" | "right";
export type TableResponsiveMode = "scroll" | "stack";
export interface TableProps extends TableHTMLAttributes<HTMLTableElement> {
    readonly caption?: ReactNode;
    readonly dense?: boolean;
    readonly responsive?: TableResponsiveMode;
    readonly wrapperClassName?: string;
}
export interface TableHeadProps extends ThHTMLAttributes<HTMLTableCellElement> {
    readonly textAlign?: TableCellAlign;
}
export interface TableCellProps extends TdHTMLAttributes<HTMLTableCellElement> {
    readonly mobileLabel?: string;
    readonly textAlign?: TableCellAlign;
}
export declare function Table({ caption, children, className, dense, responsive, wrapperClassName, ...props }: TableProps): JSX.Element;
export declare function TableHeader({ children, className, ...props }: HTMLAttributes<HTMLTableSectionElement>): JSX.Element;
export declare function TableBody({ children, className, ...props }: HTMLAttributes<HTMLTableSectionElement>): JSX.Element;
export declare function TableRow({ children, className, ...props }: HTMLAttributes<HTMLTableRowElement>): JSX.Element;
export declare function TableHead({ children, className, textAlign, ...props }: TableHeadProps): JSX.Element;
export declare function TableCell({ children, className, mobileLabel, textAlign, ...props }: TableCellProps): JSX.Element;

// ---- metric-grid.tsx
export interface MetricItem {
    readonly label: string;
    readonly value: string;
    readonly detail: string;
}
export interface MetricGridProps {
    readonly title: string;
    readonly description: string;
    readonly metrics: readonly MetricItem[];
    readonly aside?: ReactNode;
}
export declare function MetricGrid({ title, description, metrics, aside }: MetricGridProps): JSX.Element;

// ---- state.tsx
export type AppStateKind = "loading" | "empty" | "error" | "forbidden";
export type AppStateVariant = "screen" | "panel" | "list" | "form";
export type AppStateHeadingLevel = 2 | 3 | 4;
export interface AppStateProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
    readonly action?: ReactNode;
    readonly description?: ReactNode;
    readonly headingLevel?: AppStateHeadingLevel;
    readonly icon?: ReactNode;
    readonly kind: AppStateKind;
    readonly title?: ReactNode;
    readonly variant?: AppStateVariant;
}
export type LoadingStateProps = Omit<AppStateProps, "kind">;
export type EmptyStateProps = Omit<AppStateProps, "kind">;
export type ErrorStateProps = Omit<AppStateProps, "kind">;
export type ForbiddenStateProps = Omit<AppStateProps, "kind">;
/**
 * Lets every error state offer «Сообщить о проблеме». The app that can send
 * problem reports provides the opener; elsewhere error states stay as they are.
 */
export declare function ProblemReportActionProvider({ children, onReport }: {
    readonly children: ReactNode;
    readonly onReport: (() => void) | null;
}): JSX.Element;
export declare function AppState({ "aria-label": ariaLabel, "aria-busy": ariaBusy, "aria-labelledby": ariaLabelledBy, "aria-live": ariaLive, action, className, description, headingLevel, icon, kind, role, title, variant, ...props }: AppStateProps): JSX.Element;
export declare function LoadingState(props: LoadingStateProps): JSX.Element;
export declare function EmptyState(props: EmptyStateProps): JSX.Element;
export declare function ErrorState(props: ErrorStateProps): JSX.Element;
export declare function ForbiddenState(props: ForbiddenStateProps): JSX.Element;

// ---- modal.tsx
export interface ModalProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
    readonly children: ReactNode;
    readonly closeLabel?: string;
    readonly description?: ReactNode;
    readonly dismissible?: boolean;
    readonly footer?: ReactNode;
    readonly heading: ReactNode;
    readonly onClose: () => void;
    readonly open: boolean;
}
export declare function Modal({ children, className, closeLabel, description, dismissible, footer, heading, onClose, open, ...props }: ModalProps): JSX.Element | null;

// ---- profile-avatar.tsx
export type ProfileAvatarSize = "sm" | "md";
export interface ProfileAvatarProps {
    readonly accessibleLabel?: string | undefined;
    readonly className?: string | undefined;
    readonly label: string;
    readonly size?: ProfileAvatarSize | undefined;
    readonly title?: string | undefined;
}
export declare function ProfileAvatar({ accessibleLabel, className, label, size, title }: ProfileAvatarProps): JSX.Element;

// ---- logo.tsx
export interface HelpraLogoProps {
    readonly compact?: boolean;
}
export interface HelpraLogoMarkProps {
    readonly className?: string;
}
export declare function HelpraLogo({ compact }: HelpraLogoProps): JSX.Element;
export declare function HelpraLogoMark({ className }: HelpraLogoMarkProps): JSX.Element;

// ---- shell-navigation.tsx
export type ShellNavIcon = "account" | "agent" | "analytics" | "billing" | "chats" | "dashboard" | "history" | "home" | "inbox" | "integrations" | "knowledge" | "launch" | "messages" | "organization" | "security" | "settings" | "team" | "tickets";
export interface ShellNavItem {
    readonly id: string;
    readonly label: string;
    readonly icon: ShellNavIcon;
    readonly badge?: string;
    /** Something new waits in the section: one small dot, no number. */
    readonly mark?: "unread";
}
export interface ShellNavSection {
    readonly label: string;
    readonly items: readonly ShellNavItem[];
}
export type ShellNavigationSource = {
    readonly navItems: readonly ShellNavItem[];
    readonly navSections?: never;
} | {
    readonly navItems?: never;
    readonly navSections: readonly ShellNavSection[];
};
export interface RenderedShellNavSection {
    readonly label?: string;
    readonly items: readonly ShellNavItem[];
}
interface ShellNavControlProps {
    readonly activeItemId: string;
    readonly item: ShellNavItem;
    readonly onSelect: (itemId: string) => void;
    readonly contextActions?: readonly HelpraContextMenuAction[] | undefined;
}
export declare function shellNavigationSections(source: ShellNavigationSource): readonly RenderedShellNavSection[];
export declare function ShellNavControl({ activeItemId, contextActions, item, onSelect }: ShellNavControlProps): JSX.Element;
export declare function ShellNavIconGraphic({ icon, size, strokeWidth }: {
    readonly icon: ShellNavIcon;
    readonly size?: number | undefined;
    readonly strokeWidth?: number | undefined;
}): JSX.Element;
export {};

// ---- panel-resizer.tsx
export declare const panelResizeTrackSize = 1;
export interface PanelResizeHandleProps {
    readonly className?: string | undefined;
    readonly disabled?: boolean | undefined;
    readonly isResizing?: boolean | undefined;
    readonly label: string;
    readonly max: number;
    readonly min: number;
    readonly orientation: PanelResizeOrientation;
    readonly resizeProps: HTMLAttributes<HTMLDivElement>;
    readonly value: number;
}
export declare function PanelResizeHandle({ className, disabled, isResizing, label, max, min, orientation, resizeProps, value }: PanelResizeHandleProps): JSX.Element;

// ---- shell-resizer.tsx
export type PanelResizeOrientation = "horizontal" | "vertical";
export type PanelResizeGrowthDirection = -1 | 1;
export interface PanelResizerOptions {
    readonly containerRef: RefObject<HTMLElement | null>;
    readonly defaultSize: number;
    readonly fallbackMaxSize: number;
    readonly growthDirection?: PanelResizeGrowthDirection;
    readonly maxSizeForContainer: (containerSize: number) => number;
    readonly minSize: number;
    readonly onResizeEnd?: ((size: number) => void) | undefined;
    readonly orientation: PanelResizeOrientation;
    readonly step?: number;
}
export interface HorizontalResizerOptions extends Omit<PanelResizerOptions, "growthDirection" | "orientation"> {
    readonly moveRightDelta?: PanelResizeGrowthDirection;
}
export declare function usePanelResizer({ containerRef, defaultSize, fallbackMaxSize, growthDirection, maxSizeForContainer, minSize, onResizeEnd, orientation, step }: PanelResizerOptions): {
    containerSize: number;
    isResizing: boolean;
    maxSize: number;
    minSize: number;
    separatorProps: {
        onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
        onLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) => void;
        onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void;
        onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
        onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
        onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
    };
    size: number;
};
export declare function useHorizontalResizer({ moveRightDelta, ...options }: HorizontalResizerOptions): {
    containerWidth: number;
    containerSize: number;
    isResizing: boolean;
    maxSize: number;
    minSize: number;
    separatorProps: {
        onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
        onLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) => void;
        onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void;
        onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
        onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
        onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
    };
    size: number;
};
export declare function useShellSidebarResize(options: HorizontalResizerOptions): {
    containerWidth: number;
    containerSize: number;
    isResizing: boolean;
    maxSize: number;
    minSize: number;
    separatorProps: {
        onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
        onLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) => void;
        onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void;
        onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
        onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
        onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
    };
    size: number;
};

// ---- helpra-workspace-nav.tsx
export type HelpraWorkspaceNavId = "home" | "inbox" | "tickets" | "chats" | "knowledge";
export type HelpraWorkspaceNavBadgeMap = Partial<Record<HelpraWorkspaceNavId, string | null | undefined>>;
declare const helpraWorkspaceNavBaseItems: readonly [{
    readonly id: "home";
    readonly label: "Главная";
    readonly icon: "home";
}, {
    readonly id: "inbox";
    readonly label: "Обращения";
    readonly icon: "inbox";
}, {
    readonly id: "tickets";
    readonly label: "Заметки";
    readonly icon: "tickets";
}, {
    readonly id: "chats";
    readonly label: "Чаты";
    readonly icon: "chats";
}, {
    readonly id: "knowledge";
    readonly label: "База знаний";
    readonly icon: "knowledge";
}];
export type HelpraWorkspaceNavItem = (typeof helpraWorkspaceNavBaseItems)[number] & {
    readonly badge?: string;
};
export declare function helpraWorkspaceNavItems(badges?: HelpraWorkspaceNavBadgeMap): readonly HelpraWorkspaceNavItem[];
export declare function isHelpraWorkspaceNavId(itemId: string): itemId is HelpraWorkspaceNavId;
export {};

// ---- app-shell.tsx
interface AppShellBaseProps {
    readonly activeItemId: string;
    readonly eyebrow: string;
    readonly title: string;
    /**
     * Copper icon before the window title. By default the icon of the active navigation item;
     * a nav icon key or a node replaces it, false hides it.
     */
    readonly titleIcon?: ShellNavIcon | ReactNode | false | undefined;
    readonly subtitle?: string | null | undefined;
    readonly profileName: string;
    readonly profileCaption: string;
    readonly profileAvatarLabel?: string | undefined;
    readonly profileActions?: ReactNode | undefined;
    readonly navigationLabel?: string | undefined;
    /**
     * Narrow screens show the navigation as an icon rail by default. "drawer" puts a
     * menu bar on top and opens the labelled navigation in a drawer, as grouped
     * navigation always does.
     */
    readonly mobileNavigation?: "rail" | "drawer" | undefined;
    /** Controls next to the menu button of the narrow-screen drawer bar, such as notifications. */
    readonly mobileBarActions?: ReactNode | undefined;
    readonly onThemeToggle?: (() => void) | undefined;
    readonly onNavItemSelect: (itemId: string) => void;
    /** Actions a right click over empty space offers for the whole app, such as settings. */
    readonly pageContextActions?: (() => readonly HelpraContextMenuAction[]) | undefined;
    readonly sidebarBackAction?: SidebarBackAction | undefined;
    readonly sidebarBrand?: ReactNode | undefined;
    readonly sidebarCollapsible?: boolean | undefined;
    readonly sidebarContent?: ReactNode | undefined;
    readonly showStageTopbar?: boolean | undefined;
    readonly actionsOnlyTitle?: string | undefined;
    readonly actionsOnlyHeading?: ReactNode | undefined;
    readonly stageTopbarVariant?: "default" | "actions-only" | undefined;
    readonly stageVariant?: "default" | "immersive" | undefined;
    readonly themeToggleLabel?: string | undefined;
    readonly topbarActions?: ReactNode | undefined;
    readonly children: ReactNode;
}
interface SidebarBackAction {
    /** Changes to a new positive number with each request to focus «Назад»; absent or 0 asks for nothing. */
    readonly focusRequestKey?: number | undefined;
    readonly label: string;
    readonly onSelect: () => void;
}
export type AppShellProps = AppShellBaseProps & ShellNavigationSource;
export declare function AppShell(props: AppShellProps): JSX.Element;

// ---- context-menu.tsx
export interface HelpraContextMenuAction {
    readonly disabledReason?: string | null | undefined;
    readonly icon?: LucideIcon | undefined;
    readonly id: string;
    readonly label: string;
    readonly run: () => void;
    readonly shortcut?: string | undefined;
    readonly group?: string | undefined;
}
export interface HelpraContextMenuRequest {
    readonly actions: readonly HelpraContextMenuAction[];
    readonly kind?: string | undefined;
    readonly title?: string | undefined;
    readonly privateTitle?: boolean | undefined;
}
export type HelpraContextMenuOpenEvent = MouseEvent | ReactKeyboardEvent<Element> | ReactMouseEvent<Element>;
type OpenMenu = (event: HelpraContextMenuOpenEvent, request: HelpraContextMenuRequest) => void;
export declare function useHelpraContextMenu(): OpenMenu;
export interface HelpraContextMenuProviderProps {
    readonly children: ReactNode;
    readonly pageActions?: (() => readonly HelpraContextMenuAction[]) | undefined;
}
export declare function HelpraContextMenuProvider({ children, pageActions }: HelpraContextMenuProviderProps): JSX.Element;
export declare function copyText(text: string): Promise<void>;
export {};

// ---- tooltips.tsx
export declare function installHelpraTooltips(ownerDocument?: Document): () => void;

// ---- field-validation.tsx
export declare function installHelpraFieldValidation(ownerDocument?: Document): () => void;

// ---- form-feedback.tsx
/**
 * When a form may say that a required field is empty (docs/ui-style.md, «Подсказки и ошибки в формах»): only once the
 * person has left the field or tried to submit, never while the form is fresh. Value checks (a format, a length) keep
 * their own timing; this is only for "nothing is filled in yet".
 */
export interface FormFeedback {
    /** Whether a submit was attempted since the form opened. */
    readonly attempted: boolean;
    /** Call when a submit is attempted, also one that is refused because something is missing. */
    readonly attempt: () => void;
    /** Call when the field loses focus. */
    readonly leave: (name: string) => void;
    /** Whether the form may show this field's "empty" message: the field was left, or a submit was attempted. */
    readonly shows: (name: string) => boolean;
}
/**
 * The state starts over whenever `resetKey` changes (another record, a form opened again), so a new form never
 * inherits what was touched in the previous one.
 */
export declare function useFormFeedback(resetKey: unknown): FormFeedback;
/**
 * After a refused submit, moves the focus to the first field that needs fixing. `fields` lists the controls in screen
 * order with whether each one failed its check; returns whether a field took the focus.
 */
export declare function focusFirstInvalid(fields: readonly (readonly [HTMLElement | null, boolean])[]): boolean;
/** A value counts as filled in only with some text that is not a space. */
export declare function hasMeaningfulText(value: string): boolean;

// ---- theme-toggle-button.tsx
/**
 * The copper sun-and-moon button that switches between light and dark. It sits
 * in the sidebar profile row by default; a screen without a sidebar, such as a
 * sign-in form, passes its own class to place it.
 */
export declare function ThemeToggleButton({ className, label, onToggle }: {
    readonly className?: string | undefined;
    readonly label: string;
    readonly onToggle: () => void;
}): JSX.Element;
/** The label names the theme the button turns on, as the cabinet's toggles do. */
export declare function themeToggleLabelFor(theme: "dark" | "light"): string;

// ---- date-time-pickers.tsx
export declare function installHelpraDateTimePickers(ownerDocument?: Document): () => void;

// ---- Additional components
/** Маскот Helpra: терракотовая бабочка. Аватар «Чата Helpra», «Helpra готовит ответ», загрузка. В виджете клиента не используется: там логотип клиента. */
export declare function HelpraMascot(props: {
    readonly size?: number;
    /** Мягкие взмахи крыльями: Helpra думает или пишет. */
    readonly flap?: boolean;
    /** Частые взмахи и моргание: экран загружается. */
    readonly loading?: boolean;
    /** Без подписи знак декоративный (aria-hidden). */
    readonly label?: string;
    readonly className?: string;
}): JSX.Element;
/** Маскот в круглой подложке — аватар закреплённого «Чата Helpra». */
export declare function HelpraMascotAvatar(props: {
    readonly size?: number;
    readonly flap?: boolean;
    readonly loading?: boolean;
    readonly label?: string;
    readonly className?: string;
}): JSX.Element;
/** Поле ввода сообщения: без рамки, скругление 22, растёт вверх до 8 строк (compact и узкий экран — до 6), Enter отправляет, Shift+Enter — новая строка. */
export declare function Composer(props: {
    readonly value?: string;
    readonly defaultValue?: string;
    readonly onChange?: (value: string) => void;
    readonly onSend?: (value: string) => void;
    readonly placeholder?: string;
    readonly label?: string;
    readonly sendLabel?: string;
    readonly disabled?: boolean;
    /** Виджет и узкие колонки: до 6 строк. */
    readonly compact?: boolean;
    /** Кнопки слева от «Отправить»: вложение, голос. */
    readonly tools?: ReactNode;
    readonly className?: string;
}): JSX.Element;
/** Плашка скелетона. Форма и радиус повторяют будущий контент: text (строка 10px), title (14px), block (12), card (18), circle. */
export declare function Skeleton(props: {
    readonly variant?: "text" | "title" | "block" | "card" | "circle";
    readonly width?: number | string;
    readonly height?: number | string;
    readonly style?: import("react").CSSProperties;
    readonly className?: string;
}): JSX.Element;
/** Группа плашек одного экрана: role="status", aria-busy и скрытая подпись «Загрузка». */
export declare function SkeletonGroup(props: {
    readonly label?: string;
    readonly gap?: number;
    readonly children?: ReactNode;
    readonly className?: string;
}): JSX.Element;
/** Окно раздела справа от левой панели: заливка window, скругление 24 со стороны панели, шапка 61px с заголовком и инструментами. */
export declare function Window(props: {
    readonly title: ReactNode;
    readonly icon?: ReactNode;
    readonly tools?: ReactNode;
    /** Окно без левой панели: скругление со всех сторон. */
    readonly detached?: boolean;
    readonly children?: ReactNode;
    readonly className?: string;
}): JSX.Element;
/** Строка-карточка настроек и списков: card-bg, скругление 12, высота от 60, между строками 8. */
export declare function RowCard(props: {
    readonly title: ReactNode;
    readonly description?: ReactNode;
    readonly leading?: ReactNode;
    readonly trailing?: ReactNode;
    readonly current?: boolean;
    readonly onClick?: () => void;
    readonly as?: keyof JSX.IntrinsicElements;
    readonly className?: string;
}): JSX.Element;
/** Столбик строк-карточек с зазором 8. */
export declare function RowList(props: {
    readonly role?: string;
    readonly children?: ReactNode;
    readonly className?: string;
}): JSX.Element;
/** Индикатор шагов пошагового окна: «Шаг N из M» и полоски прогресса; пройденные медь 45%, текущая медь и длиннее. Ставится над заголовком Modal. */
export declare function StepIndicator(props: {
    /** Текущий шаг, с 1. */
    readonly current: number;
    /** Всего шагов, 2–5. */
    readonly total: number;
    /** Подпись вместо «Шаг N из M»; false прячет подпись визуально (остаётся для скринридера). */
    readonly label?: string | false;
    readonly className?: string;
}): JSX.Element;
/** Значок Enter (⏎) внутри главной кнопки шага: Enter нажимает её. */
export declare function EnterHint(props: {
    readonly className?: string;
}): JSX.Element;
