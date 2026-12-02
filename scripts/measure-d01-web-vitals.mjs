import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const playwrightPath = require.resolve('playwright', {
  paths: [
    path.resolve(import.meta.dirname, '..'),
    path.resolve(import.meta.dirname, '../apps/customer-web'),
  ],
});
const { chromium } = require(playwrightPath);

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:4300';
const RUNS = Number(process.env.VITALS_RUNS ?? 20);

function resolveChromiumExecutable() {
  if (process.env.CHROMIUM_EXECUTABLE_PATH && fs.existsSync(process.env.CHROMIUM_EXECUTABLE_PATH)) {
    return process.env.CHROMIUM_EXECUTABLE_PATH;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return bundled;
  }
  const localPlaywrightDir = path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright');
  if (fs.existsSync(localPlaywrightDir)) {
    const candidates = fs
      .readdirSync(localPlaywrightDir)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.replace('chromium-', '')) - Number(a.replace('chromium-', '')));
    for (const dir of candidates) {
      const exe = path.join(localPlaywrightDir, dir, 'chrome-win64', 'chrome.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return undefined;
}

function nearestRankP75(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(0.75 * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))] ?? 0;
}

async function measureProfile(browser, profileName, options) {
  const lcpSamples = [];
  const clsSamples = [];
  const inpSamples = [];
  let completedRuns = 0;
  let failedRuns = 0;

  for (let i = 0; i < RUNS; i++) {
    const context = await browser.newContext({
      viewport: options.viewport,
      deviceScaleFactor: options.dpr,
    });
    const page = await context.newPage();

    try {
      if (options.throttle) {
        const cdp = await context.newCDPSession(page);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', {
          offline: false,
          downloadThroughput: (1.6 * 1024 * 1024) / 8,
          uploadThroughput: (750 * 1024) / 8,
          latency: 150,
        });
      }

      await page.addInitScript(() => {
        window.__vitals = { lcp: 0, cls: 0, maxEventDuration: 0, interactionCount: 0 };
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            window.__vitals.lcp = entry.startTime;
          }
        }).observe({ type: 'largest-contentful-paint', buffered: true });

        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (!entry.hadRecentInput) {
              window.__vitals.cls += entry.value;
            }
          }
        }).observe({ type: 'layout-shift', buffered: true });

        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.interactionId && entry.interactionId > 0) {
              window.__vitals.interactionCount += 1;
              if (entry.duration > window.__vitals.maxEventDuration) {
                window.__vitals.maxEventDuration = entry.duration;
              }
            }
          }
        }).observe({ type: 'event', buffered: true, durationThreshold: 0 });

        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            window.__vitals.interactionCount += 1;
            if (entry.duration > window.__vitals.maxEventDuration) {
              window.__vitals.maxEventDuration = entry.duration;
            }
          }
        }).observe({ type: 'first-input', buffered: true });
      });

      const resp = await page.goto(`${BASE_URL}${options.path}`, { waitUntil: 'load', timeout: 15000 });
      if (!resp || !resp.ok()) {
        throw new Error(`HTTP ${resp?.status() ?? 'ERR'} on ${options.path}`);
      }
      await page.waitForTimeout(250);

      // Scroll discrete interactive control into viewport cleanly first, then trigger real user interaction.
      const unselectedTab = page.locator('button[role="tab"][aria-selected="false"]').first();
      const anyTab = page.locator('button[role="tab"]').first();
      const searchInput = page.locator('input[type="search"], input[placeholder*="Tìm"]').first();
      const genericBtn = page.locator('#main-content button:not([disabled]), #main-content a[href]').first();
      const target = (await unselectedTab.count())
        ? unselectedTab
        : (await anyTab.count())
          ? anyTab
          : (await searchInput.count())
            ? searchInput
            : genericBtn;
      if (await target.count()) {
        await target.scrollIntoViewIfNeeded();
        await page.waitForTimeout(150);
        const tag = await target.evaluate((el) => el.tagName);
        if (tag === 'A') {
          await page.mouse.click(10, 10);
          await target.focus();
          await page.keyboard.press('Shift');
        } else {
          await target.click();
          if (tag === 'INPUT') {
            await page.keyboard.press('a');
          }
        }
        await page.waitForTimeout(150);
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      }

      const vitals = await page.evaluate(() => window.__vitals);
      if (!vitals || vitals.lcp <= 0 || vitals.interactionCount === 0) {
        throw new Error('Missing valid LCP or INP Event Timing observation');
      }
      lcpSamples.push(Number(vitals.lcp.toFixed(1)));
      clsSamples.push(Number(vitals.cls.toFixed(4)));
      inpSamples.push(Number(vitals.maxEventDuration.toFixed(1)));
      completedRuns += 1;
    } catch {
      failedRuns += 1;
      lcpSamples.push(Number.POSITIVE_INFINITY);
      clsSamples.push(Number.POSITIVE_INFINITY);
      inpSamples.push(Number.POSITIVE_INFINITY);
    } finally {
      await context.close();
    }
  }

  return {
    profile: profileName,
    path: options.path,
    runs: RUNS,
    completedRuns,
    failedRuns,
    p75: {
      lcpMs: nearestRankP75(lcpSamples),
      inpMs: nearestRankP75(inpSamples),
      cls: nearestRankP75(clsSamples),
    },
    budgetPass: {
      lcp: nearestRankP75(lcpSamples) <= 2500,
      inp: nearestRankP75(inpSamples) <= 200,
      cls: nearestRankP75(clsSamples) <= 0.1,
    },
  };
}

async function main() {
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    const browserVersion = browser.version();
    const reports = [
      await measureProfile(browser, 'desktop-1440x900', {
        path: '/',
        viewport: { width: 1440, height: 900 },
        dpr: 1,
        throttle: false,
      }),
      await measureProfile(browser, 'mobile-sim-414x896-4x-slow4g', {
        path: '/',
        viewport: { width: 414, height: 896 },
        dpr: 3,
        throttle: true,
      }),
      await measureProfile(browser, 'desktop-search-1440x900', {
        path: '/search',
        viewport: { width: 1440, height: 900 },
        dpr: 1,
        throttle: false,
      }),
      await measureProfile(browser, 'desktop-movie-detail-1440x900', {
        path: '/movies/chuyen-tau-cuoi-he',
        viewport: { width: 1440, height: 900 },
        dpr: 1,
        throttle: false,
      }),
      await measureProfile(browser, 'desktop-cinema-detail-1440x900', {
        path: '/cinemas/cgv-vincom-dong-khoi',
        viewport: { width: 1440, height: 900 },
        dpr: 1,
        throttle: false,
      }),
      await measureProfile(browser, 'desktop-selection-gate-1440x900', {
        path: '/booking/chuyen-tau-cuoi-he/seats',
        viewport: { width: 1440, height: 900 },
        dpr: 1,
        throttle: false,
      }),
    ];

    console.log(JSON.stringify({ baseUrl: BASE_URL, browserVersion, executablePath: executablePath ?? 'bundled', reports }, null, 2));
    const allPass = reports.every((r) => r.budgetPass.lcp && r.budgetPass.inp && r.budgetPass.cls);
    if (!allPass) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
