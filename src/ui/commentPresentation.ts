import { currentLanguage } from "./workbenchI18n.js";
import { localized } from "./localizedCopy.js";
import type { Thread } from "../contracts/review.js";

const relative = {
  en: new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" }),
  ru: new Intl.RelativeTimeFormat("ru", { numeric: "auto", style: "short" }),
};
const plural = new Intl.PluralRules("ru");

export function commentAuthor(
  author: Thread["messages"][number]["author"],
): string {
  return author === "human" ? localized("Вы") : localized("Агент");
}

export function commentTime(value: string): string {
  const seconds = Math.max(0, (Date.now() - new Date(value).getTime()) / 1000);
  if (seconds < 60) return localized("сейчас");
  const time = relative[currentLanguage()];
  if (seconds < 3600)
    return time.format(-Math.floor(seconds / 60), "minute");
  if (seconds < 86400)
    return time.format(-Math.floor(seconds / 3600), "hour");
  return time.format(-Math.floor(seconds / 86400), "day");
}

export function replyCount(count: number): string {
  const form = plural.select(count);
  if (currentLanguage() === "en") return `${count} ${count === 1 ? "reply" : "replies"}`;
  return `${count} ${form === "one" ? "ответ" : form === "few" ? "ответа" : "ответов"}`;
}
