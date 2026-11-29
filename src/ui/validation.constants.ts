import { localized } from "./localizedCopy.js";
type ValidationStatus = "passed" | "failed" | "incomplete" | "not-applicable";

export const validationStatusPresentation = {
  passed: { get label() { return localized("Пройдено"); }, tone: "success" },
  failed: { get label() { return localized("Ошибка"); }, tone: "warning" },
  incomplete: { get label() { return localized("Неполно"); }, tone: "warning" },
  "not-applicable": { get label() { return localized("Не применяется"); }, tone: "neutral" },
} as const satisfies Record<
  ValidationStatus,
  { label: string; tone: "success" | "warning" | "neutral" }
>;
