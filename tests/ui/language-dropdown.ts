import { expect, type Locator, type Page } from "@playwright/test";

export async function chooseLanguage(
  root: Page | Locator,
  language: "English" | "Русский",
  click: (control: Locator) => Promise<void> = control => control.click(),
) {
  const trigger = root.getByRole("button", { name: /^(Interface language|Язык интерфейса) · (EN|RU)$/ });
  await click(trigger);
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const menu = root.getByRole("group", { name: /^(Interface language|Язык интерфейса)$/ });
  await expect(menu.locator('[aria-current="true"]')).toHaveText((await trigger.innerText()).trim() === "EN" ? "English" : "Русский");
  await click(menu.getByRole("button", { name: language, exact: true }));
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(root.locator(".language-menu")).toBeHidden();
  await expect(trigger).toHaveText(language === "English" ? "EN" : "RU");
}
