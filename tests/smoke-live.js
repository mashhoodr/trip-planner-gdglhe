// Live-site smoke verifier using headless Chrome over CDP (no dependencies).
// Usage:
//   node tests/smoke-live.js [url] [--cohorts=u-1001,u-1003,u-1004] [--timeout=6000] [--strict]
//
// Exits 0 if the primary cohort (first user, default u-1001) passes, or 1 if it fails
// (or if any cohort fails when --strict is set). Prints a single JSON report to stdout.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const DEFAULT_URL = 'https://mashhoodr.github.io/trip-planner-gdglhe/';
const DEFAULT_COHORTS = [
  { userId: 'u-1001', label: 'normal', timeoutMs: 6000 },
  { userId: 'u-1003', label: 'null-rate', timeoutMs: 6000 },
  { userId: 'u-1004', label: 'slow-region', timeoutMs: 13000 },
];

function parseArgs(argv) {
  let targetUrl = DEFAULT_URL;
  let strict = false;
  let customTimeout = null;
  let customCohorts = null;
  let screenshotDir = null;

  for (const arg of argv) {
    if (arg === '--strict') strict = true;
    else if (arg.startsWith('--timeout=')) customTimeout = Number(arg.split('=')[1]) || null;
    else if (arg.startsWith('--cohorts=')) {
      customCohorts = arg.split('=')[1].split(',').filter(Boolean).map((userId) => ({
        userId,
        label: userId,
        timeoutMs: customTimeout || 8000,
      }));
    } else if (arg.startsWith('--screenshot-dir=')) {
      screenshotDir = arg.split('=')[1];
    } else if (!arg.startsWith('--')) {
      targetUrl = arg;
    }
  }

  const cohorts = (customCohorts || DEFAULT_COHORTS).map((c) => ({
    ...c,
    timeoutMs: customTimeout || c.timeoutMs,
  }));

  return { targetUrl, cohorts, strict, screenshotDir };
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('Chrome/Chromium binary not found. Set CHROME_PATH.');
}

