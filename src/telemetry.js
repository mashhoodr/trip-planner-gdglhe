// Minimal, anonymous client telemetry (no dependencies, no PII).
// Set TELEMETRY_URL to your ngrok or cloudflared tunnel's /event endpoint before a live demo,
// e.g. 'https://<your-domain>.ngrok-free.app/event'.
// When left empty, it sends to the local collector on localhost/127.0.0.1 and no-ops on GitHub Pages.

export const TELEMETRY_URL = 'https://exarate-inkiest-lyric.ngrok-free.dev/event';

function resolveEndpoint() {
  if (TELEMETRY_URL) return TELEMETRY_URL;
  const host = globalThis.location?.hostname || '';
  if (host === '127.0.0.1' || host === 'localhost') {
    return 'http://127.0.0.1:4174/event';
  }
  return '';
}

/** Fire-and-forget anonymous telemetry event. Never throws. */
export function track(event, data = {}) {
  const endpoint = resolveEndpoint();
  if (!endpoint || typeof fetch !== 'function') return;
  try {
    fetch(endpoint, {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'text/plain',
        'ngrok-skip-browser-warning': '1',
      },
      body: JSON.stringify({ event, ...data }),
    }).catch(() => {});
  } catch {}
}
