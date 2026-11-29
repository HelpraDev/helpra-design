import "../styles.css";
import { X } from "lucide-react";
import { useId, useRef } from "react";
import type { HTMLAttributes, MouseEvent, ReactNode } from "react";
import { Button } from "../button/Button";
import { useFocusLayer } from "../focus-layer";
import { cx } from "../class-names";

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

export function Modal({
  children,
  className,
  closeLabel = "Закрыть окно",
  description,
  dismissible = true,
  footer,
  heading,
  onClose,
  open,
  ...props
}: ModalProps) {
  const headingId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusLayer(dialogRef, open, dismissible ? onClose : undefined);

  if (!open) {
    return null;
  }

  function closeOnBackdrop(event: MouseEvent<HTMLDivElement>): void {
    if (dismissible && event.target === event.currentTarget) {
      onClose();
    }
  }

  return (
    <div className="helpra-modal-backdrop" onMouseDown={closeOnBackdrop}>
      <div
        aria-describedby={description ? descriptionId : undefined}
        aria-labelledby={headingId}
        aria-modal="true"
        className={cx("helpra-modal", className)}
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        {...props}
      >
        <div className="helpra-modal__header">
          <div>
            <h2 id={headingId}>{heading}</h2>
            {description ? <p id={descriptionId}>{description}</p> : null}
          </div>
          {dismissible ? (
            <Button aria-label={closeLabel} className="helpra-modal__close" onClick={onClose} size="sm" variant="ghost">
              <X aria-hidden="true" size={16} strokeWidth={2} />
            </Button>
          ) : null}
        </div>
        <div className="helpra-modal__body">{children}</div>
        {footer ? <div className="helpra-modal__footer">{footer}</div> : null}
      </div>
    </div>
  );
}
