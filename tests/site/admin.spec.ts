import { expectCompactPopup } from "../fixtures/compact-popup-shadows.js";
import { expect, test, type FrameLocator, type Page } from "@playwright/test";
import { join } from "node:path";
import { verifyCandidateRow, verifyCompactAccountControl } from "../fixtures/external-account-browser.js";
import { openPersonProjects, peopleCopy, verifyPersonAction, verifyPersonProject } from "../ui/people-projects-browser.js";
import { memberCountStyle, verifyProjectAccessLayout } from "../ui/project-access-browser.js";
import { captureReview } from "../ui/review-screenshots.js";

test.describe.configure({ mode: "parallel" });

const labels = {
  en: {
    explore: "Explore demo", review: "Review", approve: "Approve", home: "Home", navigator: "Canvas & page",
    admin: "Admin", zoom: "Zoom", fit: "Fit screen", settings: "Settings", profile: "Profile", name: "Name",
    people: "People", directory: "People and invitations", projects: "Project access", integrations: "Git & Email",
    tokens: "Access tokens", roles: "Roles & Permissions", newRole: "New role", roleName: "Role name",
    createRole: "Create role", save: "Save", role: "Role", deleteRole: "Delete role", delete: "Remove",
    invite: "Invite", email: "Email · optional", inviteReady: "Invitation ready", add: "Add", addMember: "Add a member",
    clearRole: "Restore assigned role", createToken: "Create token", token: "New personal access token",
    signIn: "Sign in to Helpra Design", smtpSender: "Sender", addGitProfile: "Add profile", branch: "Branch",
  },
  ru: {
    explore: "Перейти к демо", review: "На одобрение", approve: "Одобрить", home: "Главная", navigator: "Холст и страница",
    admin: "Админка", zoom: "Масштаб", fit: "По экрану", settings: "Настройки", profile: "Профиль", name: "Имя",
    people: "Сотрудники", directory: "Сотрудники и приглашения", projects: "Доступ к проектам", integrations: "Git и почта",
    tokens: "Токены доступа", roles: "Роли и права", newRole: "Новая роль", roleName: "Название",
    createRole: "Создать роль", save: "Сохранить", role: "Роль", deleteRole: "Удалить роль", delete: "Удалить",
    invite: "Пригласить", email: "Email · необязательно", inviteReady: "Приглашение готово", add: "Добавить", addMember: "Добавить сотрудника",
    clearRole: "Вернуть назначенную роль", createToken: "Создать токен", token: "Новый персональный токен",
    signIn: "Вход в Helpra Design", smtpSender: "Отправитель", addGitProfile: "Добавить профиль", branch: "Ветка",
  },
} as const;

type Labels = (typeof labels)[keyof typeof labels];
const tourIds = ["landing", "home", "design-system", "sketch"];
const adminSections = {
  login: "signIn", people: "directory", projects: "projects", integrations: "integrations",
  profile: "profile", tokens: "tokens", roles: "roles",
} as const;
const demoProfile = { name: "Helpra", email: "example@helpra.app", initial: "H" };
const editedName = "Demo Editor";
const clientEmail = "client@helpra.app";
const smtpSender = "demo-mail@helpra.app";
const newRole = "Demo facilitator";
const inviteEmail = "reviewer@example.com";
const tokenName = "Demo Studio";

function watchStaticSite(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
  page.on("requestfailed", request => {
    if (request.failure()?.errorText !== "net::ERR_ABORTED") errors.push(`Failed request ${request.url()}`);
  });
  page.on("request", request => {
    if (["fetch", "xhr", "eventsource", "websocket"].includes(request.resourceType())) errors.push(`Unexpected API request ${request.url()}`);
  });
  return errors;
}

function screenshot(page: Page, name: string): Promise<unknown> {
  const directory = process.env.HELPRA_SITE_CAPTURE_DIR;
  return directory ? page.screenshot({ path: join(directory, name + ".png"), animations: "disabled" }) : Promise.resolve();
}

async function verifyTour(page: Page, copy: Labels) {
  await page.getByRole("button", { name: copy.explore, exact: true }).click();
  await expect(page.locator(".workspace")).toHaveAttribute("data-artboard-count", "4");
  await page.locator(".app-header").getByRole("button", { name: copy.review, exact: true }).click();
  const review = page.locator(".approvals-panel");
  for (const [index, id] of tourIds.entries()) {
    await expect(review.getByTestId("approvals-queue-position")).toHaveText(`1 / ${tourIds.length - index}`);
    const board = page.locator(`article[data-artboard-id="${id}"]`);
    await expect(board).toHaveClass(/\bactive\b/);
    await expect(board).toHaveAttribute("data-preview-status", "live");
    await review.getByRole("button", { name: copy.approve, exact: true }).click();
  }
  await expect(review.getByTestId("approvals-queue-position")).toHaveText("0 / 0");
  await page.locator(".app-header").getByRole("button", { name: copy.review, exact: true }).click();
}

