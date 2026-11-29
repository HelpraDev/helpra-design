import { localized } from "../localizedCopy.js";
import { z } from "zod";
import { hashSchema, idSchema, revisionSchema } from "../../contracts/common.js";
import {
  parseScreenConstants,
  resolveScreenConstants,
  SCREEN_CONSTANTS_PATH,
  type ScreenConstants,
} from "../../contracts/screen-constants.js";
import { ApiError } from "../ApiError.js";
import type { DesignClient } from "../api.js";
import type { OpenProject } from "../models.js";
import type { SystemSection } from "./systemBrowser.types.js";

type ProjectIdentity = Pick<OpenProject, "projectId" | "workingCopyId" | "contentRevision">;

const registryResponse = z.object({
  projectId: idSchema,
  workingCopyId: idSchema,
  contentRevision: revisionSchema,
  chunk: z.object({
    path: z.literal(SCREEN_CONSTANTS_PATH),
    hash: hashSchema,
    offset: z.literal(0),
    complete: z.literal(true),
    encoding: z.literal("utf8"),
    content: z.string(),
  }),
});

export interface ScreenConstantRegistry {
  constants: ScreenConstants;
  source: string;
}

export async function readScreenConstants(
  client: Pick<DesignClient, "operation">,
  project: ProjectIdentity,
  signal: AbortSignal,
): Promise<ScreenConstantRegistry | null> {
  const { projectId, workingCopyId, contentRevision } = project;
  const response = await client.operation(
    "design_get_context",
    { workingCopyId, contentRevision, detail: "files", read: "full", paths: [SCREEN_CONSTANTS_PATH] },
    registryResponse,
    signal,
  ).catch((error: unknown) => {
    if (error instanceof ApiError && error.code === "missing_reference") return null;
    throw error;
  });
  if (!response) return null;
  if (response.projectId !== projectId || response.workingCopyId !== workingCopyId ||
      response.contentRevision !== contentRevision || response.chunk.path !== SCREEN_CONSTANTS_PATH)
    throw new ApiError("invalid_response", localized("Реестр относится к другому проекту или другой ревизии."));
  const source = response.chunk.content;
  let parsed: unknown;
  try {
    parsed = JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(localized("В файле констант некорректный JSON."));
  }
  return { constants: parseScreenConstants(parsed), source };
}

export const screenConstantsSectionId = "system-screen-constants";
export const screenConstantsTitle = () => localized("Константы экранов");

export const screenConstantCategories = {
  get color() { return localized("Цвета"); },
  get shadow() { return localized("Тени"); },
  get spacing() { return localized("Отступы"); },
  get radius() { return localized("Скругления"); },
  get size() { return localized("Размеры"); },
  get type() { return localized("Типографика"); },
  get other() { return localized("Прочее"); },
};

export type ScreenConstantCategory = keyof typeof screenConstantCategories;

export interface ScreenConstantEntry {
  id: string;
  value: string | null;
  archived: boolean;
  category: ScreenConstantCategory;
  property?: string;
}

type ConstantPresentation = Pick<ScreenConstantEntry, "category" | "property">;
const namedProperties = new Map<string, ConstantPresentation>([
  ["color", { category: "color", property: "color" }],
  ["shadow", { category: "shadow", property: "box-shadow" }],
  ["box-shadow", { category: "shadow", property: "box-shadow" }],
  ["text-shadow", { category: "shadow", property: "text-shadow" }],
  ["radius", { category: "radius", property: "border-radius" }],
  ["font-family", { category: "type", property: "font-family" }],
  ["font-size", { category: "type", property: "font-size" }],
  ["font-weight", { category: "type", property: "font-weight" }],
  ["line-height", { category: "type", property: "line-height" }],
  ["letter-spacing", { category: "type", property: "letter-spacing" }],
  ["word-spacing", { category: "type", property: "word-spacing" }],
]);

