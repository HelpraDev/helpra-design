import { expect, test } from "@playwright/test";
import { gate } from "../e2e/startup-splash-helpers.js";

for (const failure of [false, true]) {
  test(`Fullscreen Landing ${failure ? "keeps the local fallback after Home fails" : "waits for the delayed Home"}`, async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Explore demo" }).click();
    const landing = page.locator('article[data-artboard-id="landing"]');
    await expect(landing.frameLocator("iframe").frameLocator(".landing-home").getByRole("heading", {
      name: "Recent", exact: true,
    })).toBeVisible();

    const homeRequested = gate();
    const releaseHome = gate();
    await page.route("**/sandbox.js", async route => {
      if (route.request().frame().url() !== "about:srcdoc") return route.continue();
      homeRequested.release();
      if (failure) await route.abort();
      else {
        await releaseHome.pending;
        await route.continue();
      }
    });
    try {
      await page.clock.install();
      const transport = await page.evaluateHandle(() => {
        const state = { loading: false };
        window.addEventListener("message", event => {
          const frame = document.querySelector<HTMLIFrameElement>(".fullscreen-play-frame iframe");
          if (event.source === frame?.contentWindow && event.origin === "null" && event.data?.type === "preview-loading")
            state.loading = true;
        });
        return state;
      });

      await landing.getByRole("button", { name: "Play artboard" }).click();
      await homeRequested.pending;
      const player = page.getByTestId("fullscreen-play-overlay");
      const preview = player.frameLocator("iframe");
      const loading = player.locator(".fullscreen-play-loading");
      await expect.poll(() => transport.evaluate(state => state.loading)).toBe(true);
      await page.clock.runFor(2600);
      await expect(loading).toBeVisible();
      await expect(preview.locator(".landing-hero h1")).toBeAttached();
      await expect(player.locator(".frame-empty")).toHaveCount(0);

      if (failure) {
        await page.clock.runFor(10_000);
        await expect(preview.getByRole("heading", { name: "Preview unavailable" })).toBeVisible();
        await expect(preview.locator("iframe.landing-home")).toHaveCount(0);
      } else {
        await preview.getByRole("button", { name: "Switch to light theme", includeHidden: true }).evaluate(control => {
          if (control instanceof HTMLButtonElement) control.click();
        });
        await expect(preview.locator("html")).toHaveAttribute("data-theme", "light");
        releaseHome.release();
        const hero = preview.frameLocator(".landing-home");
        await expect(hero.getByRole("heading", { name: "Recent", exact: true })).toBeVisible();
        await expect(hero.locator("html")).toHaveAttribute("data-theme", "light");
      }
      await expect(loading).toBeHidden();
      await expect(player.locator(".preview-host")).toHaveAttribute("data-preview-layer", "current");
      await expect(player.locator(".frame-empty")).toHaveCount(0);
      await transport.dispose();
    } finally {
      releaseHome.release();
      await page.unrouteAll({ behavior: "wait" });
    }
  });
}