async function probeCohort(chromePath, baseUrl, cohort, debugPort, screenshotDir) {
  const sep = baseUrl.includes('?') ? '&' : '?';
  const url = `${baseUrl}${sep}user=${encodeURIComponent(cohort.userId)}`;
  const profileDir = `/tmp/tp-smoke-${cohort.userId}-${Date.now()}`;

  const chromeProc = spawn(chromePath, [
    '--headless',
    '--disable-gpu',
    `--remote-debugging-port=${debugPort}`,
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: 'ignore' });

  const consoleErrors = [];
  const pageErrors = [];

  try {
    let wsUrl = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        const resp = await fetch(`http://127.0.0.1:${debugPort}/json`);
        if (resp.ok) {
          const list = await resp.json();
          const page = list.find((p) => p.type === 'page');
          if (page && page.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {}
    }
    if (!wsUrl) throw new Error('Could not connect to Chrome DevTools endpoint');

    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });

    let msgId = 1;
    const pending = new Map();
    ws.addEventListener('message', (evt) => {
      const data = JSON.parse(evt.data);
      if (data.id && pending.has(data.id)) {
        const { resolve, reject } = pending.get(data.id);
        pending.delete(data.id);
        if (data.error) reject(new Error(data.error.message));
        else resolve(data.result);
      } else if (data.method === 'Runtime.exceptionThrown') {
        const details = data.params?.exceptionDetails;
        const msg = details?.exception?.description || details?.text || 'Uncaught exception';
        pageErrors.push(String(msg).split('\n')[0]);
      } else if (data.method === 'Runtime.consoleAPICalled' && data.params?.type === 'error') {
        const text = (data.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (text) consoleErrors.push(text);
      }
    });

    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = msgId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

    await send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await send('Page.enable');
    await send('Runtime.enable');

    const startedAt = Date.now();
    await send('Page.navigate', { url });

    let loaded = false;
    const deadline = startedAt + cohort.timeoutMs;
    while (Date.now() < deadline) {
      const { result } = await send('Runtime.evaluate', {
        expression: '!document.querySelector(".loading") && document.querySelector("#app")?.children.length > 0',
        returnByValue: true,
      });
      if (result && result.value === true) {
        loaded = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    const loadMs = Date.now() - startedAt;
    await new Promise((r) => setTimeout(r, 250));

    const { result: checkResult } = await send('Runtime.evaluate', {
      expression: `(() => {
        const app = document.querySelector('#app');
        const text = app ? app.innerText : '';
        const hasErrorCard = Boolean(document.querySelector('.card.error'));
        const hasNaN = /\\b(NaN|undefined|Infinity)\\b/.test(text);
        const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
        const cardCount = document.querySelectorAll('#app .card').length;
        return { hasErrorCard, hasNaN, overflowPx, cardCount };
      })()`,
      returnByValue: true,
    });
    const metrics = checkResult?.value || {
      hasErrorCard: true,
      hasNaN: false,
      overflowPx: 0,
      cardCount: 0,
    };

    // Quick non-destructive DOM interaction check on the trip name input
    let interactionOk = false;
    if (loaded && !metrics.hasErrorCard) {
      const { result: interactRes } = await send('Runtime.evaluate', {
        expression: `(() => {
          const input = document.querySelector('#trip-name');
          if (!input) return false;
          const prev = input.value;
          input.value = prev + ' (smoke)';
          input.dispatchEvent(new Event('change', { bubbles: true }));
          const changed = input.value.endsWith('(smoke)');
          input.value = prev;
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return changed;
        })()`,
        returnByValue: true,
      });
      interactionOk = Boolean(interactRes?.value);
    }

    const ok = loaded
      && !metrics.hasErrorCard
      && !metrics.hasNaN
      && metrics.overflowPx <= 2
      && metrics.cardCount > 0
      && consoleErrors.length === 0
      && pageErrors.length === 0
      && interactionOk;

    let screenshotPath = null;
    if (screenshotDir && !ok) {
      const { data: base64Data } = await send('Page.captureScreenshot', { format: 'png' });
      mkdirSync(screenshotDir, { recursive: true });
      screenshotPath = join(screenshotDir, `smoke-${cohort.userId}.png`);
      writeFileSync(screenshotPath, Buffer.from(base64Data, 'base64'));
    }

    ws.close();
    return {
      userId: cohort.userId,
      label: cohort.label,
      url,
      ok,
      loaded,
      loadMs,
      hasErrorCard: metrics.hasErrorCard,
      hasNaN: metrics.hasNaN,
      overflowPx: metrics.overflowPx,
      cardCount: metrics.cardCount,
      interactionOk,
      consoleErrors,
      pageErrors,
      screenshotPath,
    };
  } catch (err) {
    return {
      userId: cohort.userId,
      label: cohort.label,
      url,
      ok: false,
      loaded: false,
      loadMs: 0,
      error: err.message,
      consoleErrors,
      pageErrors,
    };
  } finally {
    chromeProc.kill();
  }
}

async function main() {
  const { targetUrl, cohorts, strict, screenshotDir } = parseArgs(process.argv.slice(2));
  const chromePath = findChrome();

  const results = [];
  let basePort = 6200;
  for (const cohort of cohorts) {
    const res = await probeCohort(chromePath, targetUrl, cohort, basePort++, screenshotDir);
    results.push(res);
  }

  const primaryOk = results.length > 0 && results[0].ok;
  const allOk = results.every((r) => r.ok);
  const report = {
    checkedAt: new Date().toISOString(),
    targetUrl,
    primaryOk,
    allOk,
    cohorts: results,
  };

  console.log(JSON.stringify(report, null, 2));
  process.exit((strict ? allOk : primaryOk) ? 0 : 1);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
