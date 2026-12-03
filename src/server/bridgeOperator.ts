import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

export interface BridgeOperatorOptions {
  key: string;
  host: string;
  port: number;
  /** Exact browser-facing origin. HTTPS requires a local TLS proxy that overwrites X-Forwarded-Proto. */
  origin?: string;
}

interface LiveTarget {
  id: string;
  title: string;
  stop: () => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_IDS = 1000;
const MAX_BODY = 64 * 1024;
const PREVIEW = '/api/bridges/preview';
const STOP = '/api/bridges/stop';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export function bridgeOperatorListener(options: BridgeOperatorOptions, findTargets: (ids: Set<string>) => LiveTarget[]) {
  if (!/^[a-f0-9]{64}$/.test(options.key)) {
    throw new Error('The DeckWerk bridge operator key must contain 64 lowercase hex characters.');
  }
  const { host, port } = options;
  if (!host || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Invalid DeckWerk bridge operator listener address.');
  }
  if (!LOOPBACK_HOSTS.has(host)) throw new Error('The DeckWerk bridge operator must listen on loopback.');
  let origin: URL | undefined;
  if (options.origin !== undefined) {
    const parsed = URL.canParse(options.origin) ? new URL(options.origin) : null;
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        || (options.origin !== parsed.origin && options.origin !== `${parsed.origin}/`)) {
      throw new Error('The DeckWerk bridge operator origin must be a canonical HTTP(S) origin with no path.');
    }
    if (parsed.protocol !== 'https:' && !LOOPBACK_HOSTS.has(parsed.hostname.replace(/^\[|\]$/g, ''))) {
      throw new Error('A remote DeckWerk bridge operator origin must use HTTPS.');
    }
    origin = parsed;
  }
  const matchesHost = (header: string | undefined): boolean => {
    if (!origin || !header) return false;
    const authority = header.toLowerCase();
    return authority === origin.host || (!origin.port
      && authority === `${origin.host}:${origin.protocol === 'https:' ? 443 : 80}`);
  };
  const keyDigest = sha256(options.key);
  const server = createServer((request, response) => {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('cross-origin-opener-policy', 'same-origin');
    response.setHeader('cross-origin-resource-policy', 'same-origin');
    response.setHeader('x-frame-options', 'DENY');
    response.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if (!matchesHost(request.headers.host)) return json(response, 421, { error: 'Wrong operator authority.' });
    // The backend listens only on loopback. The local reverse proxy must
    // reject/redirect plain HTTP and replace, never append, this header.
    if (origin?.protocol === 'https:') {
      if (request.headers['x-forwarded-proto'] !== 'https') {
        return json(response, 421, { error: 'The bridge operator requires its HTTPS proxy.' });
      }
      response.setHeader('strict-transport-security', 'max-age=31536000');
    }
    // No delegate to the collab request handler, file serving, proxies, or WS.
    if (!request.headers.upgrade && request.method === 'GET') {
      if (request.url === '/') return send(response, 200, 'text/html', OPERATOR_HTML);
      if (request.url === '/operator.css') return send(response, 200, 'text/css', OPERATOR_CSS);
      if (request.url === '/operator.js') return send(response, 200, 'text/javascript',
        OPERATOR_JS.replace('__EXPECTED_ORIGIN__', () => JSON.stringify(origin!.origin)));
    }
    if (request.headers.upgrade || request.method !== 'POST' || (request.url !== PREVIEW && request.url !== STOP)) {
      return json(response, 404, { error: 'Not found.' });
    }
    const supplied = request.headers['x-deckwerk-bridge-stop'];
    const site = request.headers['sec-fetch-site'];
    if (request.headers.origin !== origin?.origin || (site !== undefined && site !== 'same-origin')
        || typeof supplied !== 'string' || !timingSafeEqual(sha256(supplied), keyDigest)) {
      return json(response, 403, { error: 'Bridge control requires the operator key and operator origin.' });
    }
    const preview = request.url === PREVIEW;
    void readIds(request).then(ids => {
      if (!ids) return json(response, 400, { error: 'Expected a list of bridge connection IDs.' });
      const targets = findTargets(ids);
      if (preview) {
        return json(response, 200, { count: targets.length, bridges: targets.map(({ id, title }) => ({ id, title })) });
      }
      for (const target of targets) target.stop();
      return json(response, 202, { requested: targets.length });
    }).catch(() => {
      if (!response.destroyed && !response.headersSent) json(response, 500, { error: 'Bridge control failed.' });
    });
  });

  return {
    server,
    matchesHost,
    async listen() {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Bridge operator has no TCP address.');
      origin ??= new URL(`http://${host.includes(':') ? `[${host}]` : host}:${address.port}`);
      if (origin.protocol === 'http:' && Number(origin.port || 80) !== address.port) {
        throw new Error('An HTTP bridge operator origin must point directly to the loopback listener port.');
      }
      return { origin: origin.origin, port: address.port };
    },
  };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function send(response: ServerResponse, status: number, mime: string, body: string): void {
  response.writeHead(status, { 'content-type': `${mime}; charset=utf-8` });
  response.end(body);
}

function json(response: ServerResponse, status: number, payload: unknown): void {
  send(response, status, 'application/json', JSON.stringify(payload));
}

async function readIds(request: IncomingMessage): Promise<Set<string> | null> {
  if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return null;
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_BODY) { request.resume(); return null; }
      chunks.push(chunk);
    }
    const ids: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_IDS
        || ids.some(id => typeof id !== 'string' || !UUID.test(id))) return null;
    return new Set(ids);
  } catch { return null; }
}

