import { currentLanguage } from "./workbenchI18n.js";

export function formatRelativeTime(
  iso: string | null | undefined,
  nowMs = Date.now(),
  language = currentLanguage(),
): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return language === "en" ? "now" : "сейчас";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return language === "en" ? `${diffMin}m` : `${diffMin} мин`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return language === "en" ? `${diffHours}h` : `${diffHours} ч`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return language === "en" ? `${diffDays}d` : `${diffDays} дн`;
  try {
    return new Intl.DateTimeFormat(language === "en" ? "en-US" : "ru-RU", {
      day: "numeric",
      month: "short",
    }).format(new Date(parsed));
  } catch {
    return "";
  }
}
