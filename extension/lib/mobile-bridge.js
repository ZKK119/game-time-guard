// Loopback-only mobile control bridge. Pairing token never grants desktop policy writes.
(() => {
  const SG = globalThis.SG = globalThis.SG || {};
  function activity(clientId, sessions, tabs, browser) {
    const byId = new Map(tabs.map(t => [t.id, t]));
    return { clientId, sessions: Object.values(sessions).flatMap(s => {
      const target = byId.get(s.tabId);
      if (!target || !/^https?:/.test(target.url || '') || new URL(target.url).hostname.toLowerCase() !== s.target) return [];
      return [{ tabId: s.tabId, sessionId: s.sessionId, host: s.target,
        url: target.url, browser, startedAtUtc: new Date(s.startUtcMs).toISOString() }];
    }) };
  }
  async function execute(command, clientId, tracker, tabsApi, now) {
    if (!command || command.clientId !== clientId) return null;
    const result = { commandId: command.commandId, clientId, ok: false, error: '' };
    if (command.action !== 'close-tab' || !Number.isInteger(command.tabId) ||
        typeof command.sessionId !== 'string' || !command.sessionId ||
        !Number.isFinite(Date.parse(command.expiresUtc)) || Date.parse(command.expiresUtc) <= now) {
      result.error = 'command-expired'; return result;
    }
    const session = tracker.sessions[String(command.tabId)];
    if (!session || session.sessionId !== command.sessionId || session.target !== command.host) {
      result.error = 'identity-mismatch'; return result;
    }
    const tab = await tabsApi.get(command.tabId);
    if (!tab || tab.url !== command.url || new URL(tab.url).hostname.toLowerCase() !== command.host) {
      result.error = 'page-changed'; return result;
    }
    // No active-tab restriction: the confirmed game may be in the background.
    try { await tabsApi.remove(command.tabId); result.ok = true; }
    catch (_) { result.error = 'tab-close-failed'; }
    return result;
  }
  SG.MOBILE_BRIDGE = { activity, execute };
})();
