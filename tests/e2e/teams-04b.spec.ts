import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { expect, test } from "@playwright/test";

const SCREENSHOT_DIR =
  "C:\\Users\\shubham\\.gemini\\antigravity\\brain\\cd36fff8-f8be-4567-ade2-daa6aaecbba4\\screenshots";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

function startProxy(distDir: string, apiTarget: string): Promise<{ server: Server; url: string }> {
  return new Promise((resolvePromise) => {
    const server = createServer((req, res) => {
      const reqUrl = req.url ?? "/";
      if (reqUrl.startsWith("/api/")) {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
          const headers: Record<string, string> = {};
          if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
          if (req.headers.cookie) headers.cookie = req.headers.cookie;
          if (req.headers.accept) headers.accept = req.headers.accept;
          const upstream = await fetch(`${apiTarget}${reqUrl}`, {
            method: req.method ?? "GET",
            headers,
            ...(body && req.method !== "GET" && req.method !== "HEAD" ? { body } : {}),
          });
          const outHeaders: Record<string, string> = {};
          upstream.headers.forEach((v, k) => {
            if (k.toLowerCase() === "set-cookie") outHeaders["set-cookie"] = v;
            else if (k.toLowerCase() === "content-type") outHeaders["content-type"] = v;
          });
          res.writeHead(upstream.status, outHeaders);
          res.end(Buffer.from(await upstream.arrayBuffer()));
        })().catch(() => {
          res.writeHead(502);
          res.end("proxy_error");
        });
        return;
      }
      const cleanPath = reqUrl.split("?")[0] ?? "/";
      let filePath = join(distDir, cleanPath === "/" ? "index.html" : cleanPath);
      if (!existsSync(filePath) || !extname(filePath)) filePath = join(distDir, "index.html");
      res.writeHead(200, { "content-type": MIME[extname(filePath)] ?? "application/octet-stream" });
      res.end(readFileSync(filePath));
    });
    server.listen(0, "127.0.0.1", () => {
      resolvePromise({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    });
  });
}

