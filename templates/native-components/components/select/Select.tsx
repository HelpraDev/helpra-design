import "../styles.css";
import { ChevronDown } from "lucide-react";
import type { ReactNode, Ref, SelectHTMLAttributes } from "react";
import { cx } from "../class-names";
import { FieldErrorLine } from "../field-message";
import { mergeDescribedBy, useFieldIds } from "../form-field";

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

export function Select({
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  children,
  className,
  containerClassName,
  description,
  error,
  id,
  label,
  reserveMessage = false,
  ...props
}: SelectProps) {
  const ids = useFieldIds("select", id);
  const describedBy = mergeDescribedBy(
    ariaDescribedBy,
    description ? ids.descriptionId : undefined,
    error ? ids.errorId : undefined
  );

  return (
    <div className={cx("helpra-field", containerClassName)}>
      {label ? (
        <label className="helpra-field__label" htmlFor={ids.controlId}>
          {label}
        </label>
      ) : null}
      <span className="helpra-select">
        <select
          aria-describedby={describedBy}
          aria-invalid={error ? true : ariaInvalid}
          className={cx("helpra-select__control", Boolean(error) && "is-invalid", className)}
          id={ids.controlId}
          {...props}
        >
          {children}
        </select>
        <ChevronDown aria-hidden="true" className="helpra-select__icon" size={16} strokeWidth={2} />
      </span>
      {description ? (
        <span className="helpra-field__description" id={ids.descriptionId}>
          {description}
        </span>
      ) : null}
      <FieldErrorLine error={error} id={ids.errorId} reserve={reserveMessage} />
    </div>
  );
}
