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

test.describe("Milestone 06: Prompt Registry, Evaluation Studio & Safe Promotion", () => {
  test.beforeAll(async () => {
    simProc = spawn("node", ["scripts/sim-06.mjs", "--serve"], {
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
        "5176",
        "--strictPort",
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, VEYRA_DATA_MODE: "live" },
        stdio: "pipe",
      },
    );
    await waitForUrl("http://127.0.0.1:5176/");
  });

  test.afterAll(() => {
    simProc?.kill();
    viteProc?.kill();
  });

  test("exercises prompt registry, editor/diff, dataset, 80-cell eval, promotion, rollback, and mobile", async ({
    page,
  }) => {
    const base = "http://127.0.0.1:5176";
    await page.setViewportSize({ width: 1440, height: 900 });

    // Sign in as platform operator via simulation endpoint in browser context.
    await page.goto(`${base}/prompts`, { waitUntil: "networkidle" });
    await page.evaluate(async () => {
      await fetch("/api/auth/session/select", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personaId: "operator" }),
      });
    });
    await page.goto(`${base}/prompts`, { waitUntil: "networkidle" });
    await page.waitForSelector("text=refund-support");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/06-prompts-registry-1440.png`, fullPage: true });

    // Open prompt detail -> Editor & Diff -> publish v2
    await page.getByRole("link", { name: "refund-support" }).click();
    await page.waitForSelector("[data-testid='prompt-preview-box']");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/06-prompt-editor-diff-1440.png`, fullPage: true });
    await page.getByRole("button", { name: "Publish immutable v2" }).click();
    await page.waitForSelector("text=Published immutable version v2.");

    // Datasets tab
    await page.getByRole("tab", { name: "Datasets" }).click();
    await page.waitForSelector("text=Refund regression suite");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/06-dataset-editor-1440.png`, fullPage: true });

    // Evaluations tab -> run 80-cell eval
    await page.getByRole("tab", { name: "Evaluations" }).click();
    await page.waitForSelector("text=80 cells");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/06-eval-config-1440.png`, fullPage: true });
    await page.getByRole("button", { name: "Run 80-cell evaluation" }).click();

    await page.waitForURL(/\/evals\//);
    await page.waitForSelector("[data-testid='eval-matrix-table']");
    await page.waitForSelector("text=Ready to promote v2 in sandbox", { timeout: 20_000 });
    await page.screenshot({ path: `${SCREENSHOT_DIR}/06-eval-completed-1440.png`, fullPage: true });

    // Promote v2 in sandbox
    await page.getByRole("button", { name: /Promote v2 to sandbox/ }).click();
    await page.getByRole("button", { name: "Confirm promotion" }).click();
    await page.waitForSelector("text=Promoted v2 in sandbox");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/06-eval-promoted-1440.png`, fullPage: true });

    // Navigate back & roll back to v1
    await page.getByRole("link", { name: "← refund-support" }).click();
    await page.waitForSelector("text=Roll back to v1");
    await page.getByRole("button", { name: "Roll back to v1" }).click();
    await page.getByRole("button", { name: "Confirm rollback" }).click();
    await page.waitForSelector("text=Rolled back active pointer to v1.");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/06-prompt-rollback-1440.png`, fullPage: true });

    // Mobile & 320px overflow check
    for (const [w, h, snap] of [
      [1024, 768, null],
      [390, 844, "06-prompts-mobile-390.png"],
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
  });
});
