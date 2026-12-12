// Saved Sweeper — engine. Injected into the user's instagram.com tab as a
// content script, so requests go out with the user's own session cookies.
// Talks to Instagram's web API directly (no clicking through posts).
(() => {
  if (window.__savedSweeper) return; // already injected into this tab
  window.__savedSweeper = true;

  const APP_ID = "936619743392459"; // Instagram web app id, sent by instagram.com itself
  const SPEEDS = {
    careful: { min: 3000, max: 6000, breakEvery: 40, breakMin: 45000, breakMax: 90000 },
    normal:  { min: 1500, max: 3000, breakEvery: 60, breakMin: 30000, breakMax: 60000 },
    fast:    { min: 800,  max: 1500, breakEvery: 80, breakMin: 20000, breakMax: 40000 },
  };
  const BACKOFF_S = [60, 180, 600]; // waits after HTTP 429, then give up

  let active = null; // { runId, stop: bool, wake: fn|null }

  // ---------- small helpers ----------
  const rand = (a, b) => a + Math.random() * (b - a);
  class Fatal extends Error { constructor(kind, msg) { super(msg); this.kind = kind; } }
  class Stopped extends Error {}

  function sleep(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() { clearTimeout(t); if (active) active.wake = null; resolve(); }
      if (active) active.wake = done;
    });
  }
  function checkStop() { if (!active || active.stop) throw new Stopped(); }
  async function pause(ms) { await sleep(ms); checkStop(); }

  function csrf() {
    const m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : "";
  }
  function wwwClaim() {
    try { return sessionStorage.getItem("www-claims-v2") || "0"; } catch { return "0"; }
  }
  function viewerId() {
    const m = document.cookie.match(/(?:^|;\s*)ds_user_id=([^;]+)/);
    return m ? m[1] : null;
  }

  async function api(path, { method = "GET", form = null } = {}) {
    const headers = {
      "X-IG-App-ID": APP_ID,
      "X-Requested-With": "XMLHttpRequest",
      "X-IG-WWW-Claim": wwwClaim(),
    };
    let body;
    if (method === "POST") {
      headers["X-CSRFToken"] = csrf();
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(form || {}).toString();
    }
    let res;
    try {
      res = await fetch(location.origin + path, { method, headers, body, credentials: "include" });
    } catch {
      return { status: 0, ok: false, data: null, retryAfter: null };
    }
    const text = await res.text().catch(() => "");
    let data = parseJson(text);
    return { status: res.status, ok: res.ok, data, text: text.slice(0, 4000), retryAfter: res.headers.get("Retry-After") };
  }

  // Instagram IDs are 19-digit numbers, too big for a JS number. Quote any
  // bare 16+ digit integer before parsing so IDs survive exactly.
  function parseJson(text) {
    try { return JSON.parse(text.replace(/([:\[,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, '$1"$2"')); } catch {}
    try { return JSON.parse(text); } catch { return null; }
  }

  function classify(r) {
    const d = r.data || {};
    if (r.status === 429) return "rate";
    const blob = r.text || "";
    if (d.feedback_required || d.spam || d.message === "feedback_required" ||
        /action blocked|temporarily blocked|restrict(ed)? (certain activity|your account)/i.test(blob)) return "blocked";
    if (/1675004|rate limit exceeded|"code":\s*1675002/i.test(blob)) return "rate";
    if (/"code":\s*1357001|not logged in|login_required/i.test(blob)) return "auth";
    if (r.status === 401 || d.message === "login_required" || d.require_login) return "auth";
    if (r.ok && d.status === "ok") return "ok";
    if (r.status === 0 || r.status >= 500) return "transient";
    return "fail";
  }

  // Run an API call with retry/backoff. Returns the response on "ok" or "fail";
  // throws Fatal for blocks/auth/exhausted rate limits.
  async function call(fn) {
    let rateHits = 0, transient = 0;
    for (;;) {
      checkStop();
      const r = await fn();
      const kind = classify(r);
      if (kind === "ok" || kind === "fail") return { ...r, kind };
      if (kind === "blocked") throw new Fatal("blocked", "Instagram blocked this action on your account (Action Blocked). Stopped to protect the account. Wait a day or two before trying again.");
      if (kind === "auth") throw new Fatal("auth", "You seem to be logged out of Instagram. Log in and start again.");
      if (kind === "rate") {
        if (rateHits >= BACKOFF_S.length) throw new Fatal("rate", "Instagram kept rate-limiting requests. Stopped — wait about an hour, then start again.");
        let wait = BACKOFF_S[rateHits++];
        const ra = parseInt(r.retryAfter || "", 10);
        if (Number.isFinite(ra) && ra > 0) wait = Math.min(Math.max(ra, wait), 1800);
        await status(`Rate-limited by Instagram — waiting ${Math.round(wait / 60)} min before retrying…`);
        await pause(wait * 1000);
        await status(null);
        continue;
      }
      // transient
      if (++transient > 3) return { ...r, kind: "fail" };
      await pause(5000 * transient);
    }
  }

  // ---------- state reporting (chrome.storage is shared with popup/background) ----------
  let run = null;
  let lastFlush = 0, flushTimer = null;
  async function flush(force = false) {
    if (!run) return;
    const now = Date.now();
    if (!force && now - lastFlush < 400) {
      if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = null; flush(true); }, 450);
      return;
    }
    lastFlush = now;
    run.updatedAt = now;
    const cutoff = now - 12 * 60 * 1000;
    run.stamps = run.stamps.filter((t) => t >= cutoff).slice(-2000);
    try { await chrome.storage.local.set({ run }); } catch {}
    overlay.update(run);
  }
  async function status(msg) { if (run) { run.message = msg; await flush(true); } }

  // ---------- Instagram data ----------
  function mediaFrom(item) {
    const m = item && (item.media || item);
    if (!m) return null;
    // Prefer string forms of the ID; a numeric pk may have lost precision.
    // IDs look like "<pk>_<ownerId>"; take the pk part.
    const raw = m.strong_id__ || m.id || (m.pk != null ? m.pk : null);
    const pk = raw != null ? String(raw).split("_")[0] : null;
    if (pk && !/^\d+$/.test(pk)) return null;
    return pk ? { pk, code: m.code || null } : null;
  }

  async function fetchPage(target, maxId) {
    const base = target.id
      ? `/api/v1/feed/collection/${encodeURIComponent(target.id)}/posts/`
      : `/api/v1/feed/saved/posts/`;
    const r = await call(() => api(base + (maxId ? `?max_id=${encodeURIComponent(maxId)}` : "")));
    if (r.kind !== "ok") throw new Fatal("feed", `Couldn't load posts for "${target.name}" (HTTP ${r.status}). Instagram may have changed its API.`);
    const items = (r.data.items || []).map(mediaFrom).filter(Boolean);
    return { items, next: r.data.more_available && r.data.next_max_id ? r.data.next_max_id : null };
  }

  // Fallback for accounts where Instagram has retired the list endpoint:
  // read the collection tiles from the Saved page (/<user>/saved/).
  function collectionsFromPage() {
    const out = [], seen = new Set();
    for (const a of document.querySelectorAll('main a[href*="/saved/"], [role="main"] a[href*="/saved/"]')) {
      const m = (a.getAttribute("href") || "").match(/\/saved\/([^/?#]+)\/(\d+)\/?(?:[?#]|$)/);
      if (!m || seen.has(m[2])) continue;
      seen.add(m[2]);
      const label = (a.getAttribute("aria-label") || a.innerText || "").split("\n")[0].trim();
      out.push({ id: m[2], name: label || decodeURIComponent(m[1]).replace(/-/g, " "), count: null });
    }
    return out;
  }

  async function listCollections() {
    try {
      return await listCollectionsApi();
    } catch (e) {
      if (e.fallback === false) throw e;
      const tiles = collectionsFromPage();
      if (tiles.length) return tiles;
      if (!/\/saved\/?$/.test(location.pathname)) {
        throw new Error("Open your Saved page (Profile → Saved), wait for the collections to appear, then click Load collections again.");
      }
      throw new Error("No collections found on this Saved page. If you have some, scroll so they load, then try again.");
    }
  }

  async function listCollectionsApi() {
    const types = encodeURIComponent(JSON.stringify(["MEDIA"]));
    const out = [];
    let maxId = null;
    for (let page = 0; page < 20; page++) {
      const r = await api(`/api/v1/collections/list/?collection_types=${types}${maxId ? `&max_id=${encodeURIComponent(maxId)}` : ""}`);
      const kind = classify(r);
      if (kind !== "ok") {
        const err = (msg, fallback) => Object.assign(new Error(msg), { fallback });
        if (kind === "auth") throw err("You seem to be logged out of Instagram.", false);
        if (kind === "rate") throw err("Instagram is rate-limiting right now. Try again in a few minutes.", false);
        throw err(`Couldn't load collections (HTTP ${r.status}).`, true);
      }
      for (const c of r.data.items || []) {
        const id = c.collection_id != null ? String(c.collection_id) : null;
        if (!id || !/^\d+$/.test(id) || (c.collection_type && c.collection_type !== "MEDIA")) continue;
        out.push({ id, name: String(c.collection_name || "Untitled"), count: c.collection_media_count ?? null });
      }
      if (!r.data.more_available || !r.data.next_max_id) break;
      maxId = r.data.next_max_id;
    }
    return out;
  }

  async function mediaSaveState(pk) {
    const r = await call(() => api(`/api/v1/media/${pk}/info/`));
    const m = r.kind === "ok" && r.data.items && r.data.items[0];
    if (!m) return null;
    return { saved: !!m.has_viewer_saved, collections: (m.saved_collection_ids || []).map(String) };
  }

  // ---------- GraphQL (what instagram.com itself uses for writes) ----------
  // Query IDs change when Instagram redeploys; we read the current ones from
  // the page's own scripts and fall back to these (valid Dec 2026).
  const OPS = {
    unsave: { name: "PolarisAPIUnsavePostMutation", root: "xig_media_unsave", doc: "27203919972607144" },
    save: { name: "PolarisAPISavePostMutation", root: "xig_media_save", doc: "27326721586982367" },
    removeFromCollection: { name: "PolarisAPIEditCollectionRemoveMediaMutation", root: "xig_media_collection_remove_media", doc: "27067931769494869" },
    addToCollection: { name: "PolarisAPIEditCollectionAddMediaMutation", root: "xig_media_collection_add_media", doc: "27261476466806134" },
    deleteCollection: { name: "PolarisAPIDeleteCollectionMutation", root: "xig_media_collection_delete", doc: "27488645427493280" },
  };
  let docsDiscovered = false;
  async function discoverDocIds() {
    if (docsDiscovered) return;
    docsDiscovered = true;
    const urls = [...new Set([...document.scripts].map((s) => s.src)
      .concat(performance.getEntriesByType("resource").map((e) => e.name))
      .filter((u) => /^https:\/\/[^/]*(cdninstagram|fbcdn|instagram)\.[a-z]+\/.*\.js(\?|$)/.test(u)))];
    const want = new Map(Object.values(OPS).map((o) => [o.name, o]));
    const re = /__d\("(PolarisAPI\w+Mutation)_instagramRelayOperation",\[\],\(function\([a-z,]*\)\{[a-z]\.exports="(\d+)"/g;
    for (const u of urls) {
      let t; try { t = await (await fetch(u)).text(); } catch { continue; }
      for (const m of t.matchAll(re)) { const op = want.get(m[1]); if (op) op.doc = m[2]; }
    }
  }

  function pageTokens() {
    const html = [...document.scripts].map((s) => s.textContent || "").join("\n");
    const pick = (re) => (html.match(re) || [])[1] || "";
    return {
      lsd: pick(/"LSD",\[\],\{"token":"([^"]+)"/),
      dtsg: pick(/"DTSGInitialData",\[\],\{"token":"([^"]+)"/),
    };
  }

  let mutationSeq = 0;
  async function gql(opKey, input) {
    const op = OPS[opKey];
    const { lsd, dtsg } = pageTokens();
    const user = viewerId() || "0";
    let jz = 0; for (const ch of dtsg) jz += ch.charCodeAt(0);
    const form = {
      av: user, __user: "0", __a: "1", fb_dtsg: dtsg, jazoest: `2${jz}`, lsd,
      fb_api_caller_class: "RelayModern", fb_api_req_friendly_name: op.name,
      variables: JSON.stringify({ input: { ...input, actor_id: user, client_mutation_id: String(++mutationSeq) } }),
      server_timestamps: "true", doc_id: op.doc,
    };
    let res;
    try {
      res = await fetch(location.origin + "/api/graphql", {
        method: "POST", credentials: "include",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-CSRFToken": csrf(), "X-IG-App-ID": APP_ID, "X-FB-LSD": lsd, "X-FB-Friendly-Name": op.name,
        },
        body: new URLSearchParams(form).toString(),
      });
    } catch {
      return { status: 0, ok: false, data: null, text: "", retryAfter: null };
    }
    const text = (await res.text().catch(() => "")).replace(/^for \(;;\);/, "");
    const data = parseJson(text);
    // Normalise to the REST-style shape classify() understands.
    const rootVal = data && data.data ? data.data[op.root] : null;
    const good = res.ok && rootVal != null && !(data.errors && data.errors.length) &&
      (opKey !== "deleteCollection" || rootVal.did_delete !== false);
    return {
      status: res.status, ok: res.ok, retryAfter: res.headers.get("Retry-After"), text: text.slice(0, 4000),
      data: good ? { status: "ok" } : { status: "fail", ...(data || {}) },
    };
  }

  // ---------- unsave operations ----------
  let restUnsaveDead = false;
  async function fullUnsave(pk) {
    const r = await call(() => gql("unsave", { media_id: pk }));
    if (r.kind === "ok") return true;
    if (restUnsaveDead) return false;
    const r2 = await call(() => api(`/api/v1/web/save/${pk}/unsave/`, { method: "POST" }));
    if (r2.status === 404) restUnsaveDead = true;
    return r2.kind === "ok";
  }

  // Remove a post from ONE collection, keeping it in All posts. Verified on the
  // first post of each run before trusting it for the rest.
  let removeVerified = false;

  async function stillInCollection(target, pk) {
    const st = await mediaSaveState(pk);
    if (st && st.collections.length) return { saved: st.saved, inColl: st.collections.includes(String(target.id)) };
    const page = await fetchPage(target, null);
    return { saved: st ? st.saved : true, inColl: page.items.some((m) => m.pk === pk) };
  }

  async function removeFromCollection(target, pk) {
    const r = await call(() => gql("removeFromCollection", { collection_id: String(target.id), media_id: pk }));
    if (r.kind !== "ok") return false;
    if (removeVerified) return true;
    await pause(1500);
    const v = await stillInCollection(target, pk);
    if (!v.saved) {
      // Went too far: the post left All posts too. Put it back and refuse.
      await call(() => gql("save", { media_id: pk }));
      await call(() => gql("addToCollection", { collection_id: String(target.id), media_id: pk }));
      throw new Fatal("selective", "Instagram wouldn't remove a post from just this collection without unsaving it everywhere. Stopped. Turn on \"Unsave everywhere\" if that's what you want.");
    }
    if (v.inColl) throw new Fatal("selective", "Instagram accepted the request but the post is still in the collection. Stopped — Instagram may have changed something.");
    removeVerified = true;
    return true;
  }

  async function deleteCollection(target) {
    // Server counts lag behind removals; re-check a few times.
    for (let i = 0; i < 3; i++) {
      await pause(4000);
      const page = await fetchPage(target, null);
      if (page.items.length === 0) {
        const r = await call(() => gql("deleteCollection", { collection_id: String(target.id) }));
        if (r.kind === "ok") return "deleted";
        const r2 = await call(() => api(`/api/v1/collections/${encodeURIComponent(target.id)}/delete/`, {
          method: "POST", form: { module_name: "collection_settings" },
        }));
        return r2.kind === "ok" ? "deleted" : "failed";
      }
    }
    return "not-empty";
  }

  // ---------- main loop ----------
  async function processTarget(target, cfg, pace) {
    const done = new Set(), failed = new Set();
    let removedHere = 0;
    for (let pass = 0; pass < 4; pass++) {
      let maxId = null, progressed = 0;
      do {
        checkStop();
        const { items, next } = await fetchPage(target, maxId);
        for (const m of items) {
          if (done.has(m.pk) || failed.has(m.pk)) continue;
          checkStop();
          if (cfg.limit > 0 && run.count >= cfg.limit) return { removedHere, limitHit: true };
          const ok = cfg.mode === "collections" && !cfg.unsaveEverywhere
            ? await removeFromCollection(target, m.pk)
            : await fullUnsave(m.pk);
          if (ok) {
            done.add(m.pk); progressed++; removedHere++;
            run.count++; run.stamps.push(Date.now());
            flush();
          } else {
            failed.add(m.pk); run.failed++;
            if (run.failed >= 15 && run.failed > run.count) {
              throw new Fatal("fail", "Most unsave requests are failing. Instagram may have changed its API — stopped.");
            }
          }
          if (pace.breakEvery && run.count > 0 && run.count % pace.breakEvery === 0 && ok) {
            const b = rand(pace.breakMin, pace.breakMax);
            await status(`Short break to stay under Instagram's limits (${Math.round(b / 1000)}s)…`);
            await pause(b);
            await status(null);
          } else {
            await pause(rand(pace.min, pace.max));
          }
        }
        maxId = next;
      } while (maxId);
      if (progressed === 0) break; // a clean pass found nothing new
    }
    return { removedHere, limitHit: false };
  }

  async function start(cfg) {
    if (active) return { ok: false, error: "A run is already going in this tab." };
    const pace = SPEEDS[cfg.speed] || SPEEDS.normal;
    const targets = cfg.mode === "all" ? [{ id: null, name: "All posts" }] : (cfg.collections || []);
    if (!targets.length) return { ok: false, error: "Pick at least one collection." };
    active = { runId: cfg.runId, stop: false, wake: null };
    removeVerified = false;
    run = {
      runId: cfg.runId, status: "running", count: 0, failed: 0, stamps: [],
      startedAt: Date.now(), updatedAt: Date.now(), message: null, current: null,
      mode: cfg.mode, unsaveEverywhere: !!cfg.unsaveEverywhere,
      scope: targets.map((t) => t.name).join(", "),
      total: cfg.mode === "collections" && targets.every((t) => t.count != null)
        ? targets.reduce((a, t) => a + t.count, 0) : null,
      limit: cfg.limit || 0, viewer: viewerId(), log: [],
    };
    overlay.show();
    await flush(true);
    (async () => {
      let final = "finished", msg = null;
      try {
        try { await status("Getting ready…"); await discoverDocIds(); await status(null); } catch {}
        for (const target of targets) {
          run.current = target.name; await flush(true);
          const { removedHere, limitHit } = await processTarget(target, cfg, pace);
          const entry = { name: target.name, removed: removedHere };
          if (limitHit) { run.log.push(entry); msg = `Reached your limit of ${cfg.limit}.`; break; }
          if (cfg.deleteEmpty && target.id) {
            await status(`Checking whether "${target.name}" is empty…`);
            entry.folder = await deleteCollection(target);
            await status(null);
          }
          run.log.push(entry);
        }
      } catch (e) {
        if (e instanceof Stopped) final = "stopped";
        else { final = "error"; msg = e.message || String(e); }
      }
      run.status = final;
      run.current = null;
      if (final === "finished" && !msg) {
        const deleted = run.log.filter((l) => l.folder === "deleted").map((l) => l.name);
        const kept = run.log.filter((l) => l.folder && l.folder !== "deleted").map((l) => l.name);
        msg = cfg.mode === "collections" && !cfg.unsaveEverywhere
          ? `Done — removed ${run.count} post${run.count === 1 ? "" : "s"} from ${targets.length === 1 ? "the collection" : "the collections"} (still in All posts).`
          : `Done — unsaved ${run.count} post${run.count === 1 ? "" : "s"}.`;
        if (deleted.length) msg += ` Deleted empty collection${deleted.length > 1 ? "s" : ""}: ${deleted.join(", ")}.`;
        if (kept.length) msg += ` Kept (not empty): ${kept.join(", ")}.`;
      }
      if (final === "stopped") msg = `Stopped after ${run.count} post${run.count === 1 ? "" : "s"}.`;
      if (run.failed) msg += ` ${run.failed} post${run.failed === 1 ? "" : "s"} couldn't be unsaved.`;
      run.message = msg;
      await flush(true);
      try {
        const { history = [] } = await chrome.storage.local.get("history");
        history.unshift({ t: Date.now(), count: run.count, status: final, scope: run.scope, ms: Date.now() - run.startedAt });
        await chrome.storage.local.set({ history: history.slice(0, 15) });
      } catch {}
      overlay.finish(run);
      active = null;
    })();
    return { ok: true };
  }

  function stop() {
    if (!active) return false;
    active.stop = true;
    if (active.wake) active.wake();
    return true;
  }

  // ---------- on-page overlay ----------
  const overlay = (() => {
    let host, root, els = {};
    function show() {
      if (host) host.remove();
      host = document.createElement("div");
      host.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:2147483646;";
      root = host.attachShadow({ mode: "closed" });
      root.innerHTML = `
        <style>
          .card{font:13px/1.35 -apple-system,Segoe UI,Roboto,sans-serif;color:#f4f4f6;background:#16161e;border:1px solid #33334a;
            border-radius:14px;padding:10px 12px;display:flex;align-items:center;gap:10px;box-shadow:0 8px 28px rgba(0,0,0,.45);min-width:210px}
          .broom{font-size:24px;display:inline-block;animation:sweep .7s ease-in-out infinite alternate;transform-origin:50% 90%}
          .done .broom{animation:none}
          @keyframes sweep{from{transform:rotate(-18deg)}to{transform:rotate(18deg)}}
          @media (prefers-reduced-motion:reduce){.broom{animation:none}}
          .n{font-size:18px;font-weight:800;font-variant-numeric:tabular-nums}
          .s{color:#a3a3b5;font-size:11px;max-width:220px}
          button{margin-left:auto;background:#2a1b22;color:#ffb3bc;border:1px solid #6b2a36;border-radius:8px;padding:5px 9px;font-weight:700;cursor:pointer}
          button:hover{background:#c22b3e;color:#fff}
        </style>
        <div class="card" part="card"><span class="broom">🧹</span>
          <div><div class="n">0</div><div class="s">Starting…</div></div>
          <button type="button">Stop</button></div>`;
      els.card = root.querySelector(".card");
      els.n = root.querySelector(".n");
      els.s = root.querySelector(".s");
      els.btn = root.querySelector("button");
      els.btn.onclick = () => {
        if (active) { stop(); els.btn.textContent = "Stopping…"; } else hide();
      };
      document.documentElement.appendChild(host);
    }
    function update(r) {
      if (!host) return;
      els.n.textContent = `${r.count} unsaved`;
      els.s.textContent = r.message || (r.current ? `Working on ${r.current}` : "");
    }
    function finish(r) {
      if (!host) return;
      update(r);
      els.card.classList.add("done");
      els.btn.textContent = "Close";
      setTimeout(hide, 20000);
    }
    function hide() { if (host) { host.remove(); host = null; } }
    return { show, update, finish };
  })();

  // ---------- messages from popup/background ----------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return false;
    if (msg.type === "ping") { sendResponse({ alive: true, running: !!active, runId: active && active.runId }); return false; }
    if (msg.type === "stop") { sendResponse({ ok: stop() }); return false; }
    if (msg.type === "start") { start(msg.config || {}).then(sendResponse); return true; }
    if (msg.type === "listCollections") {
      listCollections().then((c) => sendResponse({ ok: true, collections: c, viewer: viewerId() }))
        .catch((e) => sendResponse({ ok: false, error: e.message || String(e) }));
      return true;
    }
    return false;
  });
})();