async function verifyDemoProfile(surface: Page | FrameLocator, copy: Labels) {
  await expect(surface.getByRole("textbox", { name: copy.name, exact: true })).toHaveValue(demoProfile.name);
  await expect(surface.getByRole("textbox", { name: "Email", exact: true })).toHaveValue(demoProfile.email);
  await expect(surface.locator(".account-portrait")).toHaveText(demoProfile.initial);
}

async function verifyAdminArtboards(page: Page, copy: Labels, capture: string) {
  const navigator = page.getByRole("button", { name: copy.navigator, exact: true });
  await navigator.click();
  const panel = page.getByTestId("canvas-nav-panel");
  await panel.getByRole("button", { name: copy.admin, exact: true }).click();
  await expect(panel.getByRole("button", { name: copy.admin, exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".workspace")).toHaveAttribute("data-artboard-count", "14");
  await navigator.click();
  await page.getByRole("button", { name: copy.zoom, exact: true }).click();
  await page.getByRole("button", { name: copy.fit, exact: true }).click();
  await expect(page.locator('article[data-preview-status="live"]')).toHaveCount(14);
  for (const [section, heading] of Object.entries(adminSections)) {
    for (const theme of ["dark", "light"]) {
      const frame = page.locator(`article[data-artboard-id="admin-${section}-${theme}"]`).frameLocator("iframe");
      const title = frame.getByRole("heading", { name: copy[heading], level: 1, exact: true });
      await expect(title).toBeVisible();
      await expect(frame.locator("html")).toHaveAttribute("data-theme", theme);
      expect(await title.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].some(font => font.family === "Inter" && font.status === "loaded") &&
          [...document.images].every(image => image.complete && image.naturalWidth > 0);
      }), `Assets for ${section} ${theme}`).toBe(true);
      if (section === "login") {
        await expect(frame.getByRole("textbox", { name: "Email", exact: true })).toHaveAttribute("placeholder", demoProfile.email);
      }
      if (section === "profile") await verifyDemoProfile(frame, copy);
      if (section === "people") {
        await verifyCompactAccountControl(frame.getByRole("button", { name: copy.invite, exact: true }));
        const admin = frame.locator(".account-person-row").filter({ hasText: demoProfile.email });
        await expect(admin.getByText(demoProfile.name, { exact: true })).toBeVisible();
        await expect(admin.locator(".account-avatar")).toHaveText(demoProfile.initial);
        await expect(frame.getByText("guest@helpra.app", { exact: true })).toBeVisible();
      }
      if (section === "projects") {
        await verifyCompactAccountControl(frame.getByRole("combobox", { name: copy.branch, exact: true }));
        await verifyCompactAccountControl(frame.getByRole("button", { name: copy.add, exact: true }));
        await expect(frame.getByText("designer@helpra.app", { exact: true })).toBeVisible();
        await expect(frame.getByText("developer@helpra.app", { exact: true })).toBeVisible();
      }
      if (section === "integrations") {
        await verifyCompactAccountControl(frame.getByRole("button", { name: copy.addGitProfile, exact: true }));
        await expect(frame.getByRole("textbox", { name: copy.smtpSender, exact: true })).toHaveValue(smtpSender);
      }
      if (section === "tokens") await verifyCompactAccountControl(frame.getByRole("button", { name: copy.createToken, exact: true }));
      if (section === "roles") await verifyCompactAccountControl(frame.getByRole("button", { name: copy.newRole, exact: true }));
    }
  }
  await screenshot(page, `canvas-admin-${capture}`);
}

function settingsLink(page: Page, name: string) {
  return page.locator(".account-nav-items").getByRole("link", { name, exact: true });
}

