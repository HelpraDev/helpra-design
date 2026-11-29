import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
const artifacts =
  process.env.HELPRA_UI_ARTIFACT_DIR ??
  fileURLToPath(new URL("./results/", import.meta.url));

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  outputDir: join(artifacts, "browser-results"),
  reporter: [
    ["list"],
    [
      "json",
      {
        outputFile: join(artifacts, "browser-report.json"),
      },
    ],
  ],
  use: {
    browserName: "chromium",
    headless: true,
    viewport: { width: 1440, height: 1000 },
    trace: "off",
    screenshot: "only-on-failure",
  },
});
