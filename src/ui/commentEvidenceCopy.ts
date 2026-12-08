import { localized } from "./localizedCopy.js";

export function commentEvidenceWarning(code: string): string {
  switch (code) {
    case "original_capture_unavailable": return localized("Не удалось восстановить исходный кадр замечания.");
    case "snapshot_unavailable": return localized("Для сравнения не сохранился один из снимков исходников.");
    case "addressed_evidence_unavailable": return localized("Для замечания пока нет подтверждённого исправления.");
    case "checkpoint_unavailable": return localized("Следующая страница материалов проверки недоступна.");
    case "validation_stale": return localized("Сохранённая проверка не соответствует ревизии исправления.");
    case "missing_reference":
    case "validation_incomplete": return localized("Сохранённая проверка исправления недоступна.");
    default: return localized("Часть материалов проверки недоступна.");
  }
}