async function createRole(page: Page, copy: Labels, capture: string) {
  await settingsLink(page, copy.roles).click();
  await page.getByRole("button", { name: copy.newRole, exact: true }).click();
  const editor = page.locator(".account-role-editor");
  const switches = editor.getByRole("switch");
  await expect(switches).toHaveCount(7);
  const name = editor.getByRole("textbox", { name: copy.roleName, exact: true });
  await name.fill("Demo reviewer");
  await switches.first().click();
  await editor.getByRole("button", { name: copy.createRole, exact: true }).click();
  await expect(editor.getByRole("heading", { name: "Demo reviewer", exact: true })).toBeVisible();
  await name.fill(newRole);
  await switches.nth(1).click();
  await editor.getByRole("button", { name: copy.save, exact: true }).click();
  await expect(editor.getByRole("heading", { name: newRole, exact: true })).toBeVisible();
  await expect(editor.getByRole("switch", { checked: true })).toHaveCount(2);
  await page.locator(".account-main").evaluate(element => { element.scrollTop = 0; });
  await expect(page.getByRole("heading", { name: copy.roles, level: 1, exact: true })).toBeInViewport();
  await screenshot(page, `settings-roles-${capture}`);
}

async function createInvitation(page: Page, copy: Labels, capture: string) {
  await settingsLink(page, copy.people).click();
  const russian = copy.people === labels.ru.people;
  for (const name of russian ? ["Команда дизайна", "Команда разработки", "Команда клиента"]
    : ["Design team", "Development team", "Client team"]) {
    await expect(page.locator(".account-person-row").getByText(name, { exact: true })).toBeVisible();
  }
  const admin = page.locator(".account-person-row").filter({ hasText: demoProfile.email });
  await expect(admin.getByText(editedName, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: copy.invite, exact: true }).click();
  const form = page.locator(".account-invite-form");
  await form.getByRole("textbox", { name: copy.email, exact: true }).fill(inviteEmail);
  await form.getByRole("button", { name: copy.add, exact: true }).click();
  await expect(page.getByRole("heading", { name: copy.inviteReady, exact: true })).toBeVisible();
  await expect(page.locator(".account-link-result input").last()).toHaveValue(/^https:\/\/example\.com\/invite#demo-/);
  await screenshot(page, `settings-people-${capture}`);
}

async function addMember(page: Page, copy: Labels, capture: string) {
  const projects = page.locator(".account-projects");
  await projects.getByRole("button", { name: copy.add, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: copy.addMember, exact: true });
  const candidate = dialog.getByRole("radio", { name: copy.people === labels.ru.people ? /Команда клиента/ : /Client team/ });
  await verifyCandidateRow(candidate);
  await candidate.check();
  await dialog.getByRole("button", { name: copy.add, exact: true }).click();
  const member = projects.locator(".account-member-row").filter({ hasText: clientEmail });
  await expect(member).toContainText(copy.people === labels.ru.people ? "Команда клиента" : "Client team");
  const role = member.getByRole("combobox", { name: copy.role, exact: true });
  await role.click();
  await page.getByRole("option", { name: newRole, exact: true }).click();
  await expect(role).toHaveText(newRole);
  await expect(projects.getByRole("img")).toHaveText("3");
  await screenshot(page, `settings-projects-${capture}`);
}

async function verifySettings(page: Page, copy: Labels, capture: string) {
  await page.locator(".app-header").getByRole("button", { name: copy.home, exact: true }).click();
  const profile = page.getByTestId("home-account-trigger");
  const memberCount = page.locator(".project-member-count");
  await expect(memberCount).toHaveText("2");
  await expect(profile).toContainText(demoProfile.name);
  await expect(profile).toContainText(demoProfile.email);
  await expect(profile.locator(".account-avatar")).toHaveText(demoProfile.initial);
  await screenshot(page, `home-${capture}`);
  await profile.click();
  await page.getByRole("link", { name: copy.settings, exact: true }).click();
  await expect(page.getByRole("heading", { name: copy.profile, level: 1, exact: true })).toBeVisible();
  await verifyDemoProfile(page, copy);
  const profileName = page.getByRole("textbox", { name: copy.name, exact: true });
  await profileName.fill(editedName);
  await page.getByRole("button", { name: copy.save, exact: true }).click();
  await expect(profileName).toHaveValue(editedName);

  await settingsLink(page, copy.integrations).click();
  await expect(page.getByRole("heading", { name: copy.integrations, level: 1, exact: true })).toBeVisible();
  await expect(page.getByText("Demo Git", { exact: true })).toBeVisible();
  await expect(page.getByRole("switch")).toHaveCount(1);
  await createInvitation(page, copy, capture);
  await settingsLink(page, copy.tokens).click();
  await page.getByRole("button", { name: copy.createToken, exact: true }).click();
  const tokenDialog = page.getByRole("dialog", { name: copy.createToken, exact: true });
  await tokenDialog.locator('input[name="label"]').fill(tokenName);
  await expect(tokenDialog.locator('input[type="password"]')).toHaveCount(0);
  await tokenDialog.getByRole("button", { name: copy.createToken, exact: true }).click();
  await expect(page.getByRole("textbox", { name: copy.token, exact: true })).toHaveValue(/^hd_demo_[\da-f-]+$/);
  await expect(page.getByRole("row", { name: new RegExp(tokenName) })).toHaveCount(1);
  await createRole(page, copy, capture);
  await settingsLink(page, copy.projects).click();
  await addMember(page, copy, capture);

  const home = page.locator(".account-home-link");
  await home.click();
  await expect(profile.getByText(editedName, { exact: true })).toBeVisible();
  await expect(memberCount).toHaveText("3");
  await memberCount.click();
  await expect(page).toHaveURL(/settings=projects&project=/);
  const assigned = page.locator(".account-member-row").filter({ hasText: clientEmail })
    .getByRole("combobox", { name: copy.role, exact: true });
  await expect(assigned).toHaveText(newRole);
  await assigned.click();
  await page.getByRole("option", { name: copy.clearRole, exact: true }).click();
  await expect(assigned).not.toHaveText(newRole);
  await settingsLink(page, copy.roles).click();
  const roleRow = page.locator(".account-roles-list").getByRole("button", { name: new RegExp(newRole) });
  await roleRow.click();
  await page.getByRole("button", { name: copy.deleteRole, exact: true }).click();
  await page.getByRole("dialog", { name: copy.deleteRole, exact: true }).getByRole("button", { name: copy.delete, exact: true }).click();
  await expect(roleRow).toHaveCount(0);
  await settingsLink(page, copy.people).click();
  await expect(page.locator(".account-invitations").getByText(inviteEmail, { exact: true })).toBeVisible();
  await settingsLink(page, copy.tokens).click();
  await expect(page.getByRole("row", { name: new RegExp(tokenName) })).toHaveCount(1);
  await home.click();
  await page.locator(".recent-card").filter({ has: page.locator(".recent-thumb-canvas") }).click();
  await expect(page.locator(".workspace")).toBeVisible();
  await page.locator(".app-header").getByRole("button", { name: copy.home, exact: true }).click();
  await expect(memberCount).toHaveText("3");
  await page.reload();
  await expect(memberCount).toHaveText("2");
  await expect(profile.getByText(demoProfile.name, { exact: true })).toBeVisible();
  await expect(profile).toContainText(demoProfile.email);
}

for (const [width, height] of [[1440, 960], [1280, 800]] as const) {
  for (const theme of ["dark", "light"] as const) {
    for (const language of ["ru", "en"] as const) {
      test(`public admin and tour at ${width}×${height}, ${theme}, ${language}`, async ({ page }) => {
        test.setTimeout(90_000);
        const errors = watchStaticSite(page);
        await page.setViewportSize({ width, height });
        await page.addInitScript(({ theme, language }) => {
          if (window.parent !== window) return;
          localStorage.setItem("helpra-design-ui-theme", theme);
          localStorage.setItem("helpra.ui.language", language);
        }, { theme, language });
        await page.goto("/");
        const copy = labels[language];
        const capture = `${width}x${height}-${theme}-${language}`;
        await verifyTour(page, copy);
        await verifyAdminArtboards(page, copy, capture);
        await verifySettings(page, copy, capture);
        expect(errors).toEqual([]);
      });
    }
  }
}

test("A03 and A04 demo use compact controls and preserve the project hierarchy", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto("/?view=home");
  for (const theme of ["dark", "light"]) {
    for (const language of ["ru", "en"] as const) {
      await page.evaluate(({ theme, language }) => {
        localStorage.setItem("helpra-design-ui-theme", theme);
        localStorage.setItem("helpra.ui.language", language);
      }, { theme, language });
      await page.goto("/?view=home");
      const homeCount = page.locator(".project-member-count .project-member-count-value");
      await expect(homeCount).toHaveText("2");
      const style = await memberCountStyle(homeCount);
      await page.goto("/?view=home&settings=people");
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const invite = page.getByRole("button", { name: labels[language].invite, exact: true });
      await verifyCompactAccountControl(invite);
      await expect(invite).toBeEnabled();
      const copy = peopleCopy[language];
      const owner = page.locator(".account-employee-list .account-list-item").filter({ hasText: demoProfile.email });
      const ownerPanel = await openPersonProjects(owner, language);
      await expect(owner.getByRole("button", { name: copy.remove, exact: true })).toHaveCount(0);
      await expect(ownerPanel.getByRole("button")).toHaveCount(0);
      await verifyPersonProject(ownerPanel.getByRole("link", { name: "Helpra Design", exact: true }));
      await captureReview(page, info, `a03-sandbox-${theme}-${language}.png`);
      const member = page.locator(".account-employee-list .account-list-item").filter({ hasText: clientEmail });
      const memberPanel = await openPersonProjects(member, language);
      await expect(ownerPanel).toHaveCount(0);
      await expect(memberPanel.getByText(copy.empty, { exact: true })).toBeVisible();
      await verifyPersonAction(memberPanel.getByRole("button", { name: copy.role, exact: true }));
      await captureReview(page, info, `a03-sandbox-empty-${theme}-${language}.png`);
      await page.goto("/?view=home&settings=projects");
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(page.locator("html")).toHaveAttribute("lang", language);
      await verifyProjectAccessLayout(page, style);
      await expect(page.locator(".account-project-row").getByRole("img")).toHaveText("2");
      await captureReview(page, info, `a04-sandbox-${theme}-${language}.png`);
    }
  }
});

