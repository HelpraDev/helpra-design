import "../styles.css";
import { AlertTriangle, Inbox, LoaderCircle, LockKeyhole } from "lucide-react";
import { useId } from "react";
import type { AriaRole, HTMLAttributes, ReactNode } from "react";
import { cx } from "../class-names";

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

interface StateCopy {
  readonly title: string;
  readonly description: string;
}

const defaultStateCopy = {
  loading: {
    title: "Загружаем данные",
    description: "Проверяем состояние и готовим рабочую область."
  },
  empty: {
    title: "Пока нет данных",
    description: "Когда появятся записи, они будут показаны здесь."
  },
  error: {
    title: "Не удалось загрузить данные",
    description: "Повторите попытку или откройте журнал проверки."
  },
  forbidden: {
    title: "Нет доступа",
    description: "Для просмотра или изменения этого раздела нужны дополнительные права."
  }
} as const satisfies Record<AppStateKind, StateCopy>;

const headingTagByLevel = {
  2: "h2",
  3: "h3",
  4: "h4"
} as const satisfies Record<AppStateHeadingLevel, "h2" | "h3" | "h4">;

export function AppState({
  "aria-label": ariaLabel,
  "aria-busy": ariaBusy,
  "aria-labelledby": ariaLabelledBy,
  "aria-live": ariaLive,
  action,
  className,
  description,
  headingLevel = 3,
  icon,
  kind,
  role,
  title,
  variant = "panel",
  ...props
}: AppStateProps) {
  const headingId = useId();
  const stateCopy = defaultStateCopy[kind];
  const stateTitle = title ?? stateCopy.title;
  const stateDescription = description ?? stateCopy.description;
  const HeadingTag = headingTagByLevel[headingLevel];
  const hasAction = Boolean(action);
  const shouldAnnounceLoading = kind === "loading" && !hasAction;
  const autoLabelledBy = ariaLabel || ariaLabelledBy ? ariaLabelledBy : headingId;

  return (
    <section
      aria-busy={ariaBusy ?? (kind === "loading" ? true : undefined)}
      aria-label={ariaLabel}
      aria-labelledby={autoLabelledBy}
      aria-live={ariaLive ?? (shouldAnnounceLoading ? "polite" : undefined)}
      className={cx("helpra-state", `helpra-state--${kind}`, `helpra-state--${variant}`, className)}
      role={role ?? roleForState(kind, hasAction)}
      {...props}
    >
      <span className="helpra-state__icon">{icon ?? iconForState(kind)}</span>
      <div className="helpra-state__body">
        <HeadingTag className="helpra-state__title" id={headingId}>
          {stateTitle}
        </HeadingTag>
        {stateDescription ? <p className="helpra-state__description">{stateDescription}</p> : null}
      </div>
      {action ? <div className="helpra-state__action">{action}</div> : null}
    </section>
  );
}

export function LoadingState(props: LoadingStateProps) {
  return <AppState kind="loading" {...props} />;
}

export function EmptyState(props: EmptyStateProps) {
  return <AppState kind="empty" {...props} />;
}

export function ErrorState(props: ErrorStateProps) {
  return <AppState kind="error" {...props} />;
}

export function ForbiddenState(props: ForbiddenStateProps) {
  return <AppState kind="forbidden" {...props} />;
}

function iconForState(kind: AppStateKind): ReactNode {
  const iconProps = { "aria-hidden": true, size: 20, strokeWidth: 1.9 } as const;

  if (kind === "loading") {
    return <LoaderCircle {...iconProps} className="helpra-state__spinner" />;
  }

  if (kind === "error") {
    return <AlertTriangle {...iconProps} />;
  }

  if (kind === "forbidden") {
    return <LockKeyhole {...iconProps} />;
  }

  return <Inbox {...iconProps} />;
}

function roleForState(kind: AppStateKind, hasAction: boolean): AriaRole {
  if (hasAction && (kind === "error" || kind === "loading")) {
    return "region";
  }

  if (kind === "loading") {
    return "status";
  }

  if (kind === "error") {
    return "alert";
  }

  return "region";
}
