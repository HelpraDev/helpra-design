export const CAPTURE_CSS_BUDGET = {
  fileBytes: 1024 * 1024,
  totalBytes: 4 * 1024 * 1024,
} as const;

export type CaptureCssBudget = { fileBytes: number; totalBytes: number };
