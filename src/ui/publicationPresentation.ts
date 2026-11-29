import { currentLanguage } from "./workbenchI18n.js";
import { localized } from "./localizedCopy.js";
import type { PublicationMetadata } from "../contracts/publication.types.js";

const freshnessLabels = {
  get current() { return localized("Актуально"); },
  get update_pending() { return localized("Ожидается обновление"); },
  get stale() { return localized("Проверка устарела"); },
  get error() { return localized("Ошибка обновления"); },
} satisfies Record<PublicationMetadata["freshness"], string>;
const catalogLabels = { business: "Business", works: "Works" } satisfies Record<PublicationMetadata["catalogId"], string>;

export function publicationCheckExpiresAt(publication: PublicationMetadata): number {
  return Date.parse(publication.checkedAt) + 15 * 60_000;
}

export function publicationSummary(
  publication: PublicationMetadata | undefined,
  contentRevision?: string,
  now = Date.now(),
): string {
  if (!publication) return localized("Статус публикации недоступен");
  const source = publication.source;
  const revision = `${catalogLabels[publication.catalogId]} · ${source.repository} ${source.branch} · ${source.gitCommit.slice(0, 12)}`;
  const status =
    contentRevision && contentRevision !== publication.contentRevision
      ? localized("Ревизия публикации не совпадает с исходниками")
      : publication.freshness === "current" &&
          (Date.parse(publication.checkedAt) > now ||
            publicationCheckExpiresAt(publication) < now)
        ? freshnessLabels.stale
        : freshnessLabels[publication.freshness];
  const timestamp = localized("Проверено %1", new Date(publication.checkedAt).toLocaleString(currentLanguage()));
  return `${revision} · ${status} · ${timestamp}`;
}
