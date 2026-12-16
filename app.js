// SkyFi Order Tracker (web). Runs entirely in the browser.
// The API key is kept in this browser's localStorage and sent only to app.skyfi.com.
// Read-only: only GET /auth/whoami, GET /orders and GET /orders/{id} are used.
(function () {
  "use strict";

  const API = "https://app.skyfi.com/platform-api";
  const KEY_STORE = "skyfiTracker.key";
  const STATE_STORE = "skyfiTracker.state2";
  const OLD_STATE_STORE = "skyfiTracker.state";
  const PAGE_SIZE = 100, MAX_PAGES = 30, LOOKUPS_PER_RUN = 40, LOOKUP_PARALLEL = 3;
  const FULL_W = 340, FULL_H = 540;   // default window size
  const MINI_W = 320, MINI_ROW = 26, MINI_PAD = 14, MINI_MAX_ROWS = 6, MINI_ITEM = 38, MINI_LIST_MAX = 228; // mini mode (always-on-top window content)
  // PROCESSING_COMPLETE is final for orders with no delivery destination; the image is viewable in SkyFi from then on.
  const READY = new Set(["DELIVERY_COMPLETED", "PROCESSING_COMPLETE"]);
  const FAILED = new Set(["PAYMENT_FAILED", "PLATFORM_FAILED", "PROVIDER_FAILED", "PROCESSING_FAILED", "DELIVERY_FAILED"]);
  const STAGES = {
    CREATED: "Order placed", STARTED: "Started", PROVIDER_PENDING: "With provider", PROVIDER_COMPLETE: "Captured",
    PROCESSING_PENDING: "Processing", PROCESSING_COMPLETE: "Available", INTERNAL_IMAGE_PROCESSING_PENDING: "Processing",
    DELIVERY_PENDING: "Delivering", DELIVERY_COMPLETED: "Available",
  };
  const MONTHS = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"];
  const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || "local time";
  let doc = document; // switches to the pop-out window's document while popped out
  const $ = (id) => doc.getElementById(id);
  let pipWin = null, pipKind = null, mini = false, savedSize = null;
  const expanded = new Set();

  // ---------------- storage ----------------
  const blankState = () => ({ orders: {}, items: {}, isolated: [], view: "all", pollMinutes: 1, pollDefault: 1,
    lastChecked: null, lastError: null, account: null, orgIds: [] });
  function store(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) { /* storage blocked */ } }
  function read(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  let key = read(KEY_STORE);
  let state = (() => { try { return { ...blankState(), ...JSON.parse(read(STATE_STORE) || "{}") }; } catch (e) { return blankState(); } })();
  if (state.pollDefault !== 1) { state.pollMinutes = 1; state.pollDefault = 1; } // new default: check every minute
  store(OLD_STATE_STORE, null); // v1 kept a hand-picked list; v2 loads every order
  const save = () => store(STATE_STORE, JSON.stringify(state));
  let busy = false, pollTimer = null, accountChecked = false, lookupRunning = false;

  // ---------------- SkyFi API ----------------
  class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

  async function get(path, params) {
    const url = new URL(API + path);
    if (params) Object.entries(params).forEach(([k, v]) => { if (v != null && v !== "") url.searchParams.set(k, v); });
    let r;
    try {
      r = await fetch(url, { headers: { "X-Skyfi-Api-Key": key, "Accept": "application/json" }, credentials: "omit", cache: "no-store" });
    } catch (e) {
      throw new ApiError(0, "Can't reach SkyFi. Check your connection.");
    }
    if (r.ok) return r.json();
    let detail = "";
    try { const b = await r.json(); detail = typeof b.detail === "string" ? b.detail : (b.message || ""); } catch (e) { /* not json */ }
    if (r.status === 401) throw new ApiError(401, "SkyFi rejected the API key (401). Check it in SkyFi > My Profile > API Keys Management.");
    if (r.status === 403) throw new ApiError(403, "This key doesn't have access to that (403).");
    if (r.status === 429) throw new ApiError(429, "SkyFi is rate-limiting requests (429). It'll retry at the next check.");
    throw new ApiError(r.status, `SkyFi returned HTTP ${r.status}${detail ? ": " + detail : ""}`);
  }
  const orderDetail = (id) => get(`/orders/${encodeURIComponent(id)}`);

  // Every org this key can see (personal + team orgs). Orders placed by teammates are
  // billed to the team org, so each org is listed separately and the results merged.
  async function loadAccount() {
    const me = await get("/auth/whoami");
    state.account = { name: [me.firstName, me.lastName].filter(Boolean).join(" ") || null, email: me.email || null };
    const ids = [me.activeOrgId, me.organizationId, ...(Array.isArray(me.orgIds) ? me.orgIds : [])]
      .concat(Array.isArray(me.orgs) ? me.orgs.map((o) => o && (o.id || o.orgId)) : [])
      .filter((x) => typeof x === "string" && x);
    state.orgIds = [...new Set(ids)];
    accountChecked = true;
  }
  async function fetchAllItems() {
    const scopes = [null, ...state.orgIds];
    const seen = new Map();
    let okScopes = 0, lastErr = null;
    for (const orgId of scopes) {
      try {
        for (let page = 0; page < MAX_PAGES; page++) {
          const r = await get("/orders", { pageNumber: page, pageSize: PAGE_SIZE, myOrders: "false", orgId });
          const batch = Array.isArray(r.orders) ? r.orders : [];
          batch.forEach((it) => { const id = it.id || it.itemId; if (id) seen.set(String(id), it); });
          if (batch.length < PAGE_SIZE) break;
          if (typeof r.total === "number" && (page + 1) * PAGE_SIZE >= r.total) break;
        }
        okScopes++;
      } catch (e) {
        if (e.status === 0 || e.status === 401 || e.status === 429) throw e;
        lastErr = e; // an org this key can't list (403) is skipped
      }
    }
    if (!okScopes && lastErr) throw lastErr;
    return [...seen.values()];
  }

  // ---------------- describing items ----------------
  function prettyProvider(p) {
    if (!p) return "";
    p = String(p).replace(/_/g, " ");
    if (/[a-z]/.test(p)) return p;
    const keep = new Set(["ICEYE", "EO", "SAR", "MSI", "DSM", "RGB", "NIR"]);
    return p.split(" ").map((w) => (keep.has(w) || w.length <= 3) ? w : w[0] + w.slice(1).toLowerCase()).join(" ");
  }
  function resolutionText(it) {
    const a = it.archive || {};
    const cm = a.platformResolution;
    if (typeof cm === "number" && cm > 0) return cm < 100 ? `${+cm.toFixed(2)} cm` : `${+(cm / 100).toFixed(2)} m`;
    const r = a.resolution || it.resolution;
    return r ? String(r).toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : "";
  }
  const validDate = (s) => (s && !isNaN(new Date(s)) ? s : null);
  function describe(it) {
    const a = it.archive || {};
    const tasking = String(it.orderType || "").toUpperCase() === "TASKING";
    const provider = prettyProvider(a.provider || it.requiredProvider);
    const product = prettyProvider(a.productType || it.productType);
    const title = it.label || [provider, a.constellation || product].filter(Boolean).join(" ") || "Image";
    const res = resolutionText(it);
    const name = res && !title.toLowerCase().includes(res.toLowerCase()) ? `${title} · ${res}` : title;
    let estimate = null;
    if (tasking) estimate = validDate(it.windowEnd);
    else if (typeof a.deliveryTimeHours === "number" && validDate(it.createdAt)) {
      estimate = new Date(new Date(it.createdAt).getTime() + a.deliveryTimeHours * 3600e3).toISOString();
    }
    const status = String(it.status || "");
    const st = READY.has(status) ? "ready" : FAILED.has(status) ? "failed" : "pending";
    return {
      id: String(it.id || it.itemId), orderId: String(it.orderId || it.id || ""), name, status, state: st,
      type: tasking ? "tasking" : "archive",
      stage: st === "failed" ? "Failed" : (STAGES[status] || status.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase())),
      captureAt: validDate(a.captureTimestamp || it.captureTimestamp),
      windowStart: tasking ? validDate(it.windowStart) : null, windowEnd: tasking ? validDate(it.windowEnd) : null,
      estimate, createdAt: validDate(it.createdAt),
      lookupIds: [it.id, it.itemId, it.orderId].filter(Boolean).map(String),
    };
  }
  function completedAt(detail) {
    const stamps = ((detail && detail.events) || [])
      .filter((e) => READY.has(e.status) && validDate(e.timestamp)).map((e) => new Date(e.timestamp).getTime());
    return stamps.length ? new Date(Math.min(...stamps)).toISOString() : null; // first moment it became available
  }

  // ---------------- merging a fresh order list into state ----------------
  function applyAll(raws, alertOn) {
    const orders = {}, items = {}, fresh = [];
    const now = new Date().toISOString();
    for (const raw of raws) {
      const d = describe(raw);
      const prev = state.items[d.id];
      if (d.state === "ready") {
        d.readyAt = prev && prev.readyAt || null;
        d.readySource = prev && prev.readySource || null;
        d.lookupDone = !!(prev && prev.lookupDone);
        // Seen turning ready while we watched: we know roughly when, even if SkyFi has no event time.
        d.seenReadyAt = prev && (prev.seenReadyAt || (prev.state !== "ready" ? now : null)) || null;
        if (alertOn && prev && prev.state !== "ready") fresh.push(d);
      }
      items[d.id] = d;
      const oid = d.orderId;
      const o = orders[oid] || (orders[oid] = { orderId: oid, orderCode: raw.orderCode || null, label: raw.orderLabel || null,
        location: raw.geocodeLocation || null, createdAt: d.createdAt, itemIds: [] });
      if (!o.orderCode && raw.orderCode) o.orderCode = raw.orderCode;
      if (!o.label && raw.orderLabel) o.label = raw.orderLabel;
      if (!o.location && raw.geocodeLocation) o.location = raw.geocodeLocation;
      if (d.createdAt && (!o.createdAt || d.createdAt < o.createdAt)) o.createdAt = d.createdAt;
      o.itemIds.push(d.id);
    }
    state.orders = orders; state.items = items;
    fresh.forEach((d) => { const o = orders[d.orderId]; d.orderLabel = orderTitle(o); });
    return fresh;
  }

  // Look up the exact "available" time from each ready item's delivery events, a few at a time.
  async function fillReadyTimes() {
    if (lookupRunning || !key) return;
    const iso = new Set(state.isolated);
    const todo = Object.values(state.items).filter((d) => d.state === "ready" && !d.lookupDone)
      .sort((a, b) => (iso.has(b.orderId) - iso.has(a.orderId)) || String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, LOOKUPS_PER_RUN);
    if (!todo.length) return;
    lookupRunning = true;
    let stop = false, renderTimer = null;
    const later = () => { clearTimeout(renderTimer); renderTimer = setTimeout(() => { save(); render(); }, 250); };
    const worker = async () => {
      while (todo.length && !stop && key) {
        const d = todo.shift();
        let ts = null;
        try {
          for (const id of d.lookupIds) {
            let det;
            try { det = await orderDetail(id); } catch (e) { if ([400, 404, 422].includes(e.status)) continue; throw e; }
            if (id === d.orderId && id !== d.id && String(det.id) !== d.id) continue; // an order-level answer for a different item
            ts = completedAt(det);
            if (ts || String(det.id) === d.id) break;
          }
        } catch (e) { if ([0, 401, 429].includes(e.status)) { stop = true; break; } }
        const cur = state.items[d.id];
        if (!cur) continue;
        if (ts) { cur.readyAt = ts; cur.readySource = "skyfi"; }
        else if (cur.seenReadyAt) { cur.readyAt = cur.seenReadyAt; cur.readySource = "detected"; }
        cur.lookupDone = true;
        later();
      }
    };
    try { await Promise.all(Array.from({ length: LOOKUP_PARALLEL }, worker)); }
    finally { lookupRunning = false; save(); render(); }
  }

  // ---------------- actions ----------------
  async function connect(k) {
    key = k;
    try {
      await loadAccount();
      store(KEY_STORE, key);
      state.lastError = null;
      save();
      return { ok: true };
    } catch (e) {
      key = null;
      return { ok: false, error: e.message };
    }
  }

  function logout() {
    key = null;
    store(KEY_STORE, null);
    store(STATE_STORE, null);
    state = blankState();
    expanded.clear();
    clearTimeout(pollTimer);
    if (mini) setMini(false);
    $("toasts").innerHTML = "";
    $("view-settings").hidden = true;
    render();
    $("key-input").value = "";
    $("key-input").focus();
  }

  async function refresh() {
    if (!key || busy) { schedule(); return; }
    busy = true; render();
    let alerts = [];
    try {
      if (!accountChecked) { try { await loadAccount(); } catch (e) { if (e.status === 401 || e.status === 0) throw e; } }
      const raws = await fetchAllItems();
      alerts = applyAll(raws, !!state.lastChecked);
      state.lastChecked = new Date().toISOString(); state.lastError = null;
      state.isolated = state.isolated.filter((id) => state.orders[id]);
      save();
    } catch (e) {
      state.lastError = e.message; save();
    } finally { busy = false; render(); schedule(); }
    if (alerts.length) notify(alerts);
    fillReadyTimes();
  }

  function schedule() {
    clearTimeout(pollTimer);
    if (!key) return;
    pollTimer = setTimeout(refresh, Math.max(1, state.pollMinutes) * 60e3);
  }

  function toggleIsolate(orderId) {
    const i = state.isolated.indexOf(orderId);
    if (i >= 0) state.isolated.splice(i, 1); else state.isolated.push(orderId);
    if (!state.isolated.length && state.view === "isolate") state.view = "all";
    save(); render(); fillReadyTimes();
  }
  function setView(v) { state.view = v; save(); render(); $("orders").scrollTop = 0; }

  // ---------------- alerts ----------------
  function notify(items) {
    const first = items[0];
    const title = items.length > 1 ? `${items.length} collections available` : "Imagery available";
    const body = items.slice(0, 3).map((i) => `${i.orderLabel || "SkyFi order"} — ${i.name}`).join("\n");
    if ("Notification" in window && Notification.permission === "granted") {
      try {
        const n = new Notification(title, { body, icon: "icon-192.png", tag: "skyfi-" + first.id, requireInteraction: true });
        n.onclick = () => { window.focus(); n.close(); };
      } catch (e) { /* some browsers only allow notifications from a service worker */ }
    }
    const el = doc.createElement("div");
    el.className = "toast";
    el.innerHTML = `<span class="light ready" aria-hidden="true"></span>
      <div class="toast-main"><span class="toast-title">${esc(title)}</span>
      ${items.slice(0, 3).map((i) => `<span class="toast-line">${esc(i.orderLabel || "SkyFi order")} — ${esc(i.name)}</span>`).join("")}</div>
      <button class="remove" aria-label="Dismiss alert"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`;
    el.querySelector("button").onclick = () => el.remove();
    $("toasts").prepend(el);
    flashUntilSeen = true;
    const m = $("mini"); m.classList.remove("flash"); void m.offsetWidth; m.classList.add("flash");
    render();
  }
  let flashUntilSeen = false;

  function alertsState() {
    if (!("Notification" in window)) return "unsupported";
    return Notification.permission; // granted | denied | default
  }

  // ---------------- formatting ----------------
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pad = (n) => String(n).padStart(2, "0");
  const toDate = (s) => { if (!s) return null; const d = new Date(s); return isNaN(d) ? null : d; };
  const zLong = (s) => { const d = toDate(s); return d ? `${pad(d.getUTCDate())}${MONTHS[d.getUTCMonth()]}${d.getUTCFullYear()} / ${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}Z` : ""; };
  const zShort = (s) => { const d = toDate(s); return d ? `${pad(d.getUTCDate())}${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}Z` : ""; };
  const zDay = (s) => { const d = toDate(s); return d ? `${pad(d.getUTCDate())}${MONTHS[d.getUTCMonth()]}` : ""; };
  const localFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  function local(s) {
    const d = toDate(s); if (!d) return "";
    const p = {}; localFmt.formatToParts(d).forEach((x) => { if (!(x.type in p)) p[x.type] = x.value; });
    return `${p.day || ""} ${p.month || ""} ${p.hour || ""}:${p.minute || ""}${p.dayPeriod ? " " + p.dayPeriod : ""} ${p.timeZoneName || ""}`.replace(/\s+/g, " ").trim();
  }
  function ago(s) {
    const d = toDate(s); if (!d) return "never";
    const sec = Math.max(0, (Date.now() - d) / 1000);
    if (sec < 60) return "just now";
    if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
    if (sec < 86400) return `${Math.round(sec / 3600)} h ago`;
    return zShort(s);
  }

  // ---------------- order helpers ----------------
  const norm = (s) => String(s == null ? "" : s).toUpperCase().replace(/[^A-Z0-9]/g, "");
  const stripPrefix = (s) => s.replace(/^SKYFI/, "").replace(/^SKY/, "");
  function orderTitle(o) { return o.label || o.location || "SkyFi order"; }
  function orderMatches(o, q) {
    const nq = norm(q); if (!nq) return true;
    const core = stripPrefix(nq);
    const hay = [o.orderCode, o.orderId, o.label, o.location].map(norm);
    if (hay.some((h) => h.includes(nq))) return true;
    if (core.length >= 4 && hay.some((h) => stripPrefix(h).includes(core))) return true;
    return o.itemIds.some((i) => { const it = state.items[i]; return it && (norm(it.name).includes(nq) || norm(it.id).includes(nq)); });
  }
  function withItems(o) { return { ...o, items: o.itemIds.map((i) => state.items[i]).filter(Boolean) }; }
  function orderState(o) {
    const n = o.items.length, r = o.items.filter((i) => i.state === "ready").length, f = o.items.filter((i) => i.state === "failed").length;
    if (n && r === n) return "ready";
    if (n && r + f === n && f) return r ? "partial" : "failed";
    return r ? "partial" : "pending";
  }
  function allOrders() {
    return Object.values(state.orders).map(withItems)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  }
  // What mini mode counts: your isolated orders if you have any, otherwise every order.
  function watched() {
    const all = allOrders();
    const iso = all.filter((o) => state.isolated.includes(o.orderId));
    const set = iso.length ? iso : all;
    const imgs = (o) => ({ ready: o.items.filter((i) => i.state === "ready").length, failed: o.items.filter((i) => i.state === "failed").length, total: o.items.length });
    const rows = iso.length ? iso.map((o) => ({ id: o.orderId, items: o.items, name: orderTitle(o), code: o.orderCode || o.orderId, ...imgs(o) }))
      : [{ name: "All orders", code: "", ...set.map(imgs).reduce((a, b) => ({ ready: a.ready + b.ready, failed: a.failed + b.failed, total: a.total + b.total }), { ready: 0, failed: 0, total: 0 }) }];
    const imgReady = rows.reduce((a, r) => a + r.ready, 0), imgTotal = rows.reduce((a, r) => a + r.total, 0);
    return { set, isolated: iso.length > 0, ready: set.filter((o) => orderState(o) === "ready").length, rows, imgReady, imgTotal };
  }

  // ---------------- rendering ----------------
  const ICON_ISO = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>';
  const ICON_CHEV = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
  function itemSub(it) {
    if (it.captureAt) return `Captured ${zLong(it.captureAt)}`;
    if (it.type === "tasking" && it.windowStart && it.windowEnd) return `Tasked · window ${zDay(it.windowStart)}–${zDay(it.windowEnd)}`;
    if (it.state === "ready") return it.type === "tasking" ? "Tasking" : "Archive image";
    return it.stage || "";
  }
  function itemSide(it) {
    if (it.state === "ready") {
      if (!it.readyAt) {
        if (it.lookupDone) return `<span class="state ready">Available</span>`;
        return `<span class="state ready">Available</span><span class="z dim">getting time…</span>`;
      }
      const approx = it.readySource === "detected";
      const tip = approx ? ' title="SkyFi didn&#39;t report the exact time, so this is when the tracker first saw it available."' : "";
      return `<span class="state ready">Available</span><span class="z"${tip}>${approx ? "≈ " : ""}${esc(zShort(it.readyAt))}</span><span class="loc"${tip}>${esc(local(it.readyAt))}</span>`;
    }
    if (it.state === "failed") return `<span class="state failed">Failed</span><span class="loc">Check in SkyFi</span>`;
    return `<span class="state pending">${esc(it.stage || "Pending")}</span>${it.estimate ? `<span class="z">est. ${esc(zDay(it.estimate))}</span>` : ""}`;
  }
  function card(o, isoView) {
    const st = orderState(o);
    const n = o.items.filter((i) => i.state === "ready").length, total = o.items.length;
    const isIso = state.isolated.includes(o.orderId);
    const open = isoView || expanded.has(o.orderId);
    const light = st === "ready" ? "ready" : st === "failed" ? "failed" : st === "partial" ? "partial" : "pending";
    const badge = st === "ready" ? "ok" : st === "partial" ? "part" : st === "failed" ? "fail" : "wait";
    const code = o.orderCode || o.orderId;
    const rows = open ? (o.items.map((it) => `<div class="item">
        <span class="light ${esc(it.state)}" aria-hidden="true"></span>
        <div class="item-main"><span class="item-name" title="${esc(it.name)}">${esc(it.name)}</span><span class="item-sub">${esc(itemSub(it))}</span></div>
        <div class="item-side">${itemSide(it)}</div></div>`).join("") || '<div class="item"><span class="item-sub">No image collections in this order.</span></div>') : "";
    return `<article class="card${open ? " open" : ""}${isIso ? " iso" : ""}${isoView ? " iso-view" : ""}" data-order="${esc(o.orderId)}">
      <div class="row-head" data-toggle="${esc(o.orderId)}">
        <span class="light ${light}" aria-hidden="true"></span>
        <div class="card-title"><span class="name" title="${esc(orderTitle(o))}">${esc(orderTitle(o))}</span>
          <span class="code" title="${esc(o.orderId)}">${esc(code)}${o.createdAt ? ` · ${esc(zDay(o.createdAt))}` : ""}</span></div>
        <span class="badge ${badge}">${n}/${total}</span>
        <button class="iso-btn" data-iso="${esc(o.orderId)}" aria-pressed="${isIso}" title="${isIso ? "Remove from isolated" : "Isolate this order"}" aria-label="${isIso ? "Remove" : "Isolate"} ${esc(code)}">${ICON_ISO}</button>
        ${isoView ? "" : `<span class="chev" aria-hidden="true">${ICON_CHEV}</span>`}
      </div>${rows}</article>`;
  }
  function renderOrders() {
    const all = allOrders();
    const isoView = state.view === "isolate";
    const q = $("order-input").value.trim();
    let list = isoView ? all.filter((o) => state.isolated.includes(o.orderId)) : all;
    if (q) list = list.filter((o) => orderMatches(o, q));
    const readyOrders = list.filter((o) => orderState(o) === "ready").length;
    $("list-title").textContent = isoView ? "Isolated orders" : (q ? "Matching orders" : "All orders");
    $("chips").innerHTML = list.length ? `<span class="chip"><span class="d g"></span>${readyOrders}/${list.length} ready</span>` : "";
    $("iso-count").textContent = String(state.isolated.length);
    $("btn-isolate").setAttribute("aria-pressed", String(isoView));
    const box = $("orders"), top = box.scrollTop;
    if (!list.length) {
      let msg;
      if (busy && !state.lastChecked) msg = "Loading your SkyFi orders…";
      else if (isoView && !q) msg = "No isolated orders yet.<br>Tap the target icon on an order to isolate it.";
      else if (q) msg = `No order matching '${esc(q)}' among the ${all.length} order${all.length === 1 ? "" : "s"} SkyFi returned for this key.`;
      else if (state.lastChecked) msg = `SkyFi returned no orders for this API key${state.orgIds.length ? ` (checked ${state.orgIds.length} org${state.orgIds.length === 1 ? "" : "s"})` : ""}.<br>Make sure the key belongs to the account or team that placed the orders.`;
      else msg = state.lastError ? "Couldn't load orders yet." : "Loading your SkyFi orders…";
      box.innerHTML = `<div class="empty">${msg}</div>`;
      return;
    }
    box.innerHTML = list.map((o) => card(o, isoView)).join("");
    box.scrollTop = top;
  }
  let miniOpen = null, miniLastH = 0;
  // Height of the mini content: one line per order, plus the opened order's image list.
  function miniHeight(w) {
    w = w || watched();
    const rows = Math.min(w.rows.length, MINI_MAX_ROWS + (w.rows.length > MINI_MAX_ROWS ? 1 : 0)) || 1;
    const open = w.rows.find((r) => r.id && r.id === miniOpen);
    const list = open ? Math.min(Math.max(open.items.length, 1) * MINI_ITEM, MINI_LIST_MAX) + 8 : 0;
    return rows * MINI_ROW + list + MINI_PAD;
  }
  function miniItem(it) {
    let side;
    if (it.state === "ready") side = `<span class="mi-st ready">${it.readyAt ? esc((it.readySource === "detected" ? "≈ " : "") + zShort(it.readyAt)) : "Available"}</span><span class="mi-loc">${it.readyAt ? esc(local(it.readyAt)) : (it.lookupDone ? "" : "getting time…")}</span>`;
    else if (it.state === "failed") side = `<span class="mi-st failed">Failed</span>`;
    else side = `<span class="mi-st pending">${esc(it.stage || "Pending")}</span>${it.estimate ? `<span class="mi-loc">est. ${esc(zDay(it.estimate))}</span>` : ""}`;
    return `<div class="mini-item"><span class="light ${esc(it.state)}" aria-hidden="true"></span>
      <span class="mi-main"><span class="mi-name" title="${esc(it.name)}">${esc(it.name)}</span><span class="mi-sub">${esc(itemSub(it))}</span></span>
      <span class="mi-side">${side}</span></div>`;
  }
  function renderMini() {
    const w = watched();
    if (miniOpen && !w.rows.some((r) => r.id === miniOpen)) miniOpen = null;
    const shown = w.rows.slice(0, MINI_MAX_ROWS);
    const oldList = $("mini-rows").querySelector(".mini-items");
    const keepScroll = oldList ? oldList.scrollTop : 0;
    const lines = shown.map((r) => {
      const cls = !r.total ? "" : r.ready === r.total ? "ok" : r.ready ? "part" : r.failed === r.total ? "fail" : "none";
      const open = r.id && r.id === miniOpen;
      const head = `<button class="mini-row ${cls}${open ? " open" : ""}" ${r.id ? `data-mini-order="${esc(r.id)}" aria-expanded="${open}"` : "data-mini-exit"}
          title="${esc(r.name)}${r.code ? " · " + esc(r.code) : ""} · ${r.id ? (open ? "click to collapse" : "click to see each image") : "click to open the full tracker"}">
        <span class="mini-dot"></span><span class="mini-name">${esc(r.name)}</span>
        <span class="mini-text"><b>${r.ready}/${r.total}</b> image${r.total === 1 ? "" : "s"} ready</span>
        ${r.id ? `<svg class="mini-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>` : ""}</button>`;
      const list = open ? `<div class="mini-items">${r.items.map(miniItem).join("") || '<div class="mini-item"><span class="mi-sub">No images in this order.</span></div>'}</div>` : "";
      return head + list;
    });
    if (w.rows.length > shown.length) lines.push(`<button class="mini-row more" data-mini-exit>+${w.rows.length - shown.length} more isolated · open tracker</button>`);
    const status = busy ? "checking…" : state.lastError ? "check failed" : "";
    $("mini-rows").innerHTML = lines.join("");
    const newList = $("mini-rows").querySelector(".mini-items");
    if (newList) newList.scrollTop = keepScroll;
    $("mini-sub").textContent = status;
    $("mini-sub").hidden = !status;
    $("mini").title = `${w.isolated ? "Isolated orders" : "All orders"} · checked ${ago(state.lastChecked)}`;
    const h = miniHeight(w);
    if (mini && h !== miniLastH) { miniLastH = h; fitMini(h); }
  }
  // Grow or shrink the mini window to fit its content.
  function fitMini(h) {
    h = h || miniHeight();
    try {
      if (pipWin) pipWin.resizeTo(MINI_W, h + 30);
      else if (standalone()) window.resizeTo(MINI_W + 16, h + 60);
    } catch (e) { /* resizing needs a click in some browsers */ }
  }
  // Remember where the small strip sat before an order was expanded, and put it back there when it collapses.
  let miniAnchor = null;
  const miniWin = () => pipWin || (standalone() ? window : null);
  function toggleMiniOrder(id) {
    const win = miniWin();
    if (!miniOpen && win) miniAnchor = { x: win.screenX, y: win.screenY };
    miniOpen = miniOpen === id ? null : id;
    renderMini();
    if (miniOpen) fillReadyTimes();
    else if (win && miniAnchor) {
      const { x, y } = miniAnchor;
      const back = () => { try { if (win.screenX !== x || win.screenY !== y) win.moveTo(x, y); } catch (e) { /* not allowed */ } };
      back(); setTimeout(back, 80); setTimeout(back, 250);
    }
  }
  function statusLine() {
    if (!key) return "Not connected";
    if (busy) return "Checking SkyFi…";
    return `Checked ${ago(state.lastChecked)} · every ${state.pollMinutes} min`;
  }
  function render() {
    const on = !!key;
    $("view-setup").hidden = on;
    $("view-main").hidden = !on;
    ["btn-refresh", "btn-settings", "btn-logout", "btn-mini"].forEach((id) => { $(id).hidden = !on; });
    $("btn-pin").hidden = !(on && "documentPictureInPicture" in window);
    $("btn-pin").setAttribute("aria-pressed", String(!!pipWin && pipKind === "full"));
    $("btn-pin").title = pipWin ? "Put back in the main window" : "Pop out as always-on-top widget";
    $("btn-refresh").classList.toggle("spin", busy);
    $("status-line").textContent = statusLine();
    $("poll").value = String(state.pollMinutes);
    const a = state.account;
    $("account").textContent = a ? [a.name, a.email].filter(Boolean).join(" · ") : "—";
    const al = alertsState();
    $("alerts-state").textContent = { granted: "On", denied: "Blocked in browser settings", default: "Off", unsupported: "Not supported" }[al];
    $("alerts-banner").hidden = !(on && al === "default");
    $("foot-tz").textContent = `Alerts ${al === "granted" ? "on" : "off"} · local time: ${TZ}`;
    $("sync-error").hidden = !state.lastError;
    $("sync-error").textContent = state.lastError ? `Last check failed: ${state.lastError}` : "";
    const appEl = doc.querySelector(".app");
    appEl.classList.toggle("is-mini", mini && on);
    $("mini").hidden = !(mini && on);
    if (on) { renderOrders(); renderMini(); }
    // Taskbar / tab title doubles as a glanceable count.
    if (on && state.lastChecked) {
      const w = watched();
      const t = `${flashUntilSeen ? "● " : ""}${w.imgReady}/${w.imgTotal} images ready · SkyFi Tracker`;
      document.title = t; if (pipWin) pipWin.document.title = t;
    } else document.title = "SkyFi Order Tracker";
  }

  // ---------------- always-on-top window (Document Picture-in-Picture) ----------------
  async function openPip(width, height, kind) {
    const appEl = document.querySelector(".app");
    const w = await window.documentPictureInPicture.requestWindow({ width, height });
    const link = w.document.createElement("link");
    link.rel = "stylesheet"; link.href = new URL("style.css", location.href).href;
    w.document.head.append(link);
    w.document.body.append(appEl);
    const ph = document.createElement("div");
    ph.className = "popped";
    ph.innerHTML = `<p>The tracker is in its always-on-top window.</p><p class="muted small">Keep this window open (minimized is fine) so it keeps checking SkyFi.</p><button class="primary">Bring it back here</button>`;
    ph.querySelector("button").onclick = () => w.close();
    document.body.append(ph);
    pipWin = w; pipKind = kind; doc = w.document;
    bindTo(w.document); render();
    w.addEventListener("pagehide", () => {
      ph.remove();
      document.body.append(appEl);
      pipWin = null; pipKind = null; mini = false; doc = document; render();
    });
  }
  async function togglePin() {
    if (pipWin) { pipWin.close(); return; }
    if (!("documentPictureInPicture" in window)) return;
    try { await openPip(FULL_W, FULL_H, "full"); } catch (e) { /* needs a click */ }
  }
  const standalone = () => window.matchMedia("(display-mode: standalone)").matches;
  async function setMini(on) {
    if (on === mini) return;
    mini = on;
    if (on) {
      miniOpen = null;
      const h = miniHeight(); miniLastH = h;
      if (pipWin) { try { pipWin.resizeTo(MINI_W, h + 30); } catch (e) { /* ignore */ } }
      else if ("documentPictureInPicture" in window) {
        try { await openPip(MINI_W, h, "mini"); } catch (e) { sizeMain(true); }
      } else sizeMain(true);
    } else {
      if (pipWin && pipKind === "mini") { pipWin.close(); return; }
      if (pipWin) { try { pipWin.resizeTo(FULL_W, FULL_H); } catch (e) { /* ignore */ } }
      else sizeMain(false);
    }
    flashUntilSeen = false;
    render();
  }
  function sizeMain(small) {
    if (!standalone()) return;
    try {
      if (small) { savedSize = [window.outerWidth, window.outerHeight]; window.resizeTo(MINI_W + 16, miniHeight() + 60); }
      else { const [w, h] = savedSize || [FULL_W, FULL_H]; window.resizeTo(w, h); }
    } catch (e) { /* not allowed */ }
  }

  // When installed as an app, open at the compact size the first time.
  function sizeInstalledWindow() {
    if (standalone() && !read("skyfiTracker.sized2")) {
      try { window.resizeTo(FULL_W, FULL_H); store("skyfiTracker.sized2", "1"); } catch (e) { /* not allowed */ }
    }
  }

  // ---------------- wiring ----------------
  const showErr = (el, m) => { el.textContent = m || ""; el.hidden = !m; };
  // Clicks inside the app are delegated from its document, so they keep working after a pop-out.
  function onClick(e) {
    const t = e.target;
    const iso = t.closest("[data-iso]");
    if (iso) { e.stopPropagation(); toggleIsolate(iso.dataset.iso); return; }
    const tog = t.closest("[data-toggle]");
    if (tog && state.view !== "isolate") {
      const id = tog.dataset.toggle;
      expanded.has(id) ? expanded.delete(id) : expanded.add(id);
      render(); if (expanded.has(id)) fillReadyTimes();
      return;
    }
    const mo = t.closest("[data-mini-order]");
    if (mo) { toggleMiniOrder(mo.dataset.miniOrder); return; }
    if (t.closest("[data-mini-exit]") || t.closest("#btn-mini-exit")) { setMini(false); return; }
    if (t.closest("#btn-mini")) { setMini(true); return; }
    if (t.closest("#btn-isolate")) { setView(state.view === "isolate" ? "all" : "isolate"); return; }
    if (t.closest("#btn-refresh")) { refresh(); return; }
    if (t.closest("#btn-pin")) { togglePin(); return; }
    if (t.closest("#btn-settings")) { $("view-settings").hidden = !$("view-settings").hidden; return; }
    if (t.closest("#btn-close-settings")) { $("view-settings").hidden = true; return; }
    if (t.closest("#btn-logout") || t.closest("#btn-logout-2")) { logout(); return; }
    if (t.closest("#btn-alerts")) { if ("Notification" in window) Notification.requestPermission().then(render); return; }
  }
  const bound = new WeakSet();
  function bindTo(d) { if (bound.has(d)) return; bound.add(d); d.addEventListener("click", onClick); }

  function bind() {
    bindTo(document);
    $("key-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const k = $("key-input").value.trim();
      if (!k) return showErr($("setup-error"), "Paste your SkyFi API key first.");
      const b = $("btn-connect"); b.disabled = true; b.textContent = "Checking key…"; showErr($("setup-error"), "");
      const r = await connect(k);
      b.disabled = false; b.textContent = "Connect";
      if (!r.ok) return showErr($("setup-error"), r.error);
      $("key-input").value = ""; render(); refresh();
    });
    $("btn-show-key").addEventListener("click", () => {
      const i = $("key-input"), show = i.type === "password";
      i.type = show ? "text" : "password";
      $("btn-show-key").textContent = show ? "Hide" : "Show";
      $("btn-show-key").setAttribute("aria-pressed", String(show));
    });
    $("order-input").addEventListener("input", () => { showErr($("track-error"), ""); render(); });
    $("track-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const q = $("order-input").value.trim(); if (!q) return;
      const all = allOrders();
      let hits = all.filter((o) => orderMatches(o, q));
      if (!hits.length && state.view === "isolate") { setView("all"); hits = all.filter((o) => orderMatches(o, q)); }
      if (!hits.length) return showErr($("track-error"), `No order matching '${q}' among ${all.length} orders. Press refresh if you just placed it.`);
      if (hits.length === 1) { expanded.add(hits[0].orderId); render(); fillReadyTimes(); }
    });
    $("poll").addEventListener("change", (e) => { state.pollMinutes = Number(e.target.value) || 1; save(); render(); schedule(); });
    $("tz").textContent = `${TZ} (${local(new Date().toISOString()).split(" ").pop()})`;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        if (!mini) { flashUntilSeen = false; render(); }
        const stale = !state.lastChecked || Date.now() - new Date(state.lastChecked) > 2 * 60e3;
        if (stale) refresh();
      }
    });
    setInterval(() => { if (key) { $("status-line").textContent = statusLine(); renderMini(); } }, 30e3);
  }

  bind();
  sizeInstalledWindow();
  render();
  if (key) refresh(); else $("key-input").focus();
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
  window.__skyfiTest = { describe, completedAt, zShort, local, orderMatches, setMini, state: () => state };
})();
