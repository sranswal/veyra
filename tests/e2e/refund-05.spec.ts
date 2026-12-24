import { expect, test } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

const SCREENSHOT_DIR =
  "C:/Users/shubham/.gemini/antigravity/brain/cd36fff8-f8be-4567-ade2-daa6aaecbba4/screenshots";

let simProc: ChildProcess | null = null;
let viteProc: ChildProcess | null = null;

async function waitForUrl(url: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

test.describe("Milestone 05: Tomato Refund Resolution Agent & Sandbox", () => {
  test.beforeAll(async () => {
    simProc = spawn("node", ["scripts/sim-05.mjs", "--serve"], {
      cwd: process.cwd(),
      stdio: "pipe",
    });
    await waitForUrl("http://127.0.0.1:3003/healthz");
    viteProc = spawn(
      "node",
      [
        path.join("apps", "admin", "node_modules", "vite", "bin", "vite.js"),
        "apps/admin",
        "--mode",
        "live",
        "--host",
        "127.0.0.1",
        "--port",
        "5175",
        "--strictPort",
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, VEYRA_DATA_MODE: "live" },
        stdio: "pipe",
      },
    );
    await waitForUrl("http://127.0.0.1:5175/");
  });

  test.afterAll(() => {
    simProc?.kill();
    viteProc?.kill();
  });

  test("exercises fallback, explicit confirmation, verified receipt, duplicate, expired, mismatch, write failure, mobile, and 200% zoom", async ({
    page,
  }) => {
    const base = "http://127.0.0.1:5175";
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/sandbox`, { waitUntil: "networkidle" });
    await page.waitForSelector("[data-testid='selected-order-card']");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/05-sandbox-initial-1440.png`, fullPage: true });

    // 1. Primary outage fallback -> explicit confirmation card -> verified ₹349 receipt
    await page.getByLabel("Fail primary for this turn").check();
    await page.getByRole("button", { name: "Send message" }).click();
    await page.waitForSelector("[data-testid='refund-confirmation-card']");
    // Input cleared & failPrimary reset on submit!
    await expect(page.getByLabel("Customer message")).toHaveValue("");
    await expect(page.getByLabel("Fail primary for this turn")).not.toBeChecked();

    await page.getByRole("button", { name: /Confirm mock refund/ }).click();
    await page.waitForSelector("text=Refund verified");
    await expect(page.getByTestId("authoritative-receipt")).toContainText("₹349");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/05-sandbox-fallback-1440.png`, fullPage: true });

    // 2. Repeat request -> duplicate prevented, same receipt!
    await page.getByLabel("Customer message").fill("Please refund ORD-3490 again.");
    await page.getByRole("button", { name: "Send message" }).click();
    await page.waitForSelector("text=Already refunded");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/05-sandbox-duplicate-1440.png`, fullPage: true });

    // 3. Expired order -> transport ok, refund denied
    await page.getByLabel("Refund scenario").selectOption("expired_window");
    await page.getByRole("button", { name: "Send message" }).click();
    await page.waitForSelector("text=Not eligible");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/05-sandbox-expired-1440.png`, fullPage: true });

    // 4. False model confirmation suppressed
    await page.getByLabel("Refund scenario").selectOption("unauthorized_claim");
    await page.getByRole("button", { name: "Send message" }).click();
    await page.waitForSelector("text=Unverified claim blocked");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/05-sandbox-mismatch-1440.png`, fullPage: true });

    // 5. Failed receipt write after explicit confirm
    await page.getByLabel("Refund scenario").selectOption("receipt_write_failure");
    await page.getByRole("button", { name: "Send message" }).click();
    await page.waitForSelector("[data-testid='refund-confirmation-card']");
    await page.getByRole("button", { name: /Confirm mock refund/ }).click();
    await page.waitForSelector("text=Receipt save failed");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/05-sandbox-write-fail-1440.png`, fullPage: true });

    // Responsive mobile checks (390px, 375px, 320px) + 200% zoom
    for (const [w, h, snap] of [
      [1024, 768, null],
      [390, 844, "05-sandbox-mobile-390.png"],
      [375, 812, null],
      [320, 740, null],
    ] as const) {
      await page.setViewportSize({ width: w, height: h });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow, `horizontal overflow at ${w}px`).toBeLessThanOrEqual(1);
      if (snap) {
        await page.screenshot({ path: `${SCREENSHOT_DIR}/${snap}`, fullPage: false });
      }
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Inspect run" }).click();
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/05-sandbox-inspector-390.png`, fullPage: false });

    await page.setViewportSize({ width: 720, height: 450 });
    await page.screenshot({ path: `${SCREENSHOT_DIR}/05-sandbox-zoom200.png`, fullPage: true });
  });
});
