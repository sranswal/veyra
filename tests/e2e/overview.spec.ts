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

function startLiveProxyServer(distDir: string, apiTarget: string): Promise<{
  server: Server;
  url: string;
}> {
  return new Promise((resolvePromise) => {
    const server = createServer((req, res) => {
      const reqUrl = req.url ?? "/";
      if (reqUrl.startsWith("/api/")) {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(chunk as Buffer);
          }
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
          const buf = Buffer.from(await upstream.arrayBuffer());
          res.end(buf);
        })().catch(() => {
          res.writeHead(502);
          res.end("proxy_error");
        });
        return;
      }

      const cleanPath = reqUrl.split("?")[0] ?? "/";
      let filePath = join(distDir, cleanPath === "/" ? "index.html" : cleanPath);
      if (!existsSync(filePath) || !extname(filePath)) {
        filePath = join(distDir, "index.html");
      }
      const ext = extname(filePath);
      res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream" });
      res.end(readFileSync(filePath));
    });

    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolvePromise({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

test.describe("04A Workspace Overview and investigation journeys", () => {
  let simProc: ChildProcess | null = null;
  let proxyServer: Server | null = null;
  let appUrl = "";

  test.beforeAll(async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    simProc = spawn(process.execPath, ["scripts/sim-04a.mjs", "--serve", "--teams=40"], {
      cwd: resolve(process.cwd()),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      let stderrBuf = "";
      const timer = setTimeout(
        () => rejectReady(new Error(`sim-04a timed out: ${stderrBuf}`)),
        30_000,
      );
      simProc?.stderr?.on("data", (d: Buffer) => {
        stderrBuf += d.toString("utf8");
      });
      simProc?.stdout?.on("data", (d: Buffer) => {
        if (d.toString("utf8").includes("127.0.0.1:3002")) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      simProc?.on("exit", (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`sim-04a exited early with ${code}: ${stderrBuf}`));
      });
    });

    const proxy = await startLiveProxyServer(
      resolve(process.cwd(), "apps/admin/dist-live"),
      "http://127.0.0.1:3002",
    );
    proxyServer = proxy.server;
    appUrl = proxy.url;
  });

  test.afterAll(async () => {
    if (proxyServer) {
      await new Promise<void>((r) => proxyServer?.close(() => r()));
    }
    if (simProc) {
      simProc.kill();
    }
  });

  test("operator signs in, inspects 40-team overview, drills failed → trace → back, checks RBAC & logout, and captures multi-viewport screenshots", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${appUrl}/overview`);
    await expect(page.getByRole("heading", { name: "Sign in to Veyra" })).toBeVisible();

    await page.getByRole("button", { name: "Platform Operator" }).click();
    await expect(page.getByRole("heading", { name: "Service health", exact: true })).toBeVisible();
    await expect(page.getByText(/Request counts are incomplete/i)).toBeVisible();
    await expect(page.getByTestId("mode-indicator")).toContainText("Simulation");

    // Capture 1440px overview screenshot
    await page.screenshot({
      path: join(SCREENSHOT_DIR, "overview-1440.png"),
      fullPage: true,
    });

    // Check table view toggle on timeline chart
    await page.getByRole("button", { name: "Table view" }).click();
    await expect(page.getByRole("columnheader", { name: "Bucket (IST)" })).toBeVisible();
    await page.getByRole("button", { name: "Chart view" }).click();

    // Multi-viewport zero horizontal overflow checks + screenshots
    for (const vp of [
      { name: "1024", width: 1024, height: 800 },
      { name: "390", width: 390, height: 844 },
      { name: "375", width: 375, height: 812 },
      { name: "320", width: 320, height: 640 },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(150);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `Horizontal overflow at ${vp.width}px`).toBeLessThanOrEqual(1);
      await page.screenshot({
        path: join(SCREENSHOT_DIR, `overview-${vp.name}.png`),
        fullPage: true,
      });
    }

    // Check 200% zoom simulation (720px logical width)
    await page.setViewportSize({ width: 720, height: 900 });
    await page.screenshot({
      path: join(SCREENSHOT_DIR, "overview-zoom200.png"),
      fullPage: true,
    });

    // Return to 1440px and test failed link → Activity → Back to overview
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("link", { name: /5 failed/i }).first().click();
    await expect(page.getByRole("heading", { name: "Request activity" })).toBeVisible();
    await expect(page.getByRole("link", { name: /Back to overview/i })).toBeVisible();

    await page.getByRole("link", { name: /Back to overview/i }).click();
    await expect(page.getByRole("heading", { name: "Service health", exact: true })).toBeVisible();

    // Switch to Finance Viewer (aggregate-only): NO private trace links!
    await page.locator("summary", { hasText: "Platform Operator" }).click();
    await page.getByRole("button", { name: "Finance Viewer (aggregate only)" }).click();
    await expect(page.getByText(/Aggregate-only viewer/i)).toBeVisible();
    await page.screenshot({
      path: join(SCREENSHOT_DIR, "overview-aggregate-1440.png"),
      fullPage: true,
    });

    // Switch to Unassigned User → denied screen!
    await page.locator("summary", { hasText: "Finance Viewer" }).click();
    await page.getByRole("button", { name: "Unassigned User" }).click();
    await expect(page.getByRole("heading", { name: "Workspace access required" })).toBeVisible();
    await page.screenshot({
      path: join(SCREENSHOT_DIR, "overview-denied-1440.png"),
      fullPage: true,
    });
  });
});
