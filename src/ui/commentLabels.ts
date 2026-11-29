import { localized } from "./localizedCopy.js";
export const statusLabel = {
  get open() { return localized("Открыт"); },
  get addressed() { return localized("Ждёт проверки"); },
  get resolved() { return localized("Принят"); },
} as const;
export const anchorLabel = {
  get exact() { return localized("Точная цель"); },
  get candidate() { return localized("Нужна проверка цели"); },
  get missing() { return localized("Цель не найдена"); },
  get ambiguous() { return localized("Несколько совпадений"); },
} as const;
