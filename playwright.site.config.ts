import { defineConfig } from "@playwright/test";

const port = process.env.HELPRA_SITE_TEST_PORT ?? "4177";
const url = "http://127.0.0.1:" + port;

export default defineConfig({
  testDir: "./tests/site",
  outputDir: "./test-results/site",
  use: { baseURL: url, viewport: { width: 1440, height: 1000 } },
  webServer: {
    command: `python3 -m http.server ${Number(new URL(url).port)} --bind 127.0.0.1 --directory dist/site`,
    url,
  },
});
