import { ApiError } from "../ApiError.js";
import type { WorkflowText } from "./workflowCopy.js";

export function workflowError(error: unknown, text: WorkflowText): string {
  const code = error instanceof ApiError ? error.code : undefined;
  if (code && ["workflow_conflict", "review_conflict", "source_conflict", "visibility_conflict", "cursor_conflict", "missing_reference"].includes(code))
    return text("conflict");
  if (code && ["forbidden", "operation_forbidden", "unauthorized"].includes(code)) return text("forbidden");
  return text("error");
}
