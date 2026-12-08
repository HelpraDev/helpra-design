import { expect, test } from "@playwright/test";
import { expectSelectionAligned, expectSelectionMotion } from "../fixtures/selection-motion.js";

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`Quickstart aligns its shared tab indicator with motion ${reducedMotion}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await page.goto("/landing.html");
    await page.locator(".landing-header").getByRole("link", { name: "Quickstart" }).click();
    const tabs = page.getByRole("tablist");
    const selection = await tabs.evaluateHandle(track => {
      function count() {
        return track.querySelectorAll(".sliding-pill:not([hidden]), .helpra-selection-motion").length;
      }
      let maxIndicators = count();
      const observer = new MutationObserver(() => { maxIndicators = Math.max(maxIndicators, count()); });
      observer.observe(track, { subtree: true, childList: true, attributes: true });
      return { stop: () => { observer.disconnect(); return maxIndicators; } };
    });
    const selectServer = () => tabs.getByRole("tab", { name: "Self-hosted" }).click();
    if (reducedMotion === "reduce") {
      await selectServer();
      await expectSelectionAligned(tabs);
      expect(await tabs.locator(".sliding-pill").evaluate(pill => pill.getAnimations().length)).toBe(0);
      expect(await page.locator(".landing-quickstart .motion-tab-content")
        .evaluate(panel => panel.getAnimations().length)).toBe(0);
    } else {
      await expectSelectionMotion(tabs, selectServer);
    }
    expect(await selection.evaluate(({ stop }) => stop())).toBe(1);
    await selection.dispose();
    await expect(tabs.locator(".sliding-pill")).toBeVisible();
    await expect(tabs.getByRole("tab", { selected: true })).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const link = page.getByRole("tabpanel").getByRole("link", { name: "View on GitHub" });
    await expect(link).toHaveAttribute("href", "https://github.com/HelpraDev/helpra-design");
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    await expect(link).not.toHaveClass(/(?:^| )button(?: |$)/);
    await tabs.getByRole("tab", { name: "Self-hosted" }).press("ArrowLeft");
    await expect(tabs.getByRole("tab", { name: "Local" })).toHaveAttribute("aria-selected", "true");
  });
}

test("only the latest clipboard result can trigger feedback and unmount cancels it", async ({ page }) => {
  await page.goto("/landing.html");
  await page.locator(".landing-header").getByRole("link", { name: "Quickstart" }).click();
  const clipboard = await page.evaluateHandle(() => {
    const writes: { resolve: () => void; reject: () => void }[] = [];
    const counters = { timers: 0, fallbacks: 0 };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: () => new Promise<void>((resolve, reject) => writes.push({ resolve, reject: () => reject(new Error("Test clipboard denial")) })),
    } });
    document.execCommand = () => {
      counters.fallbacks += 1;
      return true;
    };
    window.setTimeout = new Proxy(window.setTimeout, {
      apply(target, receiver, args) {
        if (args[1] === 2000) counters.timers += 1;
        return Reflect.apply(target, receiver, args);
      },
    });
    return { writes, counters };
  });

  const copy = page.getByRole("button", { name: "Copy", exact: true });
  await copy.click();
  await copy.click();
  await expect.poll(() => clipboard.evaluate(({ writes }) => writes.length)).toBe(2);
  await clipboard.evaluate(({ writes }) => writes[1]?.resolve());
  await expect(page.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  await clipboard.evaluate(({ writes }) => writes[0]?.reject());
  expect(await clipboard.evaluate(({ counters }) => counters)).toEqual({ timers: 1, fallbacks: 0 });

  await page.getByRole("button", { name: "Copied", exact: true }).click();
  await expect(copy).toBeVisible();
  await page.getByRole("tab", { name: "Self-hosted" }).click();
  await expect(copy).toHaveCount(0);
  await clipboard.evaluate(({ writes }) => writes[2]?.resolve());
  expect(await clipboard.evaluate(({ counters }) => counters)).toEqual({ timers: 1, fallbacks: 0 });
  await page.getByRole("tab", { name: "Local" }).click();
  await expect(copy).toBeVisible();
  await clipboard.dispose();
});
