import { useId } from "react";

export interface FieldIds {
  readonly controlId: string;
  readonly descriptionId: string;
  readonly errorId: string;
}

export function useFieldIds(kind: string, providedId: string | undefined): FieldIds {
  const generatedId = useId();
  const controlId = providedId ?? `helpra-${kind}-${generatedId}`;

  return {
    controlId,
    descriptionId: `${controlId}-description`,
    errorId: `${controlId}-error`
  };
}

export function mergeDescribedBy(...ids: readonly (string | undefined)[]): string | undefined {
  const describedBy = ids.filter(isPresent).join(" ");
  return describedBy.length > 0 ? describedBy : undefined;
}

function isPresent(value: string | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}
