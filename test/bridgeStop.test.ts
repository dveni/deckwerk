import { expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';
import { startCollabServer } from '../src/server/collabServer.js';
import { bridgeBundleDir } from './support/agentWorkspace.js';
import { LocalAgentRegistry } from '../src/server/localAgents.js';
import { saveDeck } from '../src/main/deckStore.js';
import { emptyDeck } from '../src/shared/deck.js';
import { connectAgentBridge } from '../src/cli/agentConnect.js';

const assetRead = vi.hoisted(() => ({ path: '', beforeReturn: undefined as (() => Promise<void>) | undefined }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, readFile: (async (...args: Parameters<typeof fs.readFile>) => {
    const bytes = await fs.readFile(...args);
    if (args[0] === assetRead.path) await assetRead.beforeReturn?.();
    return bytes;
  }) as typeof fs.readFile };
});

const operatorConfig = (key: string) => ({ key, host: '127.0.0.1', port: 0 });

function operate(base: string, action: 'preview' | 'stop', ids: string[], key?: string, origin?: string) {
  return fetch(`${base}/api/bridges/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json',
      ...(key !== undefined ? { 'x-deckwerk-bridge-stop': key } : {}),
      ...(origin !== undefined ? { origin } : {}),
    },
    body: JSON.stringify({ ids }),
  });
}

interface Overview {
  stopConsole?: string;
  bridges: { id: string; deckId: string; title: string; label: string; stopId?: string }[];
  participants: { deckId: string; browserParticipants: number }[];
}

async function withFixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-stop-'));
  try { await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

it('stops one and then all requested real workers, but not browsers, older clients or replacements', async () => withFixture(async root => {
  const key = randomBytes(32).toString('hex');
  const rootDir = join(root, 'decks');
  await saveDeck(join(rootDir, 'demo'), emptyDeck('Test Deck'));
  await saveDeck(join(rootDir, 'other'), emptyDeck('Other Deck'));
  const server = await startCollabServer({ rootDir, clientDir: await bridgeBundleDir(), port: 0, host: '127.0.0.1',
    localAgents: new LocalAgentRegistry(), bridgeOperator: operatorConfig(key) });
  const base = `http://127.0.0.1:${server.port}`;
  const children: ReturnType<typeof spawn>[] = [];
  const peers: WebSocket[] = [];
  const list = async (): Promise<Overview> => (await fetch(`${base}/api/bridges`)).json();
  async function greet(deckId: string, hello: object) {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws?deck=${deckId}`);
    peers.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => socket.send(JSON.stringify({ kind: 'hello', version: 1, ...hello })));
      socket.once('message', () => resolve());
      socket.once('error', reject);
    });
  }
  try {
    const download = await fetch(`${base}/deckwerk-connect.mjs`);
    expect(download.status).toBe(200);
    const bundle = join(root, 'deckwerk-connect.mjs');
    await writeFile(bundle, Buffer.from(await download.arrayBuffer()));
    for (const [name, deck] of [['one', 'demo'], ['two', 'demo'], ['three', 'other']]) {
      children.push(spawn(process.execPath, [bundle, `${base}/?deck=${deck}&agent=participant-${name}`, '--dir', join(root, name), '--no-agent'], {
        cwd: root, stdio: 'ignore', env: { ...process.env, DECKWERK_STATE_DIR: join(root, `state-${name}`) },
      }));
    }
    const oldBridge = { id: randomUUID(), host: 'old', mirrorPath: '/old' };
    await greet('demo', { name: 'Old bridge', agentFor: 'participant-older', filesystemBridge: oldBridge });
    await greet('demo', { name: 'Browser', participant: 'participant-browser' });
    await expect.poll(async () => (await list()).bridges.length, { timeout: 5000 }).toBe(4);
    await expect.poll(async () => Promise.all(['one', 'two', 'three'].map(name => readFile(join(root, name, 'deck.json'), 'utf8').then(() => true, () => false)))).toEqual([true, true, true]);
    const state = await list();
    expect(state).not.toHaveProperty('stopAuthorization');
    expect(state.stopConsole).toBe(`${server.bridgeOperatorOrigin}/`);
    const operator = new URL(state.stopConsole!).origin;
    expect(operator).not.toBe(base);
    const capable = state.bridges.filter(b => b.stopId);
    const ids = capable.map(b => b.stopId!);
    const post = (ids: string[]) => operate(operator, 'stop', ids, key, operator);
    expect(ids).toHaveLength(3);
    for (const action of ['preview', 'stop'] as const) {
      expect((await operate(base, action, ids, key, operator)).status).toBe(404);
      expect((await operate(base, action, ids, key, base)).status).toBe(404);
      expect((await operate(operator, action, ids, key, base)).status).toBe(403);
      expect((await operate(operator, action, ids, 'not-the-key', operator)).status).toBe(403);
      expect((await operate(operator, action, ids, key)).status).toBe(403);
      expect((await operate(operator, action, ids, undefined, operator)).status).toBe(403);
    }
    expect((await list()).bridges).toHaveLength(4);
    const preview = await operate(operator, 'preview', [...ids, ids[0]], key, operator);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toEqual({ count: 3, bridges: capable.map(b => ({ id: b.stopId, title: b.title })) });
    expect((await list()).bridges).toHaveLength(4);
    const single = await post(ids.slice(0, 1));
    expect(single.status).toBe(202);
    expect(await single.json()).toEqual({ requested: 1 });
    await expect.poll(() => children.filter(c => c.exitCode === 0).length).toBe(1);
    await expect.poll(async () => (await list()).bridges.length).toBe(3);
    // Reusing the stopped registration UUID is not reusing its connection ID.
    await greet(capable[0].deckId, { name: 'Replacement', agentFor: 'participant-replacement',
      filesystemBridge: { ...oldBridge, id: capable[0].id, supportsStop: true } });
    expect((await list()).bridges.find(b => b.label === 'Replacement')?.stopId).not.toBe(ids[0]);
    const all = await post(ids);
    expect(all.status).toBe(202);
    expect(await all.json()).toEqual({ requested: 2 });
    await expect.poll(() => children.filter(c => c.exitCode === 0).length).toBe(3);
    const final = await list();
    expect(final.bridges.map(b => b.label).sort()).toEqual(['Old bridge', 'Replacement']);
    expect(final.participants.find(p => p.deckId === 'demo')?.browserParticipants).toBe(1);
    expect(peers.every(p => p.readyState === WebSocket.OPEN)).toBe(true);
    for (const [name, deck] of [['one', 'demo'], ['two', 'demo'], ['three', 'other']]) {
      expect(JSON.parse(await readFile(join(root, name, 'deck.json'), 'utf8'))).toEqual(JSON.parse(await readFile(join(rootDir, deck, 'deck.json'), 'utf8')));
    }
  } finally {
    children.forEach(child => child.kill('SIGTERM'));
    peers.forEach(peer => peer.terminate());
    await server.close();
  }
}), 20000);

it('does not advertise an operator console unless the separate listener is enabled', async () => withFixture(async rootDir => {
  const server = await startCollabServer({ rootDir, host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    expect(await (await fetch(`${base}/api/bridges`)).json()).toEqual({ bridges: [], participants: [] });
    expect(server.bridgeOperatorOrigin).toBeUndefined();
    expect((await operate(base, 'stop', [], randomBytes(32).toString('hex'), base)).status).toBe(404);
  } finally { await server.close(); }
}));

it('serves only fixed operator assets and actions, pinned to the loopback origin by default', async () => withFixture(async rootDir => {
  const key = randomBytes(32).toString('hex');
  const deckDir = join(rootDir, 'demo');
  await saveDeck(deckDir, emptyDeck('Test Deck'));
  await mkdir(join(deckDir, 'assets'));
  await writeFile(join(deckDir, 'assets', 'marker.html'), '<script>deckScript()</script>');
  const server = await startCollabServer({ rootDir, host: '127.0.0.1', port: 0, bridgeOperator: operatorConfig(key) });
  const base = `http://127.0.0.1:${server.bridgeOperatorPort}`;
  try {
    expect(server.bridgeOperatorOrigin).toBe(base);
    const main = `http://127.0.0.1:${server.port}`;
    expect((await fetch(`${main}/decks/demo/assets/marker.html`)).status).toBe(200);
    const page = await fetch(base);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await page.text()).not.toContain(key);
    for (const path of ['/api/bridges', '/api/deck?deck=demo', '/decks/demo/assets/marker.html', '/assets/marker.html', '/present.html?deck=demo', '/?deck=demo', '/ws?deck=demo']) {
      expect((await fetch(`${base}${path}`)).status, path).toBe(404);
    }
    const upgradeStatus = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.bridgeOperatorPort}/`);
      socket.once('open', () => { socket.terminate(); reject(new Error('Operator accepted a WebSocket')); });
      socket.once('unexpected-response', (_, response) => { response.resume(); resolve(response.statusCode ?? 0); });
      socket.once('error', reject);
    });
    expect(upgradeStatus).toBe(404);
    const preflight = await fetch(`${base}/api/bridges/stop`, { method: 'OPTIONS', headers: { origin: main, 'access-control-request-method': 'POST' } });
    expect(preflight.status).toBe(404);
    expect(preflight.headers.has('access-control-allow-origin')).toBe(false);
    const id = randomUUID();
    expect((await operate(base, 'preview', [id], key, main)).status).toBe(403);
    expect((await operate(base, 'preview', [id], key, 'null')).status).toBe(403);
    expect((await operate(base, 'preview', [id], key, `${base}/`)).status).toBe(403);
    expect((await operate(base, 'preview', ['not-a-connection-id'], key, base)).status).toBe(400);
    expect(await (await operate(base, 'preview', [id], key, base)).json()).toEqual({ count: 0, bridges: [] });
  } finally { await server.close(); }
  await expect(fetch(base)).rejects.toThrow();
}));

it('refuses to configure the standalone operator listener when access control is enabled', async () => withFixture(async rootDir => {
  await expect(startCollabServer({ rootDir, host: '127.0.0.1', port: 0,
    bridgeOperator: operatorConfig(randomBytes(32).toString('hex')),
    accessControl: { admin: 'admin@example.test' },
  }).then(server => server.close())).rejects.toThrow(/access control/i);
}));

it('requires encrypted browser transport for remote operators and keeps the backend on loopback', async () => withFixture(async rootDir => {
  const key = randomBytes(32).toString('hex');
  for (const [bridgeOperator, error] of [
    [{ ...operatorConfig(key), origin: 'http://operator.example.test' }, /HTTPS/i],
    [{ ...operatorConfig(key), host: '0.0.0.0', origin: 'https://operator.example.test' }, /loopback/i],
    [{ ...operatorConfig(key), origin: 'http://127.0.0.1' }, /listener port/i],
  ] as const) {
    await expect(startCollabServer({ rootDir, host: '127.0.0.1', port: 0, bridgeOperator })
      .then(server => server.close())).rejects.toThrow(error);
  }
}));

it('reserves the operator authority for the operator listener only', async () => withFixture(async rootDir => {
  const origin = 'https://operator.example.test';
  const key = randomBytes(32).toString('hex');
  const deckDir = join(rootDir, 'demo');
  await saveDeck(deckDir, emptyDeck('Test Deck'));
  await mkdir(join(deckDir, 'assets'));
  await writeFile(join(deckDir, 'assets', 'marker.html'), '<p>deck content</p>');
  const server = await startCollabServer({ rootDir, host: '127.0.0.1', port: 0,
    bridgeOperator: { ...operatorConfig(key), origin } });
  const asset = '/decks/demo/assets/marker.html';
  const reach = (port: number, path: string, host: string, origin?: string, proto?: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
    const body = origin ? JSON.stringify({ ids: [randomUUID()] }) : undefined;
    const headers = { host, ...(proto ? { 'x-forwarded-proto': proto } : {}),
      ...(body ? { origin, 'x-deckwerk-bridge-stop': key,
      'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) };
    request({ host: '127.0.0.1', port, path, headers, method: body ? 'POST' : 'GET' }, response => {
      let text = '';
      response.setEncoding('utf8').on('data', chunk => { text += chunk; })
        .on('end', () => resolve({ status: response.statusCode ?? 0, text })).on('error', reject);
    }).on('error', reject).end(body);
  });
  const status = async (...args: Parameters<typeof reach>) => (await reach(...args)).status;
  try {
    expect(server.bridgeOperatorOrigin).toBe(origin);
    expect(await status(server.port, asset, `127.0.0.1:${server.port}`)).toBe(200);
    expect(await status(server.port, asset, 'operator.example.test')).toBe(421);
    expect(await status(server.port, asset, 'OPERATOR.EXAMPLE.TEST:443')).toBe(421);
    expect(await status(server.bridgeOperatorPort!, '/', 'operator.example.test', undefined, 'https')).toBe(200);
    expect(await status(server.bridgeOperatorPort!, '/', 'editor.example.test')).toBe(421);
    expect(await status(server.bridgeOperatorPort!, '/api/bridges/preview', 'operator.example.test', origin, 'https')).toBe(200);
    expect(await status(server.bridgeOperatorPort!, '/api/bridges/preview', 'operator.example.test', 'https://editor.example.test', 'https')).toBe(403);
    for (const proto of [undefined, 'http', 'https, http']) {
      expect(await status(server.bridgeOperatorPort!, '/', 'operator.example.test', undefined, proto)).toBe(421);
      expect(await status(server.bridgeOperatorPort!, '/operator.js', 'operator.example.test', undefined, proto)).toBe(421);
    }
    // If the browser is mistakenly served the original files on another
    // origin, its own guard must still not expose entry or send the key.
    const page = await reach(server.bridgeOperatorPort!, '/', 'operator.example.test', undefined, 'https');
    const script = await reach(server.bridgeOperatorPort!, '/operator.js', 'operator.example.test', undefined, 'https');
    expect(script.status).toBe(200);
    for (const view of ['http://operator.example.test', 'https://editor.example.test', origin]) {
      const dom = new JSDOM(page.text, { url: `${view}/#${randomUUID()}`, runScripts: 'outside-only' });
      try {
        const fetch = vi.fn(async () => new Response(JSON.stringify({ count: 0, bridges: [] })));
        dom.window.fetch = fetch;
        const form = dom.window.document.querySelector<HTMLFormElement>('#unlock')!;
        const input = dom.window.document.querySelector<HTMLInputElement>('#key')!;
        expect(form.hidden).toBe(true);
        expect(input.disabled).toBe(true);
        dom.window.eval(script.text);
        expect(form.hidden).toBe(view !== origin);
        expect(input.disabled).toBe(view !== origin);
        input.value = key;
        form.dispatchEvent(new dom.window.SubmitEvent('submit', { cancelable: true }));
        expect(fetch).toHaveBeenCalledTimes(view === origin ? 1 : 0);
      } finally { dom.window.close(); }
    }
    await expect(new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws?deck=demo`, { headers: { host: 'operator.example.test' } });
      socket.once('open', () => { socket.terminate(); reject(new Error('Editor accepted an upgrade on the operator authority')); });
      socket.once('error', () => resolve());
    })).resolves.toBeUndefined();
  } finally { await server.close(); }
}));

it('drains a committed HTTP save and stamps its slide ID before shutdown', async () => withFixture(async root => {
  const key = randomBytes(32).toString('hex');
  await saveDeck(join(root, 'decks/demo'), emptyDeck('Compile while stopping'));
  const server = await startCollabServer({ rootDir: join(root, 'decks'), host: '127.0.0.1', port: 0, bridgeOperator: operatorConfig(key), localAgents: new LocalAgentRegistry() });
  const base = `http://127.0.0.1:${server.port}`;
  const mirror = join(root, 'mirror');
  const path = join(mirror, 'edit/add.html');
  const localAsset = join(mirror, 'assets/unsubmitted.png');
  let releaseAsset!: () => void;
  let assetReadStarted = false;
  const assetReadGate = new Promise<void>(resolve => { releaseAsset = resolve; });
  assetRead.path = localAsset;
  assetRead.beforeReturn = async () => { assetReadStarted = true; await assetReadGate; };
  let assetUpload: Promise<Response> | undefined;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let receivedStatus = 0;
  const bridge = connectAgentBridge({ url: `${base}/?deck=demo&agent=participant-save`, dir: mirror, io: { cwd: root, out: () => {}, err: () => {} },
    fetch: async (url, options) => {
      const request = fetch(url, options);
      if (options?.method === 'PUT' && new URL(String(url)).searchParams.get('path') === 'assets/unsubmitted.png') assetUpload = request;
      const response = await request;
      if (String(url).includes('/api/agent-mirror/sync-html')) {
        receivedStatus = response.status;
        await gate;
      }
      return response;
    },
  });
  const completedBeforeSave = () => Promise.race([bridge.stopped.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 200))]);
  const getDeck = async () => (await fetch(`${base}/api/deck?deck=demo`)).json();
  const list = async (): Promise<Overview> => (await fetch(`${base}/api/bridges`)).json();
  try {
    await bridge.ready;
    await writeFile(path, '<section class="slide"><h1 class="role-title">Stop with a save in flight</h1></section>');
    await expect.poll(() => receivedStatus, { timeout: 12000 }).toBe(200);
    const committed = await getDeck();
    expect(committed.slides).toHaveLength(2);
    await writeFile(localAsset, 'not yet submitted');
    await expect.poll(() => assetReadStarted).toBe(true);
    const operator = server.bridgeOperatorOrigin!;
    const stop = await operate(operator, 'stop', [(await list()).bridges[0].stopId!], key, operator);
    expect(stop.status).toBe(202);
    await expect.poll(async () => (await list()).bridges.length).toBe(0);
    releaseAsset();
    // Concurrent local stop runs the same close path as the CLI signal handler.
    const localStop = bridge.close();
    expect(await Promise.race([localStop.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 200))])).toBe(false);
    expect(await completedBeforeSave()).toBe(false);
    expect(assetUpload, 'a local asset read must not turn into a new upload after Stop').toBeUndefined();
    release();
    await Promise.all([localStop, bridge.stopped]);
    const stamped = await readFile(path, 'utf8');
    expect(stamped).toContain(`data-slide-id="${committed.slides[1].id}"`);
    const retry = await fetch(`${base}/api/agent-mirror/sync-html?deck=demo&agentSession=participant-save`, {
      method: 'POST', headers: { 'x-deckwerk-bridge': '1', 'content-type': 'text/html' }, body: stamped,
    });
    expect(retry.status).toBe(200);
    expect((await getDeck()).slides.map((s: { id: string }) => s.id)).toEqual(committed.slides.map((s: { id: string }) => s.id));
  } finally {
    release();
    releaseAsset();
    assetRead.path = '';
    assetRead.beforeReturn = undefined;
    await assetUpload?.catch(() => undefined);
    await bridge.close();
    await server.close();
  }
}), 22000);
