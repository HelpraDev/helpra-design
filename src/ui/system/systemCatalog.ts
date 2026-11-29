import { localized } from "../localizedCopy.js";
import type { SystemBrowserCatalog } from "../../contracts/system-browser.types.js";
import type { SystemResult } from "../models.js";
import type {
  SystemAssetGroup,
  SystemComponent,
  SystemSection,
} from "./systemBrowser.types.js";
import { record, text, tokenGroups } from "./systemTokens.js";

export function systemMember(
  catalog: SystemBrowserCatalog,
  path: string,
): string | undefined {
  const matches = catalog.files.filter(
    (file) => file.path === path || file.path.endsWith(`/${path}`),
  );
  return matches.length === 1 ? matches[0]?.path : undefined;
}

export function systemAssets(
  catalog: SystemBrowserCatalog,
): SystemAssetGroup[] {
  const images = catalog.files.filter((file) =>
    file.mimeType.startsWith("image/"),
  );
  const assigned = new Set<string>();
  const groups: SystemAssetGroup[] = [];
  const declared = record(catalog.manifest?.data).assetGroups;
  if (Array.isArray(declared))
    for (const entry of declared) {
      const group = record(entry);
      const members = Array.isArray(group.files) ? group.files : [];
      const paths = members.flatMap((item: unknown) => {
        const path = text(record(item).path);
        const member = path ? systemMember(catalog, path) : undefined;
        if (
          !member ||
          assigned.has(member) ||
          !images.some((file) => file.path === member)
        )
          return [];
        assigned.add(member);
        return [member];
      });
      if (paths.length)
        groups.push({ name: text(group.name) ?? localized("Ассеты"), paths });
    }
  const remaining = images
    .filter((file) => !assigned.has(file.path))
    .map((file) => file.path);
  if (remaining.length)
    groups.push({
      name: groups.length ? localized("Другие ассеты") : localized("Ассеты"),
      paths: remaining,
    });
  return groups;
}

export function systemComponents(
  catalog: SystemBrowserCatalog,
): SystemComponent[] {
  const components: SystemComponent[] = [];
  const declared = record(catalog.manifest?.data).components;
  const assigned = new Set<string>();
  if (Array.isArray(declared))
    for (const entry of declared) {
      const item = record(entry);
      const name = text(item.name);
      if (!name) continue;
      const preview = catalog.previews.find(
        (candidate) => candidate.name === name,
      );
      if (preview) assigned.add(preview.id);
      components.push({
        name,
        group: text(item.group) ?? preview?.group ?? localized("Компоненты"),
        summary: text(item.summary) ?? preview?.summary,
        preview,
        readme: systemMember(catalog, `components/${name}/README.md`),
      });
    }
  for (const preview of catalog.previews)
    if (
      !assigned.has(preview.id) &&
      !(preview.name === "Cover" && !preview.listed)
    )
      components.push({
        name: preview.name,
        group: preview.group ?? localized("Другие превью"),
        summary: preview.summary,
        preview,
        readme: systemMember(catalog, `components/${preview.name}/README.md`),
      });
  return components;
}

export function systemSections(
  catalog: SystemBrowserCatalog,
  native: SystemResult | null,
  contentRevision?: string,
): SystemSection[] {
  const sections: SystemSection[] = [];
  const manifest = record(catalog.manifest?.data);
  const readme = catalog.files.find(
    (file) => file.path === "design-system/README.md",
  );
  const cover = catalog.previews.find((preview) => preview.name === "Cover");
  if (readme || cover || catalog.manifest)
    sections.push({
      id: "system-overview",
      label: localized("Обзор"),
      icon: "component",
      kind: "overview",
      category: "package",
      path: readme?.path,
      searchText: localized("%1 обзор README", text(manifest.name) ?? "").toLowerCase(),
    });
  for (const group of tokenGroups(
    catalog.tokens?.data,
    catalog.files.length && native?.contentRevision === contentRevision
      ? native
      : null,
  ))
    sections.push({
      id: `system-token-${encodeURIComponent(group.key)}`,
      label: group.label,
      icon: group.icon,
      kind: group.view,
      category: "tokens",
      count: group.count,
      group,
      searchText: group.searchText,
    });
  const components = systemComponents(catalog);
  if (components.length)
    sections.push({
      id: "system-components",
      label: localized("Компоненты"),
      icon: "grid",
      kind: "components",
      category: "package",
      count: components.length,
      searchText:
        localized("компоненты %1", components.map((item) => `${item.name} ${item.group} ${item.summary ?? ""}`).join(" ")).toLowerCase(),
    });
  const assets = systemAssets(catalog);
  if (assets.length)
    sections.push({
      id: "system-assets",
      label: localized("Ассеты"),
      icon: "sun",
      kind: "assets",
      category: "package",
      count: assets.reduce((sum, group) => sum + group.paths.length, 0),
      searchText:
        localized("ассеты %1", assets.map((group) => `${group.name} ${group.paths.join(" ")}`).join(" ")).toLowerCase(),
    });
  const documents = catalog.files.filter(
    (file) =>
      /^design-system\/[^/]+\.md$/i.test(file.path) &&
      file.path !== readme?.path,
  );
  for (const file of documents)
    sections.push({
      id: `system-document-${encodeURIComponent(file.path)}`,
      label: file.path.split("/").at(-1)?.replace(/\.md$/i, "") ?? file.path,
      icon: "file",
      kind: "document",
      category: "documents",
      path: file.path,
      searchText: file.path.toLowerCase(),
    });
  if (catalog.files.length)
    sections.push({
      id: "system-files",
      label: localized("Файлы"),
      icon: "file",
      kind: "files",
      category: "package",
      count: catalog.files.length,
      searchText:
        localized("файлы %1", catalog.files.map((file) => file.path).join(" ")).toLowerCase(),
    });
  return sections;
}

export function sectionHref(section: Pick<SystemSection, "id">): string {
  return `#${encodeURIComponent(section.id)}`;
}

export function fileSize(bytes: number): string {
  return bytes < 1024
    ? localized("%1 Б", bytes)
    : bytes < 1024 * 1024
      ? localized("%1 КБ", (bytes / 1024).toFixed(1))
      : localized("%1 МБ", (bytes / 1024 / 1024).toFixed(1));
}
