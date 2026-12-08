import type { Language } from "../workbenchI18n.js";

export function credentialConnected(value: string, language: Language): string {
  return new Date(value).toDateString() === new Date().toDateString()
    ? (language === "ru" ? "сегодня" : "today")
    : credentialDate(value, language, false);
}

export function credentialDate(value: string, language: Language, year = true): string {
  return new Intl.DateTimeFormat(language, { day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}) })
    .format(new Date(value)).replace(/\sг\.$/u, "");
}

export function credentialUse(value: string, language: Language): string {
  const date = new Date(value);
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const today = date.toDateString() === now.toDateString();
  if (today || date.toDateString() === yesterday.toDateString()) {
    const day = language === "ru" ? (today ? "Сегодня" : "Вчера") : (today ? "Today" : "Yesterday");
    const time = new Intl.DateTimeFormat(language, { hour: "2-digit", minute: "2-digit" }).format(date);
    return day + ", " + time;
  }
  return credentialDate(value, language, date.getFullYear() !== now.getFullYear());
}
