// Saved Sweeper — popup UI. All run state lives in chrome.storage.local
// ("run", "history"), written by the engine in the Instagram tab.
const $ = (id) => document.getElementById(id);
const IG_RX = /^https:\/\/(www\.)?instagram\.com\//i;

let tab = null;
let mode = "all";
let collections = [];
let selected = new Set();
let run = null;
let confirmArmed = false, confirmTimer = null;

const send = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, (r) => { void chrome.runtime.lastError; res(r || null); }));
const fmtTime = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
};
const ago = (t) => {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString();
};

// ---------- preferences ----------
async function loadPrefs() {
  const { prefs = {}, collectionsCache = null } = await chrome.storage.local.get(["prefs", "collectionsCache"]);
  setMode(prefs.mode || "all", false);
  $("everywhere").checked = !!prefs.everywhere;
  $("delete-empty").checked = prefs.deleteEmpty !== false;
  $("limit").value = prefs.limit ? String(prefs.limit) : "";
  $("speed").value = prefs.speed || "normal";
  selected = new Set(prefs.selected || []);
  if (collectionsCache && Array.isArray(collectionsCache.items)) {
    collections = collectionsCache.items;
    renderList();
  }
}
function savePrefs() {
  chrome.storage.local.set({ prefs: {
    mode, everywhere: $("everywhere").checked, deleteEmpty: $("delete-empty").checked,
    limit: parseInt($("limit").value, 10) || 0, speed: $("speed").value, selected: [...selected],
  } });
}

