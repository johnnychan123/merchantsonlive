import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { chromium, type Browser, type Page } from "@playwright/test";

const PROBE_URL = process.env.PROBE_URL || "http://127.0.0.1:5173/";
const UUID_V4_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/;

async function waitForStatusText(
  page: Page,
  expectedText: string,
  timeoutMs = 10_000,
): Promise<string> {
  await page.waitForFunction(
    (text: string) => {
      const el = document.querySelector('[role="status"]');
      return Boolean(el?.textContent?.includes(text));
    },
    expectedText,
    { timeout: timeoutMs },
  );
  return (await page.getByRole("status").textContent()) ?? "";
}

describe("前後端互通檢查頁（US1）", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    if (browser) {
      await browser.close();
    }
  });

  test("真實互通：初始狀態、首次可用、再次重試取得新識別，不顯示業務開發許可", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(PROBE_URL);

      const statusRegion = page.getByRole("status");
      expect(await statusRegion.isVisible()).toBe(true);
      expect(await statusRegion.getAttribute("aria-live")).toBe("polite");
      expect(await page.getByRole("button", { name: "檢查" }).isVisible()).toBe(
        true,
      );
      expect(await page.locator("body").textContent()).not.toContain(
        "可開始業務開發",
      );

      await page.getByRole("button", { name: "檢查" }).click();
      await waitForStatusText(page, "前後端互通：可用");

      const firstIdText =
        (await page.getByTestId("probe-check-id").textContent()) ?? "";
      const firstMatch = firstIdText.match(UUID_V4_RE);
      expect(firstMatch).not.toBeNull();
      const firstId = firstMatch![0];

      await page.getByRole("button", { name: /檢查|重試/ }).click();
      await page.waitForFunction(
        (prevId: string) => {
          const idEl = document.querySelector('[data-testid="probe-check-id"]');
          const statusEl = document.querySelector('[role="status"]');
          return (
            Boolean(statusEl?.textContent?.includes("前後端互通：可用")) &&
            Boolean(idEl?.textContent) &&
            idEl!.textContent !== prevId
          );
        },
        firstId,
        { timeout: 10_000 },
      );

      const secondIdText =
        (await page.getByTestId("probe-check-id").textContent()) ?? "";
      const secondMatch = secondIdText.match(UUID_V4_RE);
      expect(secondMatch).not.toBeNull();
      expect(secondMatch![0]).not.toBe(firstId);
      expect(await page.locator("body").textContent()).not.toContain(
        "可開始業務開發",
      );
    } finally {
      await context.close();
    }
  }, 30_000);

  test("受控時鐘與終態：等待、9,999/10,000 毫秒邊界、晚到回覆、識別不符與各終態原頁重試", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.clock.install();
      await page.goto(PROBE_URL);
      const statusRegion = page.getByRole("status");

      // 1. 9,999ms still pending -> 10,000ms timeout -> late 200 ignored
      let releaseDelayed!: () => void;
      let delayedCheckId = "";
      await page.route("**/api/dev/probe*", async (route) => {
        const url = new URL(route.request().url());
        delayedCheckId = url.searchParams.get("checkId") ?? "";
        await new Promise<void>((resolve) => {
          releaseDelayed = resolve;
        });
        await route.fulfill({
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
          },
          body: JSON.stringify({ checkId: delayedCheckId, status: "available" }),
        });
      });

      const browserNow = await page.evaluate(() => Date.now());
      await page.clock.pauseAt(browserNow + 100);
      await page.getByRole("button", { name: /檢查|重試/ }).click();
      await waitForStatusText(page, "檢查中");

      await page.clock.runFor(9999);
      expect(await statusRegion.textContent()).toContain("檢查中");

      await page.clock.runFor(1);
      await waitForStatusText(page, "逾時");

      // Late response arrives after timeout -> must NOT change state to available
      releaseDelayed();
      await page.clock.runFor(50);
      const afterLateText = (await statusRegion.textContent()) ?? "";
      expect(afterLateText).toContain("逾時");
      expect(afterLateText).not.toContain("前後端互通：可用");
      await page.unroute("**/api/dev/probe*");
      await page.clock.resume();

      // 2. unavailable terminal state
      await page.route("**/api/dev/probe*", async (route) => {
        const url = new URL(route.request().url());
        const id = url.searchParams.get("checkId") ?? "";
        await route.fulfill({
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
          },
          body: JSON.stringify({ checkId: id, status: "unavailable" }),
        });
      });
      await page.getByRole("button", { name: /檢查|重試/ }).click();
      await waitForStatusText(page, "前後端互通：不可用");
      await page.unroute("**/api/dev/probe*");

      // 3. offline (502) terminal state
      await page.route("**/api/dev/probe*", async (route) => {
        await route.fulfill({ status: 502, body: "Bad Gateway" });
      });
      await page.getByRole("button", { name: /檢查|重試/ }).click();
      await waitForStatusText(page, "連線失敗");
      await page.unroute("**/api/dev/probe*");

      // 4. invalid (mismatched checkId) terminal state
      await page.route("**/api/dev/probe*", async (route) => {
        await route.fulfill({
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
          },
          body: JSON.stringify({
            checkId: "00000000-0000-4000-8000-000000000000",
            status: "available",
          }),
        });
      });
      await page.getByRole("button", { name: /檢查|重試/ }).click();
      await waitForStatusText(page, "回覆無效");
      await page.unroute("**/api/dev/probe*");

      // 5. Same-page retry succeeds after all failure states
      await page.route("**/api/dev/probe*", async (route) => {
        const url = new URL(route.request().url());
        const id = url.searchParams.get("checkId") ?? "";
        await route.fulfill({
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
          },
          body: JSON.stringify({ checkId: id, status: "available" }),
        });
      });
      await page.getByRole("button", { name: /檢查|重試/ }).click();
      await waitForStatusText(page, "前後端互通：可用");
      await page.unroute("**/api/dev/probe*");
    } finally {
      await context.close();
    }
  }, 30_000);
});