const OPERATOR_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>DeckWerk bridge operator</title>
  <link rel="stylesheet" href="/operator.css">
  <script defer src="/operator.js"></script>
</head>
<body>
  <main>
    <h1>DeckWerk bridge operator</h1>
    <p>Stopping a bridge stops filesystem sync. It does not delete the saved presentation or its local mirror. Unsaved drafts may not reach DeckWerk.</p>
    <p id="status" role="status">Checking the operator origin…</p>
    <form id="unlock" autocomplete="off" hidden>
      <label for="key">Bridge operator key</label>
      <input id="key" type="password" autocomplete="off" required disabled>
      <div class="actions"><button type="submit" disabled>Preview stop</button></div>
    </form>
    <section id="confirmation" hidden aria-labelledby="summary">
      <h2 id="summary"></h2>
      <ul id="targets"></ul>
      <div class="actions">
        <button id="cancel" type="button">Cancel</button>
        <button id="stop" type="button">Stop bridges</button>
      </div>
    </section>
  </main>
</body>
</html>`;

const OPERATOR_CSS = `
:root { color-scheme: light dark; font: 1rem/1.55 system-ui, sans-serif; }
body { margin: 0; padding: 2rem 1rem; }
main { max-width: 40rem; margin: auto; overflow-wrap: anywhere; }
label { display: block; }
input, button { font: inherit; padding: .4rem .7rem; }
input { box-sizing: border-box; width: 100%; }
.actions { display: flex; flex-wrap: wrap; gap: .75rem; margin-top: 1rem; }
`;

const OPERATOR_JS = String.raw`
'use strict';
const expectedOrigin = __EXPECTED_ORIGIN__;
const onOperatorOrigin = () => location.origin === expectedOrigin;
const ids = [...new Set(location.hash.slice(1).split(','))];
history.replaceState(null, '', '/');
const status = document.getElementById('status');
const form = document.getElementById('unlock');
const input = document.getElementById('key');
const preview = form.querySelector('button[type="submit"]');
const confirmation = document.getElementById('confirmation');
const targets = document.getElementById('targets');
const summary = document.getElementById('summary');
const cancel = document.getElementById('cancel');
const stop = document.getElementById('stop');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
let key = '';
let snapshot = [];

async function operate(action, ids, key) {
  if (!onOperatorOrigin()) throw new Error('Wrong bridge operator origin.');
  const result = await fetch('/api/bridges/' + action, {
    method: 'POST', credentials: 'omit', redirect: 'error',
    headers: { 'content-type': 'application/json', 'x-deckwerk-bridge-stop': key },
    body: JSON.stringify({ ids }),
  });
  if (!result.ok) throw new Error(result.status === 403 ? 'The operator key or origin was rejected.' : 'Bridge control failed.');
  return result.json();
}

function clear() {
  key = '';
  input.value = '';
  snapshot = [];
  targets.replaceChildren();
  confirmation.hidden = true;
}
function finish(message) {
  clear();
  status.textContent = message;
  form.hidden = true;
}
if (!onOperatorOrigin()) {
  finish('Wrong bridge operator origin. Open the configured operator address before entering a key.');
} else if (ids.length > 1000 || ids.some(id => !uuid.test(id))) {
  finish('No valid bridge selection. Open this console from the Bridges dashboard.');
} else {
  status.textContent = '';
  input.disabled = false;
  preview.disabled = false;
  form.hidden = false;
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (!onOperatorOrigin() || form.hidden || input.disabled) return;
  key = input.value;
  input.value = '';
  form.hidden = true;
  status.textContent = 'Checking live bridges…';
  try {
    const { count, bridges } = await operate('preview', ids, key);
    if (!key) return; // pagehide may have cleared the form while preview was pending
    if (!count) return finish('None of the selected bridges are still connected.');
    for (const target of bridges) {
      const item = document.createElement('li');
      item.textContent = target.title;
      targets.append(item);
    }
    snapshot = bridges.map(target => target.id);
    summary.textContent = count === 1 ? 'Stop 1 bridge?' : 'Stop ' + count + ' bridges?';
    stop.textContent = count === 1 ? 'Stop bridge' : 'Stop bridges';
    confirmation.hidden = false;
    status.textContent = '';
    cancel.focus();
  } catch (error) {
    if (!key) return;
    clear();
    status.textContent = error.message;
    form.hidden = false;
    input.focus();
  }
});

cancel.addEventListener('click', () => finish('Canceled. No bridges were stopped.'));
confirmation.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !confirmation.hidden) cancel.click();
});
stop.addEventListener('click', async () => {
  if (!key || !snapshot.length) return;
  const pending = operate('stop', snapshot, key);
  finish('Requesting bridge shutdown…');
  try {
    const { requested } = await pending;
    status.textContent = requested === 0 ? 'None of the selected bridges are still connected.'
      : 'Shutdown requested for ' + requested + (requested === 1 ? ' bridge.' : ' bridges.');
  } catch (error) { status.textContent = error.message; }
});
// Do not retain a confirmed snapshot or key if the page enters history.
window.addEventListener('pagehide', () => finish('Selection cleared. Return to the Bridges dashboard.'));
`;
