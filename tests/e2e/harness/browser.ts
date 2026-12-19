import { chromium, type Browser, type Page } from "playwright-core";

export interface ViewportSpec {
  readonly label: string;
  readonly width: number;
  readonly height: number;
}

export const PLAN_VIEWPORTS: readonly ViewportSpec[] = [
  { label: "390x844", width: 390, height: 844 },
  { label: "1440x900", width: 1440, height: 900 },
  { label: "1920x1080", width: 1920, height: 1080 },
] as const;

export async function launchOfflineChrome(): Promise<Browser> {
  return chromium.launch({ channel: "chrome" });
}

export async function openIsolatedPage(
  browser: Browser,
  viewport: ViewportSpec,
  allowedOrigins: readonly string[] = [],
): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
  });
  const page = await context.newPage();
  await page.route("**/*", (route) => {
    const reqUrl = route.request().url();
    const allowed =
      reqUrl.startsWith("file:") ||
      reqUrl.startsWith("data:") ||
      reqUrl.startsWith("blob:") ||
      allowedOrigins.some((origin) => reqUrl.startsWith(origin + "/"));
    return allowed ? route.continue() : route.abort();
  });
  return page;
}

export async function checkNoHorizontalOverflow(page: Page): Promise<{
  scrollWidth: number;
  clientWidth: number;
  ok: boolean;
}> {
  return page.evaluate(() => {
    const el = document.documentElement;
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      ok: el.scrollWidth <= el.clientWidth,
    };
  });
}
