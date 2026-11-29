import { localized } from "./localizedCopy.js";
import {
  useEffect,
  useId,
  useRef,
  type ButtonHTMLAttributes,
  type ReactNode,
  type RefAttributes,
} from "react";
import { COMMENT_ICON_PATH } from "../render/comment-cursor.constants.js";

const paths = {
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  panelsTopLeft: "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM3 9h18M9 21V9",
  layers: "m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5",
  component: "m12 2 10 10-10 10L2 12 12 2Zm0 0v20M2 12h20",
  arrow: "m9 5 7 7-7 7",
  arrowLeft: "M19 12H5m6-6-6 6 6 6",
  arrowRight: "M5 12h14m-6-6 6 6-6 6",
  trash: "M3 6h18m-2 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2",
  plus: "M12 5v14M5 12h14",
  close: "m6 6 12 12M18 6 6 18",
  pointer: "m5 3 14 9-7 2-3 7L5 3Z",
  play: "m8 4 12 8-12 8V4Z",
  settings: "M4 7h7m4 0h5M4 17h3m4 0h9M11 4v6M7 14v6",
  text: "M4 5h16M12 5v15M8 20h8",
  note: "M5 3h14v12l-6 6H5V3Zm8 18v-6h6",
  inspect:
    "M12 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v7m-11-2 4 11 2-5 5-2-11-4Z",
  focus: "M3 8V3h5m8 0h5v5m0 8v5h-5M8 21H3v-5M8 8h8v8H8z",
  comment: COMMENT_ICON_PATH,
  move: "M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3",
  hand: "M6 12V6a2 2 0 0 1 4 0v5-8a2 2 0 0 1 4 0v8-5a2 2 0 0 1 4 0v7-3a2 2 0 0 1 4 0v5c0 5-3 7-8 7-3 0-5-2-7-4l-4-4a2 2 0 0 1 3-3l3 3",
  history: "M3 11a9 9 0 1 1 2 7M3 4v7h7m2-5v6l4 2",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
  upload: "M12 16V4m-5 5 5-5 5 5M4 16v5h16v-5",
  camera: "M3 7h4l2-3h6l2 3h4v14H3V7Zm13 6a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
  check: "m5 12 4 4L19 6",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  search: "M20 20l-5-5m2-5a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z",
  refresh: "M20 8a9 9 0 1 0 1 7M20 3v6h-6",
  link: "m9 15 6-6m-5-4 2-2a6 6 0 0 1 9 9l-3 3M6 9l-3 3a6 6 0 0 0 9 9l2-2",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  menu: "M4 6h16M4 12h16M4 18h16",
  code: "m8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18",
  sun: "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2m-3 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
  moon: "M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z",
  pencil: "M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3Z",
  eraser: "M20 20H7L3 16a2 2 0 0 1 0-2.8l9.9-9.9a2 2 0 0 1 2.8 0l5 5a2 2 0 0 1 0 2.8L11.8 20M10 7l7 7",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z",
  gitBranch: "M6 3v12m0 0a3 3 0 1 0 3 3m-3-3a3 3 0 0 1 3-3h6a3 3 0 0 0 3-3V6m0 0a3 3 0 1 0-3-3 3 3 0 0 0 3 3Z",
  file: "M5 3h9l5 5v13H5V3Zm9 0v6h5M8 13h8M8 17h6",
  info: "M12 11v6m0-10h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z",
  region: "M8 3H3v5m0 3v2m0 3v5h5m3 0h2m3 0h5v-5m0-3v-2m0-3V3h-5m-3 0h-2",
  copy: "M8 8h13v13H8V8ZM16 8V3H3v13h5",
  logout: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9",
  sparkle: "M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9L12 3Z",
  paperclip: "m21.4 11.1-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5",
  stop: "M6 6h12v12H6z",
  send: "M22 2 11 13M22 2l-7 20-4-9-9-4 20-7Z",
  framePlus: "M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v6M4 6v12a2 2 0 0 0 2 2h6M17 14v6M14 17h6",
  dotGrid: "M6 6h.01M12 6h.01M18 6h.01M6 12h.01M12 12h.01M18 12h.01M6 18h.01M12 18h.01M18 18h.01",
  star: "M12 3l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8 6.2 20.9l1.1-6.5-4.7-4.6 6.5-.9L12 3Z",
  undo: "M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
  alignLeft: "M4 4v16M8 7h10v3H8zM8 14h6v3H8z",
  alignCenterH: "M12 3v18M6 7h12v3H6zM8 14h8v3H8z",
  alignRight: "M20 4v16M6 7h10v3H6zM10 14h6v3h-6z",
  alignTop: "M4 4h16M7 8v10h3V8zM14 8v6h3V8z",
  alignBottom: "M4 20h16M7 6v10h3V6zM14 10v6h3v-6z",
} as const;
export type IconName = keyof typeof paths;
export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === "dotGrid" ? 3 : 1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
export function Button({
  icon,
  children,
  variant = "default",
  className = "",
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title"> &
  RefAttributes<HTMLButtonElement> & {
    icon?: IconName;
    variant?: "default" | "primary" | "ghost" | "danger";
  }) {
  return (
    <button
      type="button"
      className={`button ${variant} ${className}`}
      {...props}
    >
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}
export function Badge({
  children,
  tone = "neutral",
  tooltip,
}: {
  children: ReactNode;
  tone?: "neutral" | "success" | "warning" | "accent";
  tooltip?: string;
}) {
  return <span className={`badge ${tone}`} data-tooltip={tooltip}>{children}</span>;
}
export function Empty({
  icon = "layers",
  title,
  children,
  action,
}: {
  icon?: IconName;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <span className="empty-icon">
        <Icon name={icon} size={26} />
      </span>
      <h2>{title}</h2>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}
export function Dialog({
  title,
  children,
  onClose,
  wide = false,
  closeDisabled = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  closeDisabled?: boolean;
}) {
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className={`dialog ${wide ? "wide" : ""}`}
      onCancel={(event) => {
        if (closeDisabled) event.preventDefault();
        else onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !closeDisabled) onClose();
      }}
    >
      <header>
        <h2 id={titleId}>{title}</h2>
        <Button
          variant="ghost"
          icon="close"
          aria-label={localized("Закрыть окно")}
          disabled={closeDisabled}
          onClick={onClose}
        />
      </header>
      {children}
    </dialog>
  );
}
export function Notice({
  children,
  error = false,
}: {
  children: ReactNode;
  error?: boolean;
}) {
  return (
    <div
      className={`notice ${error ? "error" : ""}`}
      role={error ? "alert" : "status"}
    >
      <Icon name="info" />
      <div>{children}</div>
    </div>
  );
}
