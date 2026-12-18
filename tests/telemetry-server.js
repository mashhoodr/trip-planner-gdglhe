// Lightweight local telemetry collector for the factory-monitor loop (no dependencies).
// Usage:
//   node tests/telemetry-server.js
//   ngrok http --domain=<your-domain>.ngrok-free.app 4174
//   # or: cloudflared tunnel --url http://127.0.0.1:4174
//
// Endpoints:
//   POST /event               Record one anonymous client event (JSON)
//   GET  /summary?minutes=15  Aggregated JSON summary for factory-monitor
//   GET  /                    Minimal live status dashboard (auto-refreshes)
//   POST /reset               Clear in-memory events

import { createServer } from 'node:http';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const PORT = Number(process.env.TELEMETRY_PORT) || 4174;
const MAX_BODY_BYTES = 4096;
const MAX_EVENTS = 5000;
const ALLOWED_EVENTS = new Set(['page_view', 'js_error', 'rate_fetch', 'action']);
const LOG_DIR = join(process.cwd(), '.agent');
const LOG_FILE = join(LOG_DIR, 'telemetry.jsonl');

const events = [];

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, ngrok-skip-browser-warning');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function buildSummary(windowMinutes) {
  const cutoff = Date.now() - windowMinutes * 60 * 1000;
  const recent = events.filter((e) => e.ts >= cutoff);

  const uniqueUsers = new Set();
  let pageViews = 0;
  const actionsByName = {};
  let actionsTotal = 0;
  const errorMap = new Map();
  const rateDurations = [];
  let rateNullCount = 0;

  for (const ev of recent) {
    if (ev.userId) uniqueUsers.add(ev.userId);
    if (ev.event === 'page_view') {
      pageViews += 1;
    } else if (ev.event === 'action') {
      actionsTotal += 1;
      const name = String(ev.name || 'unknown').slice(0, 40);
      actionsByName[name] = (actionsByName[name] || 0) + 1;
    } else if (ev.event === 'js_error') {
      const msg = String(ev.message || 'Unknown error').slice(0, 200);
      let entry = errorMap.get(msg);
      if (!entry) {
        entry = { message: msg, count: 0, sampleUsers: new Set() };
        errorMap.set(msg, entry);
      }
      entry.count += 1;
      if (ev.userId && entry.sampleUsers.size < 5) entry.sampleUsers.add(ev.userId);
    } else if (ev.event === 'rate_fetch') {
      if (typeof ev.ms === 'number' && Number.isFinite(ev.ms)) rateDurations.push(ev.ms);
      if (ev.ok === false) rateNullCount += 1;
    }
  }

  rateDurations.sort((a, b) => a - b);
  const errors = [...errorMap.values()]
    .map((e) => ({ message: e.message, count: e.count, sampleUsers: [...e.sampleUsers] }))
    .sort((a, b) => b.count - a.count);
  const totalErrorCount = errors.reduce((sum, e) => sum + e.count, 0);

  return {
    windowMinutes,
    generatedAt: new Date().toISOString(),
    totalEvents: recent.length,
    pageViews,
    uniqueUsers: uniqueUsers.size,
    actions: { total: actionsTotal, byName: actionsByName },
    errors,
    errorRate: pageViews > 0 ? Number((totalErrorCount / pageViews).toFixed(3)) : 0,
    rateFetch: {
      total: rateDurations.length,
      nullCount: rateNullCount,
      p50Ms: percentile(rateDurations, 50),
      p95Ms: percentile(rateDurations, 95),
    },
  };
}

function recordEvent(payload) {
  if (!payload || typeof payload !== 'object' || !ALLOWED_EVENTS.has(payload.event)) {
    return false;
  }
  const clean = {
    ts: Date.now(),
    event: payload.event,
    userId: typeof payload.userId === 'string' ? payload.userId.slice(0, 32) : 'unknown',
  };
  if (payload.event === 'page_view' && typeof payload.width === 'number') {
    clean.width = Math.round(payload.width);
  } else if (payload.event === 'js_error') {
    clean.message = String(payload.message || 'Unknown error').slice(0, 200);
  } else if (payload.event === 'rate_fetch') {
    clean.ms = typeof payload.ms === 'number' ? Math.round(payload.ms) : 0;
    clean.ok = Boolean(payload.ok);
  } else if (payload.event === 'action') {
    clean.name = String(payload.name || 'unknown').slice(0, 40);
  }

  events.push(clean);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);

  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(LOG_FILE, JSON.stringify(clean) + '\n');
  } catch {}
  return true;
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Trip Planner — Live Telemetry</title>
<style>
  body { font-family: system-ui, sans-serif; color: #202124; background: #fff; max-width: 640px; margin: 24px auto; padding: 0 16px; }
  .card { border: 2px solid #ffc30e; border-radius: 16px; padding: 16px; margin-bottom: 16px; }
  h1 { margin: 0 0 12px; font-size: 20px; }
  pre { margin: 0; overflow-x: auto; font-size: 13px; }
</style></head><body>
<div class="card"><h1>Live Telemetry (last 15 min)</h1><pre id="out">Loading…</pre></div>
<script>
  async function refresh() {
    try {
      const r = await fetch('/summary?minutes=15');
      document.getElementById('out').textContent = JSON.stringify(await r.json(), null, 2);
    } catch (e) { document.getElementById('out').textContent = String(e); }
  }
  refresh(); setInterval(refresh, 5000);
</script></body></html>`;

const server = createServer(async (req, res) => {
  setCors(res);
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'POST' && url.pathname === '/event') {
    try {
      const raw = await readBody(req);
      const parsed = JSON.parse(raw);
      if (!recordEvent(parsed)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid event' }));
        return;
      }
      res.writeHead(204);
      res.end();
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/summary') {
    const requested = Number(url.searchParams.get('minutes')) || 15;
    const windowMinutes = Math.min(1440, Math.max(1, requested));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(buildSummary(windowMinutes), null, 2));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/reset') {
    events.length = 0;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(DASHBOARD_HTML);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'Not found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Telemetry collector listening on http://127.0.0.1:${PORT}`);
  console.log(`Summary endpoint: http://127.0.0.1:${PORT}/summary?minutes=15`);
});
