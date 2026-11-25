// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { mountActiveBridges } from '../src/renderer/collab/activeBridges.js';
it('renders registered bridges and separate participant counts with safe links and truthful empty state', async () => {
  const host = document.createElement('section'); document.body.replaceChildren(host);
  const request = vi.fn(async () => ({ ok: true, json: async () => ({ bridges: [{ id: 'one', deckId: 'nested/demo', title: '<unsafe>', label: 'Agent', host: 'workstation', mirrorPath: '/mirror', status: 'connected', connectedAt: 'now', lastSeenAt: 'now' }], participants: [{ deckId: 'nested/demo', browserParticipants: 2, legacyAgentConnections: 1 }] }) }));
  vi.stubGlobal('fetch', request);
  const stop = mountActiveBridges(host);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(host.textContent).toContain('1 bridge');
  expect(host.textContent).toContain('2 browser participants');
  expect(host.textContent).toContain('1 legacy agent connection');
  expect(host.querySelector('a')?.getAttribute('href')).toBe('/?deck=nested%2Fdemo');
  expect(host.querySelector('unsafe')).toBeNull();
  stop(); vi.unstubAllGlobals();
});

it('preserves keyboard focus on a Stop control across polls and uses the heading when it disappears', async () => {
  vi.useFakeTimers();
  const host = document.createElement('section'); document.body.replaceChildren(host);
  let visible = true;
  vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({
    stopConsole: 'http://127.0.0.1:5802/', bridges: visible ? [{ stopId: 'one', title: 'Fixture', deckId: 'fixture' }] : [], participants: [],
  }) }));
  const stop = mountActiveBridges(host);
  try {
    await vi.advanceTimersByTimeAsync(0);
    const link = host.querySelector<HTMLAnchorElement>('[aria-label="Stop bridge for Fixture"]')!;
    expect(link.href).toBe('http://127.0.0.1:5802/#one');
    expect(link.relList.contains('noopener')).toBe(true);
    expect(link.target).toBe('_blank');
    expect(host.querySelector('input')).toBeNull();
    link.focus();
    await vi.advanceTimersByTimeAsync(2000);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Stop bridge for Fixture');
    visible = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(document.activeElement).toBe(host.querySelector('h3'));
  } finally { stop(); vi.unstubAllGlobals(); vi.useRealTimers(); }
});
