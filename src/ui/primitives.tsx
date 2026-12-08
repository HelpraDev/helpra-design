import { AppState, Badge as UiBadge, Button as UiButton, Modal, Notice as UiNotice, type AppStateVariant, type ButtonProps, type IconButtonProps } from "@helpra/ui/primitives";
import { createContext, useContext, type ReactNode, type RefAttributes } from "react";
import { useCanvasSurface } from "./external/canvas-surface.js";
import { Icon, type IconName } from "./icons.js";
import { localized } from "./localizedCopy.js";

export { Icon, type IconName } from "./icons.js";

type DesignButtonProps = Omit<ButtonProps, "title" | "variant"> & RefAttributes<HTMLButtonElement> & {
  icon?: IconName;
  variant?: "default" | "primary" | "ghost" | "danger";
};

export function Button({ icon, children, variant = "default", className, ...props }: DesignButtonProps) {
  return <UiButton {...props} size={props.size ?? "sm"} variant={variant === "default" ? "secondary" : variant}
    className={["button", variant, className].filter(Boolean).join(" ")}>
    {icon && <Icon name={icon} />}
    {children}
  </UiButton>;
}

// The package's IconButton turns its accessible name into a browser tooltip.
export function IconButton({
  icon, variant = "ghost", size = "md", className, pressed, ...props
}: Omit<IconButtonProps, "title"> & RefAttributes<HTMLButtonElement>) {
  const selected = pressed ?? props["aria-pressed"];
  return <UiButton {...props} size={size} variant={variant} aria-pressed={selected}
    className={["helpra-icon-button", `helpra-icon-button--${variant}`, `helpra-icon-button--${size}`,
      (selected === true || selected === "true") && "is-pressed", className].filter(Boolean).join(" ")}>
    <span aria-hidden="true" className="helpra-icon-button__icon">{icon}</span>
  </UiButton>;
}

export function Badge({ children, tone = "neutral", tooltip }: {
  children: ReactNode;
  tone?: "neutral" | "success" | "warning" | "accent";
  tooltip?: string;
}) {
  return <UiBadge className={`badge ${tone}`} size="sm" tone={tone} data-tooltip={tooltip}>{children}</UiBadge>;
}

export function Empty({ icon = "layers", title, children, action, variant }: {
  icon?: IconName;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  variant?: AppStateVariant;
}) {
  return <AppState kind="empty" className="empty-state" title={title} description={children} variant={variant}
    icon={<Icon name={icon} size={26} />} action={action} />;
}

const DialogDismissContext = createContext<() => void>(() => {});

export function DialogDismissButton(props: Omit<DesignButtonProps, "onClick">) {
  const dismiss = useContext(DialogDismissContext);
  return <Button {...props} onClick={dismiss} />;
}

function makeHeadingFocusable(element: HTMLSpanElement | null) {
  const heading = element?.closest("h2");
  if (heading) heading.tabIndex = -1;
}

export function Dialog({ title, children, onClose, wide = false, className = "", closeDisabled = false, focusHeading = false }: {
  title: ReactNode;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  className?: string;
  closeDisabled?: boolean;
  focusHeading?: boolean;
}) {
  const { visible } = useCanvasSurface();
  const dismiss = () => { if (!closeDisabled) onClose(); };
  return <DialogDismissContext value={dismiss}>
    <Modal open={visible} heading={focusHeading ? <span ref={makeHeadingFocusable}>{title}</span> : title} onClose={dismiss} dismissible={!closeDisabled}
      closeLabel={localized("Закрыть окно")} initialFocus={focusHeading ? ".helpra-modal__titles > h2" : "[data-dialog-autofocus]"}
      className={`dialog ${wide ? "wide" : ""} ${className}`}>
      {children}
    </Modal>
  </DialogDismissContext>;
}

export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <UiNotice className={error ? "notice error" : "notice"} tone={error ? "danger" : "warning"}
    icon={<Icon name="info" />}>{children}</UiNotice>;
}
