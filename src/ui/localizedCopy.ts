import { currentLanguage } from "./workbenchI18n.js";
import { localizedCopyEditor } from "./localizedCopyEditor.js";
import type { localizedCopySystem } from "./localizedCopySystem.js";
import { localizedCopySelection } from "./localizedCopySelection.js";

export type LocalizedText =
  | keyof typeof localizedCopyEditor
  | keyof typeof localizedCopySystem
  | keyof typeof localizedCopySelection;

const english: Record<string, string> = { ...localizedCopyEditor, ...localizedCopySelection };

export function registerLocalizedCopy(entries: Readonly<Record<string, string>>): void {
  Object.assign(english, entries);
}

export function localized(text: LocalizedText, ...values: unknown[]): string {
  const template: string = currentLanguage() === "en" ? (english[text] ?? text) : text;
  return template.replace(/%(\d+)/g, (token, index: string) => Number(index) <= values.length ? String(values[Number(index) - 1]) : token);
}