const properties: ReadonlyArray<{
  match: RegExp;
  category: ScreenConstantCategory;
  property: string;
}> = [
  { match: /\btext shadow\b/, category: "shadow", property: "text-shadow" },
  { match: /\bshadows?\b/, category: "shadow", property: "box-shadow" },
  { match: /\b(?:colors?|fill|stroke)\b/, category: "color", property: "color" },
  { match: /\b(?:radii|radius|rounding)\b/, category: "radius", property: "border-radius" },
  { match: /\bfont (?:family|stack|ui|display)\b/, category: "type", property: "font-family" },
  { match: /\bfont size\b/, category: "type", property: "font-size" },
  { match: /\bfont weight\b/, category: "type", property: "font-weight" },
  { match: /\bline height\b/, category: "type", property: "line-height" },
  { match: /\bletter spacing\b/, category: "type", property: "letter-spacing" },
  { match: /\bword spacing\b/, category: "type", property: "word-spacing" },
  { match: /\bfont style\b/, category: "type", property: "font-style" },
  { match: /\bfont\b/, category: "type", property: "font" },
  { match: /\bheight\b/, category: "size", property: "height" },
  { match: /\b(?:width|size|dimension|length)\b/, category: "size", property: "width" },
  { match: /\bmargin\b/, category: "spacing", property: "margin" },
  { match: /\bgap\b/, category: "spacing", property: "gap" },
  { match: /\b(?:padding|pad|spacing|space|inset)\b/, category: "spacing", property: "padding" },
];
const colorLiteral = /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$|(?:rgba?|hsla?|hwb|(?:ok)?lab|(?:ok)?lch|color(?:-mix)?)\()/i;
const sizeLiteral = /^[+-]?(?:\d*\.\d+|\d+)(?:px|r?em|ch|ex|rem|v[wh]|vmin|vmax|%|pt|cm|mm)$/i;
const cssWideLiteral = /^(?:(?:inherit|initial|unset|revert(?:-layer)?)$|var\()/i;

function classify(id: string, value: string): ConstantPresentation {
  const [family, kind, role] = id.split(".");
  const group = family === "historical" ? kind : family;
  const subject = family === "historical" ? role : kind;
  if (group === "size" || group === "control-size")
    return { category: "size", property: /(?:height|block-size)$/.test(subject ?? "") ? "height" : "width" };
  if (group === "spacing") {
    const property = subject?.startsWith("margin-") ? "margin" : subject?.startsWith("gap-") ? "gap" : "padding";
    return { category: "spacing", property };
  }
  const mapped = group && namedProperties.get(group);
  if (mapped) return mapped;
  const key = id.split(".variant.", 1)[0] ?? id;
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[^a-z0-9]+/gi, " ").toLowerCase();
  const known = properties.find(({ match }) => match.test(words));
  if (known) return { category: known.category, property: known.property };
  const css = value.trim();
  if (cssWideLiteral.test(css)) return { category: "other" };
  if (colorLiteral.test(css) || globalThis.CSS?.supports("color", css)) return { category: "color", property: "color" };
  if (css !== "none" && (globalThis.CSS?.supports("box-shadow", css) ||
      /^\s*(?:inset\s+)?(?:[+-]?(?:\d*\.)?\d+(?:[a-z%]+)?\s+){2}/i.test(css)))
    return { category: "shadow", property: "box-shadow" };
  if (sizeLiteral.test(css) || (css !== "auto" && /\(/.test(css) && globalThis.CSS?.supports("width", css)))
    return { category: "size", property: "width" };
  return { category: "other" };
}

export function screenConstantEntries(constants: ScreenConstants): ScreenConstantEntry[] {
  return Object.keys(constants)
    .sort((first, second) => first.localeCompare(second, "en", { numeric: true }))
    .map((id) => {
      let value: string | null;
      try {
        value = resolveScreenConstants(`[[hd-token:${id}]]`, constants);
      } catch {
        value = null;
      }
      const archived = id.startsWith("historical.") || id.includes(".variant.");
      return { id, value, archived, ...classify(id, value ?? "") };
    });
}

function screenConstantSearchText(entry: ScreenConstantEntry): string {
  return [entry.id, entry.value, screenConstantCategories[entry.category]].join("\n").toLowerCase();
}

export function screenConstantMatches(entry: ScreenConstantEntry, query: string): boolean {
  return screenConstantSearchText(entry).includes(query.trim().toLowerCase());
}

export function screenConstantsSection(
  entries: readonly ScreenConstantEntry[],
  status: "ready" | "error",
): SystemSection {
  return {
    id: screenConstantsSectionId,
    label: screenConstantsTitle(),
    icon: "layers",
    kind: "screen-constants",
    category: "tokens",
    count: status === "ready" ? entries.length : undefined,
    searchText: [screenConstantsTitle().toLowerCase(), ...entries.map(screenConstantSearchText)].join("\n"),
  };
}
