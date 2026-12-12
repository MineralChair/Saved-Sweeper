// Saved Sweeper — background service worker.
// Injects the engine into the Instagram tab, keeps the run state honest when
// the tab is closed or reloaded, and shows progress on the toolbar badge.

const IG_RX = /^https:\/\/(www\.)?instagram\.com\//i;

async function inject(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ["runner.js"] });
}

async function sendToTab(tabId, msg) {
  try { return await chrome.tabs.sendMessage(tabId, msg); } catch { return null; }
}

async function markEnded(reason) {
  const { run } = await chrome.storage.local.get("run");
  if (run && run.status === "running") {
    run.status = "stopped";
    run.message = `${reason} Unsaved ${run.count} before it ended — start again to continue.`;
    run.updatedAt = Date.now();
    await chrome.storage.local.set({ run });
    const { history = [] } = await chrome.storage.local.get("history");
    history.unshift({ t: Date.now(), count: run.count, status: "stopped", scope: run.scope, ms: Date.now() - run.startedAt });
    await chrome.storage.local.set({ history: history.slice(0, 15) });
  }
  await restoreDiscard();
}

async function restoreDiscard() {
  const { runTab } = await chrome.storage.local.get("runTab");
  if (runTab && runTab.id != null) {
    try { await chrome.tabs.update(runTab.id, { autoDiscardable: runTab.autoDiscardable !== false }); } catch {}
  }
  await chrome.storage.local.remove("runTab");
}

// Is the stored "running" state backed by a live engine?
async function verifyRun() {
  const { run, runTab } = await chrome.storage.local.get(["run", "runTab"]);
  if (!run || run.status !== "running") return run || null;
  const pong = runTab ? await sendToTab(runTab.id, { type: "ping" }) : null;
  if (!pong || !pong.running || pong.runId !== run.runId) {
    await markEnded("The Instagram tab was closed or reloaded.");
  }
  return (await chrome.storage.local.get("run")).run;
}

async function handleStart(tabId, config) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !IG_RX.test(tab.url || "")) return { ok: false, error: "Open instagram.com in this tab first." };
  const current = await verifyRun();
  if (current && current.status === "running") return { ok: false, error: "A run is already in progress." };

  await inject(tabId);
  const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await chrome.storage.local.set({ runTab: { id: tabId, autoDiscardable: tab.autoDiscardable } });
  // Keep Chrome from discarding the tab mid-run to save memory.
  try { await chrome.tabs.update(tabId, { autoDiscardable: false }); } catch {}
  const res = await sendToTab(tabId, { type: "start", config: { ...config, runId } });
  if (!res || !res.ok) {
    await restoreDiscard();
    return { ok: false, error: (res && res.error) || "Couldn't start in the Instagram tab. Reload it and try again." };
  }
  return { ok: true };
}

async function handleStop() {
  const { runTab } = await chrome.storage.local.get("runTab");
  const res = runTab ? await sendToTab(runTab.id, { type: "stop" }) : null;
  if (!res || !res.ok) await markEnded("Stopped.");
  return { ok: true };
}

async function handleCollections(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !IG_RX.test(tab.url || "")) return { ok: false, error: "Open instagram.com in this tab first." };
  try { await inject(tabId); } catch { return { ok: false, error: "Couldn't access the Instagram tab. Reload it and try again." }; }
  return (await sendToTab(tabId, { type: "listCollections" })) || { ok: false, error: "No response from the Instagram tab." };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || sender.tab) return false; // popup only
  const handlers = {
    start: () => handleStart(msg.tabId, msg.config),
    stop: () => handleStop(),
    collections: () => handleCollections(msg.tabId),
    verify: () => verifyRun().then((run) => ({ run })),
  };
  const h = handlers[msg && msg.type];
  if (!h) return false;
  h().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
  return true;
});

// Run tab closed, or navigated to a full page load (content script dies).
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const { runTab } = await chrome.storage.local.get("runTab");
  if (runTab && runTab.id === tabId) await markEnded("The Instagram tab was closed.");
});
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== "loading") return;
  const { runTab, run } = await chrome.storage.local.get(["runTab", "run"]);
  if (!runTab || runTab.id !== tabId || !run || run.status !== "running") return;
  // Instagram's in-app navigation doesn't kill the script; a real reload does.
  setTimeout(() => verifyRun(), 1500);
});

// Toolbar badge mirrors the run.
let badgeTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.run) return;
  const run = changes.run.newValue;
  clearTimeout(badgeTimer);
  if (!run) { chrome.action.setBadgeText({ text: "" }); return; }
  if (run.status === "running") {
    chrome.action.setBadgeBackgroundColor({ color: "#7c5cff" });
    chrome.action.setBadgeText({ text: run.count > 999 ? `${Math.floor(run.count / 1000)}k` : String(run.count || "…") });
  } else {
    chrome.action.setBadgeBackgroundColor({ color: run.status === "finished" ? "#16a34a" : "#dc2626" });
    chrome.action.setBadgeText({ text: run.status === "finished" ? "✓" : "!" });
    badgeTimer = setTimeout(() => chrome.action.setBadgeText({ text: "" }), 20000);
    if (run.status !== "running") restoreDiscard();
  }
});

// After a browser/extension restart nothing can still be running.
chrome.runtime.onStartup.addListener(() => markEnded("The browser restarted."));
