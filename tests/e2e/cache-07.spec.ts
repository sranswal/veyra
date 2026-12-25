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

test.describe("Milestone 07: Semantic Cache & Cache Intelligence", () => {
  test.beforeAll(async () => {
    simProc = spawn("node", ["scripts/sim-07.mjs", "--serve"], {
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
        "5177",
        "--strictPort",
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, VEYRA_DATA_MODE: "live" },
        stdio: "pipe",
      },
    );
    await waitForUrl("http://127.0.0.1:5177/");
  });

  test.afterAll(() => {
    simProc?.kill();
    viteProc?.kill();
  });

  test("displays semantic cache policy in Routing Studio and verifies responsive widths", async ({
    page,
  }) => {
    const base = "http://127.0.0.1:5177";
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/`, { waitUntil: "networkidle" });
    await page.evaluate(async () => {
      await fetch("/api/auth/session/select", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personaId: "operator" }),
      });
    });
    await page.goto(`${base}/routes/support/faq`, { waitUntil: "networkidle" });
    await page.waitForSelector("text=Semantic cache policy (read-only FAQ)");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/07-cache-policy-1440.png`, fullPage: true });

    await page.getByRole("button", { name: "Invalidate route cache" }).click();
    await page.waitForSelector("text=Invalidated");

    for (const [w, h, snap] of [
      [1024, 768, null],
      [390, 844, "07-cache-policy-mobile-390.png"],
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
