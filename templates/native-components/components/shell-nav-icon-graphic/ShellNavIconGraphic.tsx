import "../styles.css";
import {
  BarChart3,
  BookOpen,
  Bot,
  Building2,
  Cable,
  History,
  Home,
  Inbox,
  LayoutDashboard,
  MessageSquare,
  MessagesSquare,
  Rocket,
  ReceiptText,
  ShieldCheck,
  Ticket,
  UserRound,
  UsersRound
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cx } from "../class-names";

export type ShellNavIcon =
  | "account"
  | "agent"
  | "analytics"
  | "billing"
  | "chats"
  | "dashboard"
  | "history"
  | "home"
  | "inbox"
  | "integrations"
  | "knowledge"
  | "launch"
  | "messages"
  | "organization"
  | "security"
  | "settings"
  | "team"
  | "tickets";

export interface ShellNavItem {
  readonly id: string;
  readonly label: string;
  readonly icon: ShellNavIcon;
  readonly badge?: string;
}

export interface ShellNavSection {
  readonly label: string;
  readonly items: readonly ShellNavItem[];
}

export type ShellNavigationSource =
  | {
      readonly navItems: readonly ShellNavItem[];
      readonly navSections?: never;
    }
  | {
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
}

const shellIcons = {
  account: UserRound,
  agent: Bot,
  analytics: BarChart3,
  billing: ReceiptText,
  chats: MessagesSquare,
  dashboard: LayoutDashboard,
  history: History,
  home: Home,
  inbox: Inbox,
  integrations: Cable,
  knowledge: BookOpen,
  launch: Rocket,
  messages: MessageSquare,
  organization: Building2,
  security: ShieldCheck,
  settings: ShieldCheck,
  team: UsersRound,
  tickets: Ticket
} as const satisfies Record<ShellNavIcon, LucideIcon>;

export function shellNavigationSections(source: ShellNavigationSource): readonly RenderedShellNavSection[] {
  if (source.navSections) {
    return source.navSections;
  }

  return [{ items: source.navItems }];
}

export function ShellNavControl({ activeItemId, item, onSelect }: ShellNavControlProps) {
  const isActive = item.id === activeItemId;
  const content = (
    <>
      <i aria-hidden="true" className="helpra-nav__icon" data-nav-icon={item.icon}>
        <ShellNavIconGraphic icon={item.icon} />
      </i>
      <span>{item.label}</span>
      {item.badge ? <span className="helpra-nav__badge">{item.badge}</span> : null}
    </>
  );

  return (
    <button
      aria-current={isActive ? "page" : undefined}
      aria-label={item.badge ? `${item.label}: ${item.badge}` : item.label}
      className={navItemClassName(isActive)}
      onClick={() => onSelect(item.id)}
      title={item.label}
      type="button"
    >
      {content}
    </button>
  );
}

export function ShellNavIconGraphic({
  icon,
  size = 18,
  strokeWidth = 1.9
}: {
  readonly icon: ShellNavIcon;
  readonly size?: number | undefined;
  readonly strokeWidth?: number | undefined;
}) {
  if (!Object.hasOwn(shellIcons, icon)) return null;
  const Icon = shellIcons[icon];
  return <Icon aria-hidden="true" size={size} strokeWidth={strokeWidth} />;
}

function navItemClassName(isActive: boolean): string {
  return cx("helpra-nav__item", isActive && "is-active");
}