function setMode(m, save = true) {
  mode = m;
  document.querySelectorAll(".seg button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.mode === m)));
  $("pane-all").hidden = m !== "all";
  $("pane-collections").hidden = m !== "collections";
  disarm();
  if (save) savePrefs();
}

// ---------- collections ----------
function renderList() {
  const list = $("list");
  list.textContent = "";
  if (!collections.length) {
    const d = document.createElement("div");
    d.className = "empty";
    d.textContent = "No collections found. You can still use All saved posts.";
    list.appendChild(d);
    return;
  }
  for (const c of collections) {
    const label = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = selected.has(c.id);
    cb.addEventListener("change", () => { cb.checked ? selected.add(c.id) : selected.delete(c.id); syncSelectAll(); savePrefs(); disarm(); });
    const name = document.createElement("span");
    name.textContent = c.name;
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = c.count != null ? String(c.count) : "";
    label.append(cb, name, count);
    list.appendChild(label);
  }
  // Drop selections that no longer exist.
  const ids = new Set(collections.map((c) => c.id));
  selected = new Set([...selected].filter((id) => ids.has(id)));
  syncSelectAll();
}
function syncSelectAll() {
  $("select-all").checked = collections.length > 0 && collections.every((c) => selected.has(c.id));
}

async function loadCollections() {
  $("load").disabled = true;
  $("load").textContent = "Loading…";
  const r = await send({ type: "collections", tabId: tab.id });
  $("load").disabled = false;
  $("load").textContent = "↻ Load collections";
  if (!r || !r.ok) { showStatus((r && r.error) || "Couldn't load collections.", "error"); return; }
  collections = r.collections;
  await chrome.storage.local.set({ collectionsCache: { items: collections, viewer: r.viewer, t: Date.now() } });
  renderList();
  savePrefs();
  showStatus(`Loaded ${collections.length} collection${collections.length === 1 ? "" : "s"}.`);
}

// ---------- run display ----------
function showStatus(text, kind = "") {
  $("status").textContent = text;
  $("status").className = `status ${kind}`;
}

function render() {
  const running = run && run.status === "running";
  $("setup").disabled = running;
  $("start").hidden = running;
  $("stop").hidden = !running;
  $("s-count").textContent = run ? String(run.count) : "0";
  tick();
  const bar = $("bar");
  if (running && run.total) {
    bar.classList.remove("indeterminate");
    $("bar-fill").style.width = `${Math.min(100, (run.count / run.total) * 100)}%`;
  } else if (running) {
    bar.classList.add("indeterminate");
    $("bar-fill").style.width = "";
  } else {
    bar.classList.remove("indeterminate");
    $("bar-fill").style.width = run && run.status === "finished" ? "100%" : "0";
  }
  if (!run) { showStatus("Ready."); return; }
  if (running) {
    showStatus(run.message || (run.current ? `Unsaving from ${run.current}…` : "Starting…"));
  } else {
    showStatus(run.message || "Ready.", run.status === "error" ? "error" : run.status === "finished" ? "done" : "");
  }
}

function tick() {
  if (!run || !run.startedAt) { $("s-time").textContent = "0:00"; $("s-rate").textContent = "0"; return; }
  const end = run.status === "running" ? Date.now() : run.updatedAt;
  $("s-time").textContent = fmtTime(end - run.startedAt);
  const recent = (run.stamps || []).filter((t) => t >= end - 60000).length;
  const elapsedMin = (end - run.startedAt) / 60000;
  const rate = elapsedMin < 1 ? (elapsedMin > 0.1 ? run.count / elapsedMin : 0) : recent;
  $("s-rate").textContent = String(Math.round(rate));
}

async function renderHistory() {
  const { history = [] } = await chrome.storage.local.get("history");
  const ul = $("history");
  ul.textContent = "";
  if (!history.length) {
    const li = document.createElement("li");
    li.className = "when";
    li.textContent = "No runs yet.";
    ul.appendChild(li);
    return;
  }
  for (const h of history) {
    const li = document.createElement("li");
    const what = document.createElement("span");
    const icon = h.status === "finished" ? "✓" : h.status === "error" ? "✕" : "■";
    what.textContent = `${icon} ${h.count} from ${h.scope}`;
    const when = document.createElement("span");
    when.className = "when";
    when.textContent = `${fmtTime(h.ms || 0)} · ${ago(h.t)}`;
    li.append(what, when);
    ul.appendChild(li);
  }
}

// ---------- start / stop ----------
function disarm() {
  confirmArmed = false;
  clearTimeout(confirmTimer);
  $("start").textContent = "Start unsaving";
}

async function start() {
  const limit = parseInt($("limit").value, 10) || 0;
  if ($("limit").value && (limit < 0 || !Number.isFinite(limit))) { showStatus("Limit must be a whole number (or empty for all).", "error"); return; }
  const chosen = collections.filter((c) => selected.has(c.id));
  if (mode === "collections" && !chosen.length) { showStatus("Pick at least one collection (Load collections first).", "error"); return; }

  // Destructive action: ask for a second click instead of a blocking dialog.
  if (!confirmArmed) {
    confirmArmed = true;
    const what = mode === "all" ? "ALL saved posts" : `${chosen.length} collection${chosen.length === 1 ? "" : "s"}`;
    $("start").textContent = `Click again to unsave ${what}`;
    confirmTimer = setTimeout(disarm, 5000);
    return;
  }
  disarm();
  $("start").disabled = true;
  const config = {
    mode, limit, speed: $("speed").value,
    collections: mode === "collections" ? chosen : [],
    unsaveEverywhere: mode === "collections" && $("everywhere").checked,
    deleteEmpty: mode === "collections" && $("delete-empty").checked,
  };
  const r = await send({ type: "start", tabId: tab.id, config });
  $("start").disabled = false;
  if (!r || !r.ok) showStatus((r && r.error) || "Couldn't start.", "error");
}

// ---------- boot ----------
document.addEventListener("DOMContentLoaded", async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const r = await send({ type: "verify" });
  run = r && r.run;
  const onIg = tab && IG_RX.test(tab.url || "");
  if (!onIg && !(run && run.status === "running")) {
    $("not-ig").hidden = false;
    $("open-ig").addEventListener("click", () => chrome.tabs.update(tab.id, { url: "https://www.instagram.com/" }).then(() => window.close()));
    return;
  }
  $("app").hidden = false;
  if (!onIg) {
    // A run is going in another tab; let this popup monitor and stop it.
    $("setup").disabled = true;
  }
  await loadPrefs();
  render();
  renderHistory();

  document.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));
  $("load").addEventListener("click", loadCollections);
  $("select-all").addEventListener("change", (e) => {
    selected = e.target.checked ? new Set(collections.map((c) => c.id)) : new Set();
    renderList(); savePrefs(); disarm();
  });
  ["everywhere", "delete-empty", "speed"].forEach((id) => $(id).addEventListener("change", () => { savePrefs(); disarm(); }));
  $("limit").addEventListener("input", () => { savePrefs(); disarm(); });
  $("start").addEventListener("click", start);
  $("stop").addEventListener("click", async () => {
    $("stop").disabled = true; $("stop").textContent = "Stopping…";
    await send({ type: "stop" });
    $("stop").disabled = false; $("stop").textContent = "Stop";
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.run) { run = changes.run.newValue || null; render(); }
    if (changes.history) renderHistory();
  });
  setInterval(tick, 1000);
});
