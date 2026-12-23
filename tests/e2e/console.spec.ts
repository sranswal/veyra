import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

const SCREENSHOT_DIR =
  process.env.VEYRA_SCREENSHOT_DIR ||
  "C:\\Users\\shubham\\.gemini\\antigravity\\brain\\cd36fff8-f8be-4567-ade2-daa6aaecbba4\\screenshots";

test.beforeAll(() => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

test("activity -> filter -> R-4821 split verdict -> back retains filters and focus", async ({
  page,
}) => {
  await page.goto("/");

  await expect(
    page.getByRole("heading", { name: "Request activity" }),
  ).toBeVisible();
  await expect(page.getByTestId("mode-indicator")).toContainText("Sample data");
  await expect(page.getByText("840 ms").first()).toBeVisible();
  await expect(page.getByText("1.42 s").first()).toBeVisible();
  await expect(page.getByText("₹0.160")).toBeVisible();
  await expect(page.getByText("0 / 3")).toBeVisible();
  await expect(page.getByText("0 / 1 eligible")).toBeVisible();

  // Filter to Incorrect promise and verify URL state
  await page.getByRole("button", { name: "Incorrect promise" }).click();
  await expect(page).toHaveURL(/status=failed_verification/);
  await expect(page.locator('a[data-trace-link="R-4821"]:visible')).toHaveCount(1);
  await expect(page.locator('a[data-trace-link="R-4819"]:visible')).toHaveCount(0);

  // Navigate to R-4821
  await page.locator('a[data-trace-link="R-4821"]:visible').click();
  await expect(page).toHaveURL(/\/requests\/R-4821$/);
  await expect(
    page.getByRole("heading", {
      name: "A refund was promised after the window closed.",
    }),
  ).toBeVisible();
  await expect(page.getByText("Gateway · Delivered in 1.42 s")).toBeVisible();
  await expect(page.getByText("Refund · Failed verification")).toBeVisible();
  await expect(page.getByText("410 ms", { exact: true })).toBeVisible();
  await expect(page.getByText("1,010 ms", { exact: true })).toBeVisible();
  await expect(page.getByText(/428 tokens/)).toBeVisible();
  await expect(page.getByText(/₹0\.084/)).toBeVisible();
  await expect(page.getByText("1 phone number masked")).toBeVisible();
  await expect(page.getByText("Bypassed · tool call")).toBeVisible();
  await expect(page.getByText("check_eligibility → false")).toBeVisible();
  await expect(
    page.getByText("“Your ₹349 refund is on its way.”"),
  ).toBeVisible();

  // Return to Activity via Back link and verify filter + focus restoration
  await page.getByRole("link", { name: "Activity" }).first().click();
  await expect(page).toHaveURL(/\?status=failed_verification/);
  await expect(
    page.locator('a[data-trace-link="R-4821"]:visible'),
  ).toBeFocused();
});

test("all clickable rows open real trace details and unknown IDs show missing state", async ({
  page,
}) => {
  await page.goto("/requests/R-4819");
  await expect(
    page.getByText("Refund · Receipt verified"),
  ).toBeVisible();
  await expect(page.getByText("issue_refund → receipt:rcpt-9042")).toBeVisible();

  await page.goto("/requests/R-4816");
  await expect(page.getByText("Outcome · Unverified")).toBeVisible();
  await expect(page.getByText("Cache miss")).toBeVisible();

  await page.goto("/requests/R-9999");
  await expect(
    page.getByRole("heading", { name: "Trace R-9999 was not found" }),
  ).toBeVisible();
});

test("keyboard navigation and disclosure expansion", async ({ page }) => {
  await page.goto("/requests/R-4821");
  const summary = page.locator("summary", { hasText: "Routing and privacy" });
  await summary.focus();
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByText(/One phone number masked\./),
  ).toBeVisible();
});

test("demo empty and error retry states work cleanly", async ({ page }) => {
  await page.goto("/?demoState=empty");
  await expect(
    page.getByRole("heading", { name: "No requests yet" }),
  ).toBeVisible();
  await page.screenshot({
    path: join(SCREENSHOT_DIR, "activity-empty-1440.png"),
    fullPage: true,
  });

  await page.goto("/?demoState=error");
  await expect(page.getByRole("alert")).toBeVisible();
  await page.screenshot({
    path: join(SCREENSHOT_DIR, "activity-error-1440.png"),
    fullPage: true,
  });
});

test("captures multi-viewport screenshots and verifies zero horizontal overflow", async ({
  browser,
}) => {
  const widths = [1440, 1024, 390, 375, 320];

  for (const width of widths) {
    const height = width >= 1024 ? 900 : 844;
    const isTouch = width <= 640;
    const context = await browser.newContext({
      viewport: { width, height },
      hasTouch: isTouch,
      isMobile: isTouch,
    });
    const page = await context.newPage();

    // Activity route
    await page.goto("http://127.0.0.1:4173/");
    await expect(
      page.getByRole("heading", { name: "Request activity" }),
    ).toBeVisible();
    const activityOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(
      activityOverflow,
      `Activity horizontal overflow at ${width}px`,
    ).toBeLessThanOrEqual(1);

    await page.screenshot({
      path: join(SCREENSHOT_DIR, `activity-${width}.png`),
      fullPage: true,
    });

    // Mobile input >= 16px & tap-target audit
    if (isTouch) {
      const selectFontSize = await page
        .locator("#provider-filter")
        .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
      expect(selectFontSize, `select font-size at ${width}px`).toBeGreaterThanOrEqual(16);

      const smallTargets = await page.evaluate(() => {
        const els = Array.from(
          document.querySelectorAll("button, select, a.veyra-btn, summary"),
        );
        return els
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.height < 44;
          })
          .map((el) => ({
            text: (el.textContent || "").trim(),
            h: el.getBoundingClientRect().height,
          }));
      });
      expect(smallTargets, `Sub-44px targets at ${width}px`).toEqual([]);
    }

    // Trace R-4821 route
    await page.goto("http://127.0.0.1:4173/requests/R-4821");
    await expect(
      page.getByRole("heading", {
        name: "A refund was promised after the window closed.",
      }),
    ).toBeVisible();
    const traceOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(
      traceOverflow,
      `Trace R-4821 horizontal overflow at ${width}px`,
    ).toBeLessThanOrEqual(1);

    await page.screenshot({
      path: join(SCREENSHOT_DIR, `trace-R4821-${width}.png`),
      fullPage: true,
    });

    await context.close();
  }

  // Simulated 200% zoom at 1440px (effective 720px CSS viewport)
  const zoomCtx = await browser.newContext({
    viewport: { width: 720, height: 450 },
  });
  const zoomPage = await zoomCtx.newPage();
  await zoomPage.goto("http://127.0.0.1:4173/requests/R-4821");
  await expect(
    zoomPage.getByText("Gateway · Delivered in 1.42 s"),
  ).toBeVisible();
  const zoomOverflow = await zoomPage.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(zoomOverflow, "200% zoom overflow").toBeLessThanOrEqual(1);
  await zoomPage.screenshot({
    path: join(SCREENSHOT_DIR, "trace-R4821-zoom200.png"),
    fullPage: true,
  });
  await zoomCtx.close();
});
