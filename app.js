// SkyFi Order Tracker (web). Runs entirely in the browser.
// The API key is kept in this browser's localStorage and sent only to app.skyfi.com.
// Read-only: only GET /auth/whoami, GET /orders and GET /orders/{id} are used.
(function () {
  "use strict";

  const API = "https://app.skyfi.com/platform-api";
  const KEY_STORE = "skyfiTracker.key";
  const STATE_STORE = "skyfiTracker.state";
  const PAGE_SIZE = 100, MAX_SEARCH_PAGES = 5, MAX_SCAN_PAGES = 20;
  const READY = new Set(["DELIVERY_COMPLETED"]);
  const FAILED = new Set(["PAYMENT_FAILED", "PLATFORM_FAILED", "PROVIDER_FAILED", "PROCESSING_FAILED", "DELIVERY_FAILED"]);
  const STAGES = {
    CREATED: "Order placed", STARTED: "Started", PROVIDER_PENDING: "With provider", PROVIDER_COMPLETE: "Captured",
    PROCESSING_PENDING: "Processing", PROCESSING_COMPLETE: "Processed", INTERNAL_IMAGE_PROCESSING_PENDING: "Processing",
    DELIVERY_PENDING: "Delivering", DELIVERY_COMPLETED: "Available",
  };
  const MONTHS = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"];
  const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || "local time";
  let doc = document; // switches to the pop-out window's document while popped out
  const $ = (id) => doc.getElementById(id);
  let pipWin = null;

  // ---------------- storage ----------------
  const blankState = () => ({ orders: [], items: {}, pollMinutes: 5, lastChecked: null, lastError: null, account: null });
  function store(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) { /* storage blocked */ } }
  function read(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  let key = read(KEY_STORE);
  let state = (() => { try { return { ...blankState(), ...JSON.parse(read(STATE_STORE) || "{}") }; } catch (e) { return blankState(); } })();
  const save = () => store(STATE_STORE, JSON.stringify(state));
  let busy = false;
  let pollTimer = null;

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
    throw new ApiError(r.status, `SkyFi returned HTTP ${r.status}${detail ? ": " + detail : ""}`);
  }
  const listOrders = (page, search) => get("/orders", { pageNumber: page, pageSize: PAGE_SIZE, search });
  const orderDetail = (id) => get(`/orders/${encodeURIComponent(id)}`);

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
      id: String(it.id || it.itemId), orderId: String(it.orderId || ""), name, status, state: st,
      type: tasking ? "tasking" : "archive",
      stage: st === "failed" ? "Failed" : (STAGES[status] || status.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase())),
      captureAt: validDate(a.captureTimestamp || it.captureTimestamp),
      windowStart: tasking ? validDate(it.windowStart) : null, windowEnd: tasking ? validDate(it.windowEnd) : null,
      estimate,
    };
  }
  function completedAt(detail) {
    const stamps = ((detail && detail.events) || [])
      .filter((e) => READY.has(e.status) && validDate(e.timestamp)).map((e) => new Date(e.timestamp).getTime());
    return stamps.length ? new Date(Math.max(...stamps)).toISOString() : null;
  }

  // ---------------- finding orders ----------------
  async function scan(match, search, maxPages) {
    const found = [];
    for (let page = 0; page < maxPages; page++) {
      const r = await listOrders(page, search);
      const batch = r.orders || [];
      batch.forEach((it) => { if (match(it)) found.push(it); });
      if (batch.length < PAGE_SIZE) break;
    }
    return found;
  }
  async function itemsForQuery(q) {
    const ql = q.toLowerCase();
    const match = (it) => [it.orderId, it.orderCode, it.id, it.itemId].some((k) => k && String(k).toLowerCase() === ql);
    let hits = await scan(match, q, MAX_SEARCH_PAGES);
    if (!hits.length) hits = await scan(match, null, MAX_SCAN_PAGES);
    return hits;
  }
  async function itemsForOrder(orderId, orderCode) {
    const match = (it) => String(it.orderId) === orderId;
    let hits = await scan(match, orderId, MAX_SEARCH_PAGES);
    if (!hits.length && orderCode) hits = await scan(match, orderCode, MAX_SEARCH_PAGES);
    if (!hits.length) hits = await scan(match, null, MAX_SCAN_PAGES);
    return hits;
  }
  async function availableTime(raw) {
    const tried = new Set();
    for (const id of [raw.id, raw.itemId, raw.orderId]) {
      if (!id || tried.has(id)) continue;
      tried.add(id);
      let d;
      try { d = await orderDetail(id); } catch (e) { if ([400, 404, 422].includes(e.status)) continue; throw e; }
      const sameItem = [String(raw.id), String(raw.itemId)].includes(String(d.id));
      if (id === raw.orderId && !sameItem) continue;
      const ts = completedAt(d);
      if (ts) return ts;
    }
    return null;
  }
  async function applyItems(entry, raws, alert) {
    const fresh = [];
    for (const raw of raws) {
      const d = describe(raw);
      const prev = state.items[d.id];
      if (d.state === "ready") {
        if (prev && prev.readyAt) { d.readyAt = prev.readyAt; d.readySource = prev.readySource || "skyfi"; }
        else {
          let ts = null;
          try { ts = await availableTime(raw); } catch (e) { ts = null; }
          d.readyAt = ts || new Date().toISOString();
          d.readySource = ts ? "skyfi" : "detected";
        }
        if (alert && prev && prev.state !== "ready") fresh.push({ ...d, orderLabel: entry.label || entry.orderCode });
      } else { d.readyAt = null; d.readySource = null; }
      state.items[d.id] = d;
      if (!entry.itemIds.includes(d.id)) entry.itemIds.push(d.id);
    }
    return fresh;
  }

  // ---------------- actions ----------------
  async function connect(k) {
    key = k;
    try {
      const me = await get("/auth/whoami");
      store(KEY_STORE, key);
      state.account = { name: [me.firstName, me.lastName].filter(Boolean).join(" ") || null, email: me.email || null };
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
    clearTimeout(pollTimer);
    $("toasts").innerHTML = "";
    $("view-settings").hidden = true;
    render();
    $("key-input").value = "";
    $("key-input").focus();
  }

  async function track(q) {
    if (state.orders.length >= 50) return { ok: false, error: "You're tracking 50 orders. Remove one first." };
    busy = true; render();
    try {
      const hits = await itemsForQuery(q);
      if (!hits.length) return { ok: false, error: `No order matching '${q}' in this SkyFi account.` };
      const orderId = String(hits[0].orderId);
      if (state.orders.some((o) => o.orderId === orderId)) return { ok: false, error: "That order is already being tracked." };
      const items = (await itemsForOrder(orderId, hits[0].orderCode)).length ? await itemsForOrder(orderId, hits[0].orderCode) : hits;
      const first = items[0];
      const entry = { orderId, orderCode: first.orderCode || orderId, label: first.orderLabel || first.geocodeLocation || null,
        query: q, addedAt: new Date().toISOString(), itemIds: [] };
      state.orders.unshift(entry);
      await applyItems(entry, items, false); // already-delivered items don't alert
      state.lastChecked = new Date().toISOString(); state.lastError = null;
      save();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally { busy = false; render(); }
  }

  function remove(orderId) {
    const o = state.orders.find((x) => x.orderId === orderId);
    if (o) o.itemIds.forEach((i) => delete state.items[i]);
    state.orders = state.orders.filter((x) => x.orderId !== orderId);
    save(); render();
  }

  async function refresh() {
    if (!key || busy || !state.orders.length) { schedule(); return; }
    busy = true; render();
    let alerts = [], error = null;
    try {
      for (const entry of [...state.orders]) {
        try {
          const raws = await itemsForOrder(entry.orderId, entry.orderCode);
          alerts = alerts.concat(await applyItems(entry, raws, true));
        } catch (e) {
          error = e.message;
          if (e.status === 0 || e.status === 401) break;
        }
      }
      state.lastChecked = new Date().toISOString(); state.lastError = error;
      save();
    } finally { busy = false; render(); schedule(); }
    if (alerts.length) notify(alerts);
  }

  function schedule() {
    clearTimeout(pollTimer);
    if (!key) return;
    pollTimer = setTimeout(refresh, Math.max(1, state.pollMinutes) * 60e3);
  }

  // ---------------- alerts ----------------
  function notify(items) {
    const first = items[0];
    const title = items.length > 1 ? `${items.length} collections available` : "Imagery available";
    const body = items.slice(0, 3).map((i) => `${i.orderLabel || "SkyFi order"} — ${i.name}`).join("\n") +
      (first.readyAt ? `\n${zShort(first.readyAt)} · ${local(first.readyAt)}` : "");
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
      ${items.slice(0, 3).map((i) => `<span class="toast-line">${esc(i.orderLabel || "SkyFi order")} — ${esc(i.name)}</span>`).join("")}
      ${first.readyAt ? `<span class="loc"><span class="z">${esc(zShort(first.readyAt))}</span> · ${esc(local(first.readyAt))}</span>` : ""}</div>
      <button class="remove" aria-label="Dismiss alert"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`;
    el.querySelector("button").onclick = () => el.remove();
    $("toasts").prepend(el);
    document.title = "● Imagery ready — SkyFi Order Tracker";
  }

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

  // ---------------- rendering ----------------
  function itemSub(it) {
    if (it.captureAt) return `Captured ${zLong(it.captureAt)}`;
    if (it.type === "tasking" && it.windowStart && it.windowEnd) return `Tasked · window ${zDay(it.windowStart)}–${zDay(it.windowEnd)}`;
    return it.stage || "";
  }
  function itemSide(it) {
    if (it.state === "ready") {
      const approx = it.readySource === "detected";
      const tip = approx ? ' title="SkyFi didn&#39;t report the exact time, so this is when the tracker first saw it available."' : "";
      return `<span class="state ready">Available</span><span class="z"${tip}>${approx ? "≈ " : ""}${esc(zShort(it.readyAt))}</span><span class="loc"${tip}>${esc(local(it.readyAt))}</span>`;
    }
    if (it.state === "failed") return `<span class="state failed">Failed</span><span class="loc">Check in SkyFi</span>`;
    return `<span class="state pending">${esc(it.stage || "Pending")}</span>${it.estimate ? `<span class="z">est. ${esc(zDay(it.estimate))}</span>` : ""}`;
  }
  function renderOrders() {
    const orders = state.orders.map((o) => ({ ...o, items: o.itemIds.map((i) => state.items[i]).filter(Boolean) }));
    let ready = 0, waiting = 0;
    orders.forEach((o) => o.items.forEach((i) => (i.state === "ready" ? ready++ : waiting++)));
    $("chips").innerHTML = orders.length ? `<span class="chip"><span class="d g"></span>${ready} ready</span>
      <span class="chip"><span class="d r"></span>${waiting} pending</span>
      <span class="chip muted">${orders.length} order${orders.length === 1 ? "" : "s"}</span>` : "";
    if (!orders.length) { $("orders").innerHTML = `<div class="empty">No orders yet.<br>Paste a SkyFi order number above and press Track.</div>`; return; }
    $("orders").innerHTML = orders.map((o) => {
      const n = o.items.filter((i) => i.state === "ready").length, total = o.items.length;
      const title = o.label || "SkyFi order";
      const rows = o.items.map((it) => `<div class="item">
          <span class="light ${esc(it.state)}" aria-hidden="true"></span>
          <div class="item-main"><span class="item-name" title="${esc(it.name)}">${esc(it.name)}</span><span class="item-sub">${esc(itemSub(it))}</span></div>
          <div class="item-side" aria-label="${esc(it.state === "ready" ? "Available" : it.stage)}">${itemSide(it)}</div></div>`).join("");
      return `<article class="card"><div class="card-head">
          <div class="card-title"><span class="name" title="${esc(title)}">${esc(title)}</span><span class="code" title="${esc(o.orderId)}">${esc(o.orderCode || o.orderId)}</span></div>
          <div class="card-side"><span class="badge ${n === total && total ? "ok" : "wait"}">${n}/${total} ready</span>
          <button class="remove" data-remove="${esc(o.orderId)}" aria-label="Stop tracking ${esc(o.orderCode || o.orderId)}" title="Stop tracking"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
        </div>${rows || '<div class="item"><span class="item-sub">No image collections found yet.</span></div>'}</article>`;
    }).join("");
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
    ["btn-refresh", "btn-settings", "btn-logout"].forEach((id) => { $(id).hidden = !on; });
    $("btn-pin").hidden = !(on && "documentPictureInPicture" in window);
    $("btn-pin").setAttribute("aria-pressed", String(!!pipWin));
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
    if (on) renderOrders();
  }

  // ---------------- always-on-top widget (Document Picture-in-Picture) ----------------
  async function togglePin() {
    if (pipWin) { pipWin.close(); return; }
    if (!("documentPictureInPicture" in window)) return;
    const appEl = document.querySelector(".app");
    const w = await window.documentPictureInPicture.requestWindow({ width: 400, height: 640 });
    const link = w.document.createElement("link");
    link.rel = "stylesheet"; link.href = new URL("style.css", location.href).href;
    w.document.head.append(link);
    w.document.title = "SkyFi Order Tracker";
    w.document.body.append(appEl);
    const ph = document.createElement("div");
    ph.className = "popped";
    ph.innerHTML = `<p>The tracker is popped out as an always-on-top widget.</p><p class="muted small">Keep this window open (minimized is fine) so it keeps checking SkyFi.</p><button class="primary">Bring it back here</button>`;
    ph.querySelector("button").onclick = () => w.close();
    document.body.append(ph);
    pipWin = w; doc = w.document; render();
    w.addEventListener("pagehide", () => {
      ph.remove();
      document.body.append(appEl);
      pipWin = null; doc = document; render();
    });
  }

  // When installed as an app, open at widget size the first time.
  function sizeInstalledWindow() {
    const standalone = window.matchMedia("(display-mode: standalone)").matches;
    if (standalone && !read("skyfiTracker.sized")) {
      try { window.resizeTo(440, 780); store("skyfiTracker.sized", "1"); } catch (e) { /* not allowed */ }
    }
  }

  // ---------------- wiring ----------------
  const showErr = (el, m) => { el.textContent = m || ""; el.hidden = !m; };
  function bind() {
    $("key-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const k = $("key-input").value.trim();
      if (!k) return showErr($("setup-error"), "Paste your SkyFi API key first.");
      const b = $("btn-connect"); b.disabled = true; b.textContent = "Checking key…"; showErr($("setup-error"), "");
      const r = await connect(k);
      b.disabled = false; b.textContent = "Connect";
      if (!r.ok) return showErr($("setup-error"), r.error);
      $("key-input").value = ""; render(); $("order-input").focus(); schedule();
    });
    $("btn-show-key").addEventListener("click", () => {
      const i = $("key-input"), show = i.type === "password";
      i.type = show ? "text" : "password";
      $("btn-show-key").textContent = show ? "Hide" : "Show";
      $("btn-show-key").setAttribute("aria-pressed", String(show));
    });
    $("track-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const q = $("order-input").value.trim(); if (!q) return;
      const b = $("btn-track"); b.disabled = true; b.textContent = "Finding…"; showErr($("track-error"), "");
      const r = await track(q);
      b.disabled = false; b.textContent = "Track";
      if (!r.ok) return showErr($("track-error"), r.error);
      $("order-input").value = ""; schedule();
    });
    $("orders").addEventListener("click", (e) => { const b = e.target.closest("[data-remove]"); if (b) remove(b.dataset.remove); });
    $("btn-refresh").addEventListener("click", refresh);
    $("btn-settings").addEventListener("click", () => { $("view-settings").hidden = !$("view-settings").hidden; });
    $("btn-close-settings").addEventListener("click", () => { $("view-settings").hidden = true; });
    $("btn-logout").addEventListener("click", logout);
    $("btn-pin").addEventListener("click", togglePin);
    $("btn-logout-2").addEventListener("click", logout);
    $("poll").addEventListener("change", (e) => { state.pollMinutes = Number(e.target.value) || 5; save(); render(); schedule(); });
    $("btn-alerts").addEventListener("click", async () => { if ("Notification" in window) await Notification.requestPermission(); render(); });
    $("tz").textContent = `${TZ} (${local(new Date().toISOString()).split(" ").pop()})`;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        document.title = "SkyFi Order Tracker";
        const stale = !state.lastChecked || Date.now() - new Date(state.lastChecked) > 2 * 60e3;
        if (stale) refresh();
      }
    });
    setInterval(() => { $("status-line").textContent = statusLine(); }, 30e3);
  }

  bind();
  sizeInstalledWindow();
  render();
  if (key) { $("order-input").focus(); refresh(); } else { $("key-input").focus(); }
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
  window.__skyfiTest = { describe, completedAt, zShort, local };
})();
