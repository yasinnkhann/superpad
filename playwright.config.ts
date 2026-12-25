import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

const e2eDbDir = fs.mkdtempSync(path.join(os.tmpdir(), "superpad-e2e-"));
const e2eDbPath = path.join(e2eDbDir, "e2e.db");
const systemChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const useSystemChrome = !process.env.CI && fs.existsSync(systemChrome);

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  use: {
    baseURL: "http://localhost:3123",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        ...(useSystemChrome ? { channel: "chrome" } : {}),
        permissions: ["clipboard-read", "clipboard-write"],
      },
    },
  ],
  webServer: {
    command: "npm run dev -- --port 3123",
    url: "http://localhost:3123",
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      ...process.env,
      SUPERPAD_DB_URL: `file:${e2eDbPath}`,
      ZEROPAD_DB_URL: `file:${e2eDbPath}`,
      TURSO_DATABASE_URL: "",
      TURSO_AUTH_TOKEN: "",
    },
  },
});
