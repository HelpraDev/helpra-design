import "../styles.css";
import type { InputHTMLAttributes, ReactNode, Ref } from "react";
import { cx } from "../class-names";
import { FieldErrorLine } from "../field-message";
import { mergeDescribedBy, useFieldIds } from "../form-field";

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

export function Input({
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  className,
  containerClassName,
  description,
  error,
  id,
  label,
  reserveMessage = false,
  ...props
}: InputProps) {
  const ids = useFieldIds("input", id);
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
      <input
        aria-describedby={describedBy}
        aria-invalid={error ? true : ariaInvalid}
        className={cx("helpra-input", Boolean(error) && "is-invalid", className)}
        id={ids.controlId}
        {...props}
      />
      {description ? (
        <span className="helpra-field__description" id={ids.descriptionId}>
          {description}
        </span>
      ) : null}
      <FieldErrorLine error={error} id={ids.errorId} reserve={reserveMessage} />
    </div>
  );
}
