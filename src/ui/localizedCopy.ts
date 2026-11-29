import { currentLanguage } from "./workbenchI18n.js";
import { localizedCopyEditor } from "./localizedCopyEditor.js";
import { localizedCopySystem } from "./localizedCopySystem.js";

const english = { ...localizedCopyEditor, ...localizedCopySystem };

export function localized(text: keyof typeof english, ...values: unknown[]): string {
  const template: string = currentLanguage() === "en" ? english[text] : text;
  return template.replace(/%(\d+)/g, (token, index: string) => Number(index) <= values.length ? String(values[Number(index) - 1]) : token);
}
