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

test.describe("Milestone 04C: Routing Studio, Chaos Playground & Privacy Lens", () => {
  test.beforeAll(async () => {
    simProc = spawn("node", ["scripts/sim-04c.mjs", "--serve"], {
      cwd: process.cwd(),
      stdio: "pipe",
    });
    await waitForUrl("http://127.0.0.1:3002/healthz");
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
        "5174",
        "--strictPort",
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, VEYRA_DATA_MODE: "live" },
        stdio: "pipe",
      },
    );
    await waitForUrl("http://127.0.0.1:5174/");
  });

  test.afterAll(() => {
    simProc?.kill();
    viteProc?.kill();
  });

  test("exercises Routing Studio, Chaos scenarios, Privacy Lens, responsive widths, and RBAC", async ({
    page,
  }) => {
    const base = "http://127.0.0.1:5174";
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/overview`, { waitUntil: "networkidle" });

    // Sign in as Support Owner (simulation persona)
    await page.getByRole("button", { name: "Support Owner" }).click();
    await page.waitForSelector("[data-testid='outcome-bucket-0']");

    // Phase 0 check: native HTML chart axis labels render >= 12px on mobile!
    await page.setViewportSize({ width: 390, height: 844 });
    const axisFontSize = await page.evaluate(() => {
      const el = document.querySelector("[class*='xAxis'] span");
      return el ? parseFloat(getComputedStyle(el).fontSize) : 0;
    });
    expect(axisFontSize).toBeGreaterThanOrEqual(12);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/04c-overview-390.png`, fullPage: true });

    // Desktop Routing Studio
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("link", { name: "Routes", exact: true }).click();
    await page.waitForSelector("text=refunds");
    await page.locator("a[href='/routes/support/default']").click();
    await page.waitForSelector("text=Why this provider?");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/04c-routing-studio-1440.png`, fullPage: true });

    // Preview cheapest -> review diff (without publishing yet)
    await page.getByLabel("Routing policy").selectOption("cheapest");
    await page.waitForSelector("text=groq:llama-fast-sim");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/04c-routing-preview-1440.png`, fullPage: true });
    await page.getByRole("button", { name: "Review & publish" }).click();
    await page.waitForSelector("[data-testid='publish-diff-panel']");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/04c-routing-diff-1440.png`, fullPage: true });
    await page.getByRole("button", { name: "Cancel" }).click();

    // Responsive checks on Routing Studio
    for (const [w, h, name] of [
      [1024, 768, "1024"],
      [390, 844, "390"],
      [375, 812, "375"],
      [320, 740, "320"],
    ] as const) {
      await page.setViewportSize({ width: w, height: h });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow, `horizontal overflow at ${w}px`).toBeLessThanOrEqual(1);
      if (name === "390" || name === "320" || name === "1024") {
        await page.screenshot({ path: `${SCREENSHOT_DIR}/04c-routing-${name}.png`, fullPage: true });
      }
    }

    // Chaos Playground: fallback, interrupted, and all unavailable
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("button", { name: "Test failure" }).click();
    await page.waitForSelector("text=Isolated simulation sandbox");

    await page.getByLabel("Failure scenario").selectOption("primary_unavailable");
    await page.getByRole("button", { name: "Run baseline vs fault" }).click();
    await page.waitForSelector("[data-testid='chaos-result']");
    await expect(page.locator("[data-testid='chaos-result']")).toContainText(/Fallback recovered/i);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/04c-chaos-fallback-1440.png`, fullPage: true });

    await page.getByLabel("Failure scenario").selectOption("stream_interrupted_after_content");
    await page.getByRole("button", { name: "Run baseline vs fault" }).click();
    await page.waitForSelector("text=no backup answer spliced");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/04c-chaos-interrupted-1440.png`, fullPage: true });

    await page.getByLabel("Failure scenario").selectOption("all_unavailable");
    await page.getByRole("button", { name: "Run baseline vs fault" }).click();
    await page.waitForSelector("text=All compatible providers failed");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/04c-chaos-outage-1440.png`, fullPage: true });

    // Privacy Lens + synthetic redaction demo
    await page.getByRole("button", { name: "Privacy" }).click();
    await page.waitForSelector("text=Masked fields (total)");
    await page.getByLabel("Built-in synthetic example").selectOption("devanagari-phone");
    await page.getByRole("button", { name: "Run redaction demo" }).click();
    await page.waitForSelector("[data-testid='redaction-demo-result']");
    await expect(page.locator("[data-testid='redaction-demo-result']")).toContainText("[REDACTED_PHONE]");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/04c-privacy-1440.png`, fullPage: true });

    // 200% zoom simulation on Privacy/Routing
    await page.setViewportSize({ width: 720, height: 450 });
    await page.screenshot({ path: `${SCREENSHOT_DIR}/04c-privacy-zoom200.png`, fullPage: true });

    // Aggregate viewer restricted state
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator("summary").filter({ hasText: "Support Owner" }).click();
    await page.getByRole("button", { name: /Finance Viewer/i }).click();
    await page.waitForSelector("text=Route access restricted");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/04c-restricted-1440.png`, fullPage: true });
  });
});