test.describe("04B Team administration, overview fixes, and sanitized screenshots", () => {
  let simProc: ChildProcess | null = null;
  let proxyServer: Server | null = null;
  let appUrl = "";

  test.beforeAll(async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    simProc = spawn(process.execPath, ["scripts/sim-04b.mjs", "--serve", "--teams=40"], {
      cwd: resolve(process.cwd()),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      let errBuf = "";
      const timer = setTimeout(() => rejectReady(new Error(`sim-04b timeout: ${errBuf}`)), 30_000);
      simProc?.stderr?.on("data", (d: Buffer) => {
        errBuf += d.toString("utf8");
      });
      simProc?.stdout?.on("data", (d: Buffer) => {
        if (d.toString("utf8").includes("127.0.0.1:3002")) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      simProc?.on("exit", (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`sim-04b exited ${code}: ${errBuf}`));
      });
    });
    const proxy = await startProxy(
      resolve(process.cwd(), "apps/admin/dist-live"),
      "http://127.0.0.1:3002",
    );
    proxyServer = proxy.server;
    appUrl = proxy.url;
  });

  test.afterAll(async () => {
    if (proxyServer) await new Promise<void>((r) => proxyServer?.close(() => r()));
    simProc?.kill();
  });

  test("verifies revised overview (no mobile chart clipping), cross-team 5 failures, teams directory, team detail, limits preview, revoke dialog, and screenshots", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${appUrl}/overview`);
    await page.getByRole("button", { name: "Platform Operator" }).click();
    await expect(page.getByRole("heading", { name: "Service health", exact: true })).toBeVisible();
    await expect(page.getByText(/Request counts are incomplete/i)).toBeVisible();
    await expect(page.getByText(/5 failed, including 1 blocked by policy/i)).toBeVisible();
    await expect(page.getByText(/Showing 1–10 of 40 teams/i)).toBeVisible();

    await page.screenshot({ path: join(SCREENSHOT_DIR, "04b-overview-1440.png"), fullPage: true });

    // Verify ALL chart bars (first AND last) fit strictly inside container at 390px and 320px!
    for (const vp of [
      { name: "390", w: 390, h: 844 },
      { name: "320", w: 320, h: 640 },
    ]) {
      await page.setViewportSize({ width: vp.w, height: vp.h });
      await page.waitForTimeout(150);
      const chartBox = await page.locator("svg[aria-label*='Stacked request outcome']").boundingBox();
      const firstBox = await page.getByTestId("outcome-bucket-0").boundingBox();
      const lastBox = await page.getByTestId("outcome-bucket-11").boundingBox();
      expect(chartBox && firstBox && lastBox).toBeTruthy();
      if (chartBox && firstBox && lastBox) {
        expect(firstBox.x).toBeGreaterThanOrEqual(chartBox.x - 1);
        expect(lastBox.x + lastBox.width).toBeLessThanOrEqual(chartBox.x + chartBox.width + 2);
      }
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(1);
      await page.screenshot({ path: join(SCREENSHOT_DIR, `04b-overview-${vp.name}.png`), fullPage: true });
    }

    // Back to 1440px: verify cross-team Overview -> 5 failed -> ALL 5 rows across teams!
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("link", { name: "5 failed" }).click();
    await expect(page.getByRole("heading", { name: "Request activity" })).toBeVisible();
    await expect(page.locator("tbody tr")).toHaveCount(5);
    await page.getByRole("link", { name: /Back to overview/i }).click();
    await expect(page.getByRole("heading", { name: "Service health", exact: true })).toBeVisible();

    // Navigate to Teams directory (10 teams/page pagination)
    await page.getByRole("link", { name: "Teams", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Teams", exact: true })).toBeVisible();
    await expect(page.getByText(/Showing 1–10 of 40 teams/i)).toBeVisible();
    await page.screenshot({ path: join(SCREENSHOT_DIR, "04b-teams-1440.png"), fullPage: true });

    // Search for Support (exercises search + pagination), then open team detail
    await page.getByPlaceholder("Search name, slug, or owner").fill("support");
    await page.getByRole("link", { name: "Support", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Support", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Monthly account statement" })).toBeVisible();
    await page.screenshot({ path: join(SCREENSHOT_DIR, "04b-team-detail-1440.png"), fullPage: true });

    // Open Edit limits -> preview impact -> capture sanitized screenshot
    await page.getByRole("button", { name: "Edit limits" }).click();
    await expect(page.getByText(/Budget impact preview/i)).toBeVisible();
    await page.screenshot({ path: join(SCREENSHOT_DIR, "04b-limits-preview-1440.png"), fullPage: true });
    await page.getByRole("button", { name: "Cancel" }).click();

    // Issue a key, verify one-time secret appears, then DISMISS BEFORE taking any key screenshot!
    await page.getByRole("button", { name: "Issue key" }).click();
    await page.getByPlaceholder("support-prod-worker").fill("ci-preview-key");
    await page.getByRole("button", { name: "Generate key" }).click();
    await expect(page.getByTestId("one-time-secret")).toBeVisible();
    await page.getByRole("button", { name: "Dismiss and clear" }).click();
    await expect(page.getByTestId("one-time-secret")).toHaveCount(0);

    // Open Revocation confirmation dialog -> capture sanitized screenshot (zero secrets!)
    await page.getByRole("button", { name: "Revoke" }).first().click();
    await expect(page.getByRole("alertdialog", { name: "Confirm key revocation" })).toBeVisible();
    await page.screenshot({ path: join(SCREENSHOT_DIR, "04b-revoke-confirm-1440.png"), fullPage: true });
    await page.getByRole("button", { name: "Cancel" }).click();

    // Switch to mobile 390px on Team Detail and capture
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(SCREENSHOT_DIR, "04b-team-detail-390.png"), fullPage: true });

    // Switch to Finance Viewer (aggregate-only) -> confirm NO API keys or audit history!
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator("summary", { hasText: "Platform Operator" }).click();
    await page.getByRole("button", { name: "Finance Viewer (aggregate only)" }).click();
    await expect(page.getByText(/API keys and change history are withheld/i)).toBeVisible();
    await page.screenshot({ path: join(SCREENSHOT_DIR, "04b-team-restricted-1440.png"), fullPage: true });
  });
});
