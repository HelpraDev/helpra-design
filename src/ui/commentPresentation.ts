import { currentLanguage } from "./workbenchI18n.js";
import { localized } from "./localizedCopy.js";
import type { Thread } from "../contracts/review.js";
import { normalizedAgentName } from "../contracts/comment-author.js";

const relative = {
  en: new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" }),
  ru: new Intl.RelativeTimeFormat("ru", { numeric: "auto", style: "short" }),
};
const plural = new Intl.PluralRules("ru");
const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;

export function discussionTime(value: string): string {
  return clock.format(new Date(value));
}

export function commentBoardLabel(name: string): string {
  const [code, , theme, ...otherParts] = name.split(" · ");
  if (!code || !/^[A-Z]+\d+$/.test(code) || otherParts.length) return name;
  if (theme === "Гибрид" || theme === "Hybrid") return `${code} · ${localized("Гибрид")}`;
  if (theme === "Графит" || theme === "Graphite") return `${code} · ${localized("Графит")}`;
  return name;
}

export function commentAuthor(
  message: Thread["messages"][number] | undefined,
): string {
  if (message?.author === "agent") {
    return normalizedAgentName(message.authorName) ?? localized("Агент");
  }
  return message?.isOwn === false ? localized("Пользователь") : localized("Вы");
}

export function commentAuthorInitial(message: Thread["messages"][number] | undefined): string {
  const name = commentAuthor(message);
  return graphemes?.segment(name)[Symbol.iterator]().next().value?.segment ?? Array.from(name)[0] ?? "";
}

export function commentTime(value: string): string {
  const seconds = Math.max(0, (Date.now() - new Date(value).getTime()) / 1000);
  if (seconds < 60) return localized("только что");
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

export function closedDiscussionCount(count: number): string {
  if (currentLanguage() === "en") return `Closed ${count} ${count === 1 ? "discussion" : "discussions"}`;
  const form = plural.select(count);
  return `Закрыто ${count} ${form === "one" ? "обсуждение" : form === "few" ? "обсуждения" : "обсуждений"}`;
}
