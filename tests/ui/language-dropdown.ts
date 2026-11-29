import { expect, type Locator, type Page } from "@playwright/test";

export async function chooseLanguage(root: Page | Locator, language: "English" | "Русский") {
  const trigger = root.getByRole("button", { name: /^(Interface language|Язык интерфейса) · (EN|RU)$/ });
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const menu = root.getByRole("group", { name: /^(Interface language|Язык интерфейса)$/ });
  await expect(menu.locator('[aria-current="true"]')).toHaveText((await trigger.innerText()).trim() === "EN" ? "English" : "Русский");
  await menu.getByRole("button", { name: language, exact: true }).click();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toHaveText(language === "English" ? "EN" : "RU");
}
