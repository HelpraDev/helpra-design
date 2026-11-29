import type { ReactNode } from "react";

/**
 * A field's error line. With `reserve` the line keeps its height while there is no error, so an error that comes or
 * goes moves nothing below the field (docs/ui-style.md, the form rule).
 */
export function FieldErrorLine({ error, id, reserve }: { readonly error: ReactNode; readonly id: string; readonly reserve: boolean }) {
  if (error) {
    return (
      <span className="helpra-field__error helpra-field__message" id={id}>
        {error}
      </span>
    );
  }
  return reserve ? <span aria-hidden="true" className="helpra-field__message" /> : null;
}