for (const theme of ["dark", "light"] as const) {
  test(`uses one account dialog surface for the Git profile form in ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript(value => localStorage.setItem("helpra-design-ui-theme", value), theme);
    await page.goto("/?view=home&settings=integrations");
    await page.getByRole("button", { name: "Add profile", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add Git profile", exact: true });
    await expectCompactPopup(dialog, theme, "modal");
    const surface = await dialog.evaluate(node => getComputedStyle(node).backgroundColor);
    await expect(dialog.locator(".helpra-modal__header")).toHaveCSS("background-color", surface);
    await expect(dialog.getByRole("textbox", { name: "Profile name" })).not.toHaveCSS("background-color", surface);
    const expected = theme === "dark" ? [37, 37, 37] : [252, 251, 249];
    const rgb = await dialog.evaluate(node => {
      const canvas = document.createElement("canvas").getContext("2d");
      if (!canvas) throw new Error("Missing Canvas context");
      canvas.fillStyle = getComputedStyle(node).backgroundColor;
      canvas.fillRect(0, 0, 1, 1);
      return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
    });
    expect(rgb).toEqual(expected);
    await captureReview(dialog, info, `add-git-profile-sandbox-${theme}.png`);
  });
}

test("opens and navigates static settings, changes preferences, and uses browser history", async ({ page }) => {
  const errors = watchStaticSite(page);
  await page.goto("/?view=home&settings=profile");
  const settings = page.locator(".account-topbar");
  const menu = settings.getByRole("button", { name: "Account settings", exact: true });
  await menu.click();
  await settings.getByRole("button", { name: "Switch to light theme", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await menu.click();
  await settings.getByRole("button", { name: "Русский", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Профиль", level: 1, exact: true })).toBeVisible();
  await settingsLink(page, "Роли и права").click();
  await expect(page.getByRole("heading", { name: "Роли и права", level: 1, exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Профиль", level: 1, exact: true })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole("heading", { name: "Роли и права", level: 1, exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test("edits demo Git and tests invitation mail inside the static site", async ({ page }) => {
  const errors = watchStaticSite(page);
  await page.goto("/?view=home&settings=integrations");
  await page.getByRole("button", { name: "Add profile", exact: true }).click();
  const git = page.getByRole("dialog", { name: "Add Git profile", exact: true });
  await git.getByRole("textbox", { name: "Profile name", exact: true }).fill("Demo repository");
  await git.getByRole("button", { name: "Verify and save", exact: true }).click();
  await expect(page.getByText("Demo repository", { exact: true })).toBeVisible();

  const mail = page.locator(".smtp-settings");
  await expect(mail.getByRole("textbox", { name: labels.en.smtpSender, exact: true })).toHaveValue(smtpSender);
  await mail.getByRole("switch", { name: "Enable invitation email", exact: true }).click();
  await mail.getByRole("button", { name: "Send test email", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Send test email", exact: true });
  await dialog.getByRole("textbox", { name: "Recipient email", exact: true }).fill("mail-test@example.com");
  await dialog.getByRole("button", { name: "Send", exact: true }).click();
  await expect(mail.getByText("Demo check completed.", { exact: true })).toBeVisible();
  await mail.getByRole("button", { name: "Save", exact: true }).click();
  await settingsLink(page, "Profile").click();
  await settingsLink(page, "Git & Email").click();
  await expect(page.getByText("Demo repository", { exact: true })).toBeVisible();
  await expect(mail.getByRole("switch")).toBeChecked();
  expect(errors).toEqual([]);
});
