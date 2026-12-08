import { expect, type Locator } from "@playwright/test";
import { verifyCompactAccountControl } from "../fixtures/external-account-browser.js";

export const peopleCopy = {
  en: { projects: "Member’s projects", empty: "No projects assigned.", role: "Instance role", recover: "Recover access", remove: "Remove member" },
  ru: { projects: "Проекты сотрудника", empty: "Проекты пока не назначены.", role: "Роль в системе", recover: "Восстановить доступ", remove: "Удалить сотрудника" },
} as const;

export async function openPersonProjects(row: Locator, language: keyof typeof peopleCopy) {
  const copy = peopleCopy[language];
  const trigger = row.getByRole("button", { name: copy.projects, exact: true });
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const panel = row.locator(".account-person-projects");
  const heading = panel.getByRole("heading", { name: copy.projects, exact: true });
  await expect(trigger).toHaveAttribute("aria-controls", await panel.getAttribute("id") ?? "");
  await expect(row.locator(".account-person-row")).toHaveCSS("border-bottom-width", "1px");
  await expect(panel).toHaveCSS("border-top-width", "0px");
  await expect(panel).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(panel).toHaveCSS("padding-inline-start", "44px");
  await expect(panel).toHaveCSS("padding-block-start", "16px");
  await expect(panel).toHaveCSS("padding-block-end", "16px");
  await expect(heading).toHaveCSS("font-weight", "500");
  await expect(heading).toHaveCSS("font-size", "12px");
  expect((await heading.boundingBox())?.x).toBe((await row.locator(".account-name-line strong").boundingBox())?.x);
  return panel;
}

export async function verifyPersonProject(link: Locator) {
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", /settings(?:\/projects|=projects).*[?&]project=/);
  await expect(link).toHaveCSS("text-decoration-line", "none");
  await expect(link).toHaveCSS("font-size", "13px");
  const role = link.locator("..").locator(".account-person-project-role");
  await expect(role).toBeVisible();
  await expect(role).toHaveCSS("font-size", "13px");
  await expect(role).toHaveCSS("font-weight", "400");
  const [nameBox, roleBox] = await Promise.all([link.boundingBox(), role.boundingBox()]);
  if (!nameBox || !roleBox) throw new Error("Missing project name or role");
  expect(roleBox.x).toBeGreaterThan(nameBox.x + nameBox.width);
  const color = await link.evaluate(node => getComputedStyle(node).color);
  await link.hover();
  await expect(link).not.toHaveCSS("color", color);
  await link.page().mouse.move(0, 100);
}

export async function verifyPersonAction(button: Locator) {
  await verifyCompactAccountControl(button);
  await expect(button).toHaveCSS("font-weight", "500");
  await expect(button.locator("svg")).toHaveCSS("width", "14px");
  await expect(button).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
}
