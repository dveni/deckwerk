export interface ActiveBridge {
  id: string; deckId: string; title: string; label: string;
  host: string; mirrorPath: string; connectedAt: string; lastSeenAt: string;
  status: 'connected'; metadataSource: 'client-registration';
  stopId?: string;
}
export interface ActiveBridgesState {
  bridges: ActiveBridge[];
  participants: Array<{ deckId: string; browserParticipants: number; legacyAgentConnections: number }>;
  stopConsole?: string;
}
/** Poll only while mounted; never retain stale private metadata on an error. */
export function mountActiveBridges(host: HTMLElement): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stopLink(text: string, consoleUrl: URL, ids: string[], focusKey: string): HTMLAnchorElement {
    const link = document.createElement('a');
    const target = new URL(consoleUrl);
    target.hash = ids.map(encodeURIComponent).join(',');
    link.href = target.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = text;
    link.dataset.bridgeFocus = focusKey;
    return link;
  }
  const poll = async (): Promise<void> => {
    if (stopped || !host.isConnected) return;
    try {
      const response = await fetch('/api/bridges', { cache: 'no-store' });
      if (!response.ok) throw new Error('Bridge status unavailable');
      const state = await response.json() as ActiveBridgesState;
      if (stopped || !host.isConnected) return;
      const title = document.createElement('h3');
      title.textContent = `Active bridges · ${state.bridges.length} bridge${state.bridges.length === 1 ? '' : 's'}`;
      title.tabIndex = -1;
      title.dataset.bridgeFocus = 'heading';
      const nodes: HTMLElement[] = [title];
      let consoleUrl: URL | undefined;
      try {
        const candidate = new URL(state.stopConsole ?? '');
        if (['http:', 'https:'].includes(candidate.protocol) && candidate.origin !== location.origin
            && candidate.href === `${candidate.origin}/`) consoleUrl = candidate;
      } catch { /* No configured operator console. */ }
      const ids = state.bridges.flatMap(bridge => bridge.stopId ? [bridge.stopId] : []);
      if (consoleUrl && ids.length) {
        const controls = document.createElement('p');
        controls.append(stopLink('Stop all bridges…', consoleUrl, ids, 'all'), ' · Opens the separate operator console.');
        nodes.push(controls);
      }
      if (!state.bridges.length) {
        const empty = document.createElement('p');
        empty.textContent = 'No registered filesystem bridges connected to your authorized decks.';
        nodes.push(empty);
      }
      for (const bridge of state.bridges) {
        const row = document.createElement('p');
        const link = document.createElement('a');
        link.href = `/?deck=${encodeURIComponent(bridge.deckId)}`;
        link.textContent = bridge.title;
        link.dataset.bridgeFocus = `link:${bridge.deckId}:${bridge.id}`;
        const details = document.createElement('span');
        details.textContent = ` — ${bridge.label} · ${bridge.host} · ${bridge.mirrorPath} · connected · last seen ${new Date(bridge.lastSeenAt).toLocaleTimeString()}`;
        row.append(link, details);
        if (consoleUrl && bridge.stopId) {
          const control = stopLink('Stop…', consoleUrl, [bridge.stopId], `stop:${bridge.stopId}`);
          control.setAttribute('aria-label', `Stop bridge for ${bridge.title}`);
          row.append(' ', control);
        } else if (consoleUrl) row.append(' · stop locally or update this bridge');
        nodes.push(row);
      }
      const summary = document.createElement('p');
      const browserCount = state.participants.reduce((n, p) => n + p.browserParticipants, 0);
      const legacyCount = state.participants.reduce((n, p) => n + p.legacyAgentConnections, 0);
      summary.textContent = `${browserCount} browser participants across authorized decks (not a count of agent processes). ${legacyCount} legacy agent connection${legacyCount === 1 ? '' : 's'} without bridge metadata. Host and mirror are client-reported; shell wrappers and additional collaborators sharing a mirror are not separately detected.`;
      nodes.push(summary);
      const active = document.activeElement;
      const focusKey = active instanceof HTMLElement && host.contains(active) ? active.dataset.bridgeFocus : undefined;
      host.replaceChildren(...nodes);
      if (focusKey) {
        const restored = [...host.querySelectorAll<HTMLElement>('[data-bridge-focus]')]
          .find(element => element.dataset.bridgeFocus === focusKey);
        (restored ?? title).focus({ preventScroll: true });
      }
    } catch {
      if (!stopped) host.textContent = 'Bridge status unavailable — previous results cleared.';
    }
    if (!stopped && host.isConnected) timer = setTimeout(() => void poll(), 2000);
  };
  void poll();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
