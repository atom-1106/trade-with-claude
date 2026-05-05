// Browser script for the triage dashboard. Plain JS — kept in a separate
// file so the server can inline it without Node-side template-literal
// escaping issues. (An earlier String.raw approach broke the served JS
// because escaped backticks and escaped dollar-braces are not legal in
// browser JS outside a string literal.)
"use strict";
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const fmt = (s) => (s == null ? "—" : String(s));
// Render timestamps in Indian Standard Time (UTC+05:30) for consistency
// across operators in different browser timezones.
const _IST_OFFSET_MIN = 330;
const _padIst = (n) => (n < 10 ? "0" + n : "" + n);
const fmtTs = (s) => {
  if (s == null || s === "") return "—";
  const t = typeof s === "number" ? s : Date.parse(String(s));
  if (!isFinite(t)) return String(s);
  const d = new Date(t + _IST_OFFSET_MIN * 60000);
  return (
    d.getUTCFullYear() +
    "-" +
    _padIst(d.getUTCMonth() + 1) +
    "-" +
    _padIst(d.getUTCDate()) +
    " " +
    _padIst(d.getUTCHours()) +
    ":" +
    _padIst(d.getUTCMinutes()) +
    ":" +
    _padIst(d.getUTCSeconds()) +
    " IST"
  );
};

let activeId = null;
let lastRows = [];
let activeTab = "overview";
let lastG = 0;

// ---- time-ago ---------------------------------------------------------------
function timeAgo(iso) {
  if (!iso) return "—";
  const t = new Date(iso).getTime();
  if (!isFinite(t)) return iso;
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 45) return Math.floor(s) + "s ago";
  if (s < 90) return "1m ago";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 5400) return "1h ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  if (s < 86400 * 2) return "1d ago";
  if (s < 86400 * 30) return Math.floor(s / 86400) + "d ago";
  if (s < 86400 * 365) return Math.floor(s / 86400 / 30) + "mo ago";
  return Math.floor(s / 86400 / 365) + "y ago";
}

// ---- toasts -----------------------------------------------------------------
function toast(msg, kind) {
  kind = kind || "info";
  const el = document.createElement("div");
  el.className = "toast " + kind;
  const icon = kind === "ok" ? "✓" : kind === "err" ? "⚠" : "ℹ";
  el.innerHTML = '<span class="ico">' + icon + "</span><span></span>";
  el.lastChild.textContent = msg;
  $("#toasts").appendChild(el);
  setTimeout(() => {
    el.classList.add("fade");
    setTimeout(() => el.remove(), 250);
  }, 2800);
}

// ---- copy -------------------------------------------------------------------
function copy(text, label) {
  try {
    navigator.clipboard.writeText(text).then(
      () => toast((label || "Copied") + ": " + text, "ok"),
      () => toast("Copy failed", "err"),
    );
  } catch {
    toast("Copy unavailable", "err");
  }
}

// ---- header stats + sev distribution ----------------------------------------
async function refreshStats() {
  const s = await fetch("/api/stats").then((r) => r.json());
  const sev = s.bySeverity || {};
  const st = s.byStatus || {};
  const total =
    (sev.critical || 0) +
      (sev.high || 0) +
      (sev.medium || 0) +
      (sev.low || 0) +
      (sev.info || 0) || 1;
  const seg = (k) => Math.round(((sev[k] || 0) / total) * 100);
  const sevbar =
    '<span class="sevbar" title="severity distribution">' +
    '<i class="crit" style="width:' +
    seg("critical") +
    '%"></i>' +
    '<i class="high" style="width:' +
    seg("high") +
    '%"></i>' +
    '<i class="med"  style="width:' +
    seg("medium") +
    '%"></i>' +
    '<i class="low"  style="width:' +
    seg("low") +
    '%"></i>' +
    '<i class="info" style="width:' +
    seg("info") +
    '%"></i>' +
    "</span>";
  $("#stats").innerHTML = [
    '<span class="pill"><b>' +
      s.totalParents +
      "</b> parents · <b>" +
      s.totalAll +
      "</b> total</span>",
    '<span class="pill crit"><span class="dotc"></span>crit <b>' +
      (sev.critical || 0) +
      "</b></span>",
    '<span class="pill high"><span class="dotc"></span>high <b>' +
      (sev.high || 0) +
      "</b></span>",
    '<span class="pill med"><span class="dotc"></span>med  <b>' +
      (sev.medium || 0) +
      "</b></span>",
    '<span class="pill low"><span class="dotc"></span>low  <b>' +
      (sev.low || 0) +
      "</b></span>",
    sevbar,
    '<span class="pill">open <b>' +
      (st.open || 0) +
      "</b> · wf <b>" +
      (st.wontfix || 0) +
      "</b> · res <b>" +
      (st.resolved || 0) +
      "</b></span>",
  ].join("");
}

// ---- list -------------------------------------------------------------------
function listSkeleton(n) {
  let html = "";
  for (let i = 0; i < n; i++)
    html +=
      '<div class="sk-row"><div class="sk-line m"></div><div class="sk-line s"></div></div>';
  return html;
}

async function refreshList() {
  const params = new URLSearchParams();
  const status = $("#f-status").value;
  if (status) params.set("status", status);
  const sev = $("#f-sev").value;
  if (sev) params.set("minSeverity", sev);
  const layer = $("#f-layer").value;
  if (layer) params.set("layer", layer);
  const cat = $("#f-cat").value.trim();
  if (cat) params.set("category", cat);
  const rule = $("#f-rule").value.trim();
  if (rule) params.set("ruleId", rule);
  params.set("limit", "300");
  const list = $("#list");
  if (list.children.length === 0) list.innerHTML = listSkeleton(6);
  let rows = [];
  try {
    rows = await fetch("/api/findings?" + params.toString()).then((r) =>
      r.json(),
    );
  } catch (e) {
    list.innerHTML =
      '<div class="empty"><div class="ico">⚠</div><div class="ti">Network error</div></div>';
    return;
  }

  const q = $("#f-q").value.trim().toLowerCase();
  if (q) {
    rows = rows.filter(
      (r) =>
        (r.title || "").toLowerCase().includes(q) ||
        (r.rule_id || "").toLowerCase().includes(q) ||
        (r.category || "").toLowerCase().includes(q),
    );
  }
  lastRows = rows;
  $("#list-count").textContent =
    rows.length + " finding" + (rows.length === 1 ? "" : "s");

  if (!rows.length) {
    list.innerHTML =
      '<div class="empty"><div class="ico">◌</div>' +
      '<div class="ti">No findings match</div>' +
      '<div class="hint">Try widening filters or clearing the search.</div></div>';
    return;
  }

  list.innerHTML = rows
    .map((r) => {
      const occ =
        r.occurrence_count > 1
          ? '<span class="occ">×' + r.occurrence_count + "</span>"
          : "";
      const enr = r.enrichment_status
        ? '<span class="badge">' + escapeHtml(r.enrichment_status) + "</span>"
        : "";
      const ago = timeAgo(r.last_seen_at);
      const tip = fmtTs(r.last_seen_at);
      return (
        '<div class="row ' +
        r.severity +
        '" data-id="' +
        r.finding_id +
        '">' +
        "<div>" +
        '<div class="top">' +
        '<span class="sev ' +
        r.severity +
        '">' +
        r.severity +
        "</span>" +
        '<span class="title">' +
        escapeHtml(r.title) +
        "</span>" +
        "</div>" +
        '<div class="meta">' +
        '<span class="badge layer">L' +
        r.layer +
        "</span>" +
        '<span class="badge">' +
        escapeHtml(r.category) +
        "</span>" +
        '<span class="badge">' +
        escapeHtml(r.rule_id) +
        "</span>" +
        enr +
        "</div>" +
        "</div>" +
        '<div class="right">' +
        occ +
        '<span title="' +
        tip +
        '">' +
        ago +
        "</span>" +
        "</div>" +
        "</div>"
      );
    })
    .join("");

  list.querySelectorAll(".row").forEach((el) => {
    el.addEventListener("click", () => loadDetail(Number(el.dataset.id)));
    if (Number(el.dataset.id) === activeId) el.classList.add("active");
  });
}

// ---- detail -----------------------------------------------------------------
function detailSkeleton() {
  return (
    '<div class="detail">' +
    '<div class="sk-line l" style="height:20px;width:70%"></div>' +
    '<div class="sk-line s" style="margin-top:10px"></div>' +
    '<section><div class="sk-line m"></div><div class="sk-line l"></div></section>' +
    '<section><div class="sk-line l"></div><div class="sk-line m"></div></section>' +
    "</div>"
  );
}

async function loadDetail(id) {
  activeId = id;
  document.body.classList.add("detail-open");
  document
    .querySelectorAll(".row.active")
    .forEach((e) => e.classList.remove("active"));
  const row = document.querySelector('.row[data-id="' + id + '"]');
  if (row) {
    row.classList.add("active");
    row.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  $("#detail").innerHTML = detailSkeleton();
  let f, triggers;
  try {
    const r1 = fetch("/api/findings/" + id).then((r) => r.json());
    const r2 = fetch("/api/findings/" + id + "/triggers")
      .then((r) => r.json())
      .catch(() => []);
    f = await r1;
    triggers = await r2;
  } catch (e) {
    $("#detail").innerHTML =
      '<div class="empty"><div class="ico">⚠</div><div class="ti">Failed to load</div></div>';
    return;
  }
  if (f.error) {
    $("#detail").innerHTML =
      '<div class="empty"><div class="ico">∅</div><div class="ti">' +
      escapeHtml(f.error) +
      "</div></div>";
    return;
  }
  renderDetail(f, triggers);
}

function renderDetail(f, triggers) {
  const enr = f.body && f.body.enrichment;
  const news = f.body && f.body.newsDuringWindow;
  const acs = (f.body && f.body.acceptanceCriteria) || [];
  const cps = (f.body && f.body.codePointers) || [];
  const tb = f.body && f.body.triggeredBy;
  const sd = f.body && f.body.sweepData;

  const tabs = [
    { k: "overview", l: "Overview", n: "" },
    { k: "sweep", l: "Sweep", n: sd ? "1" : "" },
    { k: "code", l: "Code", n: cps.length ? String(cps.length) : "" },
    { k: "meta", l: "Meta", n: "" },
  ];
  if (!sd && activeTab === "sweep") activeTab = "overview";

  const tabsHtml = tabs
    .map(
      (t) =>
        '<div class="tab ' +
        (t.k === activeTab ? "on" : "") +
        '" data-tab="' +
        t.k +
        '">' +
        t.l +
        (t.n ? ' <span class="n">' + t.n + "</span>" : "") +
        "</div>",
    )
    .join("");

  const overviewHtml =
    (enr && enr.rewrittenOneLine
      ? "<section>" +
        '<h3>Narrative <span class="acc"></span><span style="color:var(--muted-2);font-weight:500">' +
        escapeHtml(enr.model || "?") +
        "</span></h3>" +
        '<div class="narrative">' +
        escapeHtml(enr.rewrittenOneLine) +
        "</div>" +
        (enr.riskCallout
          ? '<div class="risk">⚠ ' + escapeHtml(enr.riskCallout) + "</div>"
          : "") +
        ((enr.proposedFixOptions || []).length
          ? '<ul class="fixes">' +
            enr.proposedFixOptions
              .map((o) => "<li>" + escapeHtml(o) + "</li>")
              .join("") +
            "</ul>"
          : "") +
        "</section>"
      : "") +
    (tb || (triggers && triggers.length)
      ? '<section class="chain">' +
        '<h3>Trigger chain<span class="acc"></span></h3>' +
        (tb
          ? '<div class="item"><span class="arrow">↑</span>Triggered by ' +
            '<a onclick="loadDetail(' +
            tb.findingId +
            ')">#' +
            tb.findingId +
            "</a>" +
            '<span class="badge layer">L' +
            tb.layer +
            "</span>" +
            '<span class="badge">' +
            escapeHtml(tb.ruleId) +
            "</span>" +
            (tb.metric
              ? '<span class="badge">' + escapeHtml(tb.metric) + "</span>"
              : "") +
            "</div>"
          : "") +
        (triggers || [])
          .map(
            (t) =>
              '<div class="item"><span class="arrow">↓</span>Triggered ' +
              '<a onclick="loadDetail(' +
              t.finding_id +
              ')">#' +
              t.finding_id +
              "</a>" +
              '<span class="sev ' +
              t.severity +
              '">' +
              t.severity +
              "</span>" +
              escapeHtml(t.title) +
              "</div>",
          )
          .join("") +
        "</section>"
      : "") +
    "<section>" +
    '<h3>Detail<span class="acc"></span></h3>' +
    "<div>" +
    escapeHtml((f.body && f.body.detailed) || "(no detail)") +
    "</div>" +
    "</section>" +
    "<section>" +
    '<h3>Acceptance criteria<span class="acc"></span></h3>' +
    (acs.length === 0
      ? '<div class="sub">none</div>'
      : acs
          .map(
            (a) =>
              '<div style="margin:5px 0"><b>' +
              escapeHtml(a.label) +
              '</b>: <code class="kbd">' +
              escapeHtml(a.command) +
              "</code> → " +
              escapeHtml(a.expect) +
              "</div>",
          )
          .join("")) +
    "</section>" +
    (news
      ? "<section>" +
        "<h3>News during window — " +
        escapeHtml(news.source) +
        '<span class="acc"></span></h3>' +
        (news.events || [])
          .map(
            (e) =>
              '<div style="padding:4px 0">' +
              fmtTs(e.ts) +
              " · <b>" +
              escapeHtml(e.impact) +
              "</b> · " +
              escapeHtml(e.title) +
              (e.currency ? " (" + escapeHtml(e.currency) + ")" : "") +
              "</div>",
          )
          .join("") +
        "</section>"
      : "");

  const sweepHtml =
    sd && Array.isArray(sd.points) && sd.points.length
      ? "<section>" +
        '<h3>Threshold sweep — expectancy (pips)<span class="acc"></span></h3>' +
        '<div class="chartwrap" id="chartwrap">' +
        renderSweepChart(sd) +
        "</div>" +
        '<div class="chart-legend">' +
        '<span class="lk"><i class="line"></i>expectancy</span>' +
        '<span class="lk"><i class="cur"></i>current ' +
        sd.current.toFixed(2) +
        "</span>" +
        (sd.bestThreshold != null
          ? '<span class="lk"><i class="best"></i>best ' +
            sd.bestThreshold.toFixed(2) +
            "</span>"
          : "") +
        '<span style="margin-left:auto;color:var(--ok);font-weight:600">+' +
        sd.upliftPips.toFixed(2) +
        " pips uplift</span>" +
        "</div>" +
        "</section>"
      : '<div class="empty"><div class="ico">∿</div><div class="ti">No sweep data</div><div class="hint">This finding has no counterfactual sweep attached.</div></div>';

  const codeHtml =
    cps.length === 0
      ? '<div class="empty"><div class="ico">⌗</div><div class="ti">No code pointers</div></div>'
      : '<section><h3>Code pointers<span class="acc"></span></h3>' +
        cps
          .map(
            (p) =>
              '<div style="padding:6px 0;display:flex;gap:10px;align-items:center">' +
              '<code class="kbd">' +
              escapeHtml(p.file) +
              ":" +
              p.line_start +
              "</code>" +
              '<span style="color:var(--muted)">·</span>' +
              "<span>" +
              escapeHtml(p.symbol_name) +
              "</span>" +
              "</div>",
          )
          .join("") +
        "</section>";

  const metaHtml =
    "<section>" +
    '<h3>Identifiers<span class="acc"></span></h3>' +
    '<div class="kv">' +
    '<b>finding_id</b><span><code class="kbd">' +
    f.finding_id +
    '</code> <span class="copy" data-copy="' +
    f.finding_id +
    '" data-label="finding_id">copy</span></span>' +
    '<b>cluster_id</b><span><code class="kbd">' +
    escapeHtml(f.cluster_id) +
    '</code> <span class="copy" data-copy="' +
    escapeHtml(f.cluster_id) +
    '" data-label="cluster_id">copy</span></span>' +
    "<b>created_at</b><span>" +
    fmtTs(f.created_at) +
    ' <span style="color:var(--muted-2)">(' +
    timeAgo(f.created_at) +
    ")</span></span>" +
    "<b>last_seen_at</b><span>" +
    fmtTs(f.last_seen_at) +
    ' <span style="color:var(--muted-2)">(' +
    timeAgo(f.last_seen_at) +
    ")</span></span>" +
    "<b>related_run_ids</b><span>" +
    ((f.related_run_ids || []).map(escapeHtml).join(", ") || "—") +
    "</span>" +
    "<b>enrichment_attempts</b><span>" +
    fmt(f.enrichment_attempts) +
    "</span>" +
    "<b>enrichment_cost_usd</b><span>" +
    fmt(f.enrichment_cost_usd) +
    "</span>" +
    "<b>occurrence_count</b><span>" +
    fmt(f.occurrence_count) +
    "</span>" +
    "</div>" +
    "</section>";

  const sevTag =
    '<span class="sev ' + f.severity + '">' + f.severity + "</span>";
  const idLink =
    '<span class="copy" data-copy="' +
    f.finding_id +
    '" data-label="finding_id">#' +
    f.finding_id +
    "</span>";
  const actionsHtml =
    '<div class="actionsbar">' +
    (f.status === "open"
      ? '<button onclick="doWontfix(' +
        f.finding_id +
        ')">Won&rsquo;t fix · 30d <span class="kbd">w</span></button>' +
        '<button class="secondary" onclick="doResolve(' +
        f.finding_id +
        ')">Resolve <span class="kbd">r</span></button>'
      : '<button class="secondary" onclick="doReopen(' +
        f.finding_id +
        ')">Re-open <span class="kbd">R</span></button>' +
        '<span style="align-self:center;color:var(--muted);font-size:11.5px;margin-left:4px">' +
        "status: <b>" +
        escapeHtml(f.status) +
        "</b>" +
        "</span>") +
    "</div>";

  $("#detail").innerHTML =
    '<div class="detail">' +
    '<div class="head">' +
    "<h2>" +
    escapeHtml(f.title) +
    "</h2>" +
    '<div class="sub">' +
    sevTag +
    '<span class="badge layer">L' +
    f.layer +
    "</span>" +
    '<span class="badge">' +
    escapeHtml(f.category) +
    "</span>" +
    '<span class="badge">' +
    escapeHtml(f.rule_id) +
    "</span>" +
    '<span class="dot">·</span>' +
    idLink +
    '<span class="dot">·</span>' +
    "<span>seen " +
    f.occurrence_count +
    "×</span>" +
    '<span class="dot">·</span>' +
    '<span title="' +
    fmtTs(f.last_seen_at) +
    '">' +
    timeAgo(f.last_seen_at) +
    "</span>" +
    "</div>" +
    "</div>" +
    '<div class="tabs">' +
    tabsHtml +
    "</div>" +
    '<div class="tabpanel ' +
    (activeTab === "overview" ? "on" : "") +
    '" data-panel="overview">' +
    overviewHtml +
    "</div>" +
    '<div class="tabpanel ' +
    (activeTab === "sweep" ? "on" : "") +
    '" data-panel="sweep">' +
    sweepHtml +
    "</div>" +
    '<div class="tabpanel ' +
    (activeTab === "code" ? "on" : "") +
    '" data-panel="code">' +
    codeHtml +
    "</div>" +
    '<div class="tabpanel ' +
    (activeTab === "meta" ? "on" : "") +
    '" data-panel="meta">' +
    metaHtml +
    "</div>" +
    actionsHtml +
    "</div>";

  $$(".tab").forEach((t) =>
    t.addEventListener("click", () => switchTab(t.dataset.tab)),
  );
  $$(".copy").forEach((c) =>
    c.addEventListener("click", () => copy(c.dataset.copy, c.dataset.label)),
  );
  wireChartHover();
}

function switchTab(k) {
  activeTab = k;
  $$(".tab").forEach((t) => t.classList.toggle("on", t.dataset.tab === k));
  $$(".tabpanel").forEach((p) =>
    p.classList.toggle("on", p.dataset.panel === k),
  );
  if (k === "sweep") wireChartHover();
}

// ---- actions ----------------------------------------------------------------
async function doWontfix(id) {
  const reason = prompt("Reason (optional):") || "";
  const until = new Date(Date.now() + 30 * 86400000).toISOString();
  try {
    await fetch("/api/findings/" + id + "/wontfix", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ until, reason }),
    });
    toast("Marked won't-fix for 30 days", "ok");
  } catch (e) {
    toast("Action failed", "err");
    return;
  }
  await refreshAll();
  loadDetail(id);
}
async function doReopen(id) {
  try {
    await fetch("/api/findings/" + id + "/reopen", { method: "POST" });
    toast("Re-opened", "ok");
  } catch {
    toast("Action failed", "err");
    return;
  }
  await refreshAll();
  loadDetail(id);
}
async function doResolve(id) {
  try {
    await fetch("/api/findings/" + id + "/resolve", { method: "POST" });
    toast("Resolved", "ok");
  } catch {
    toast("Action failed", "err");
    return;
  }
  await refreshAll();
  loadDetail(id);
}

// ---- utils ------------------------------------------------------------------
function escapeHtml(s) {
  return String(s == null ? "" : s).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
}

// ---- chart ------------------------------------------------------------------
function renderSweepChart(sd) {
  const W = 640,
    H = 220,
    PL = 38,
    PR = 18,
    PT = 16,
    PB = 30;
  const pts = sd.points.slice().sort((a, b) => a.threshold - b.threshold);
  const xs = pts.map((p) => p.threshold);
  const ys = pts.map((p) => p.expectancyPips);
  const xMin = Math.min.apply(null, xs),
    xMax = Math.max.apply(null, xs);
  const yMin = Math.min.apply(null, ys.concat([0])),
    yMax = Math.max.apply(null, ys.concat([0]));
  const sx = (x) =>
    PL + (W - PL - PR) * (xMax === xMin ? 0.5 : (x - xMin) / (xMax - xMin));
  const sy = (y) =>
    H - PB - (H - PT - PB) * (yMax === yMin ? 0.5 : (y - yMin) / (yMax - yMin));

  let grid = "";
  for (let i = 0; i <= 4; i++) {
    const yv = yMin + ((yMax - yMin) * i) / 4;
    const py = sy(yv);
    grid +=
      '<line class="grid" x1="' +
      PL +
      '" y1="' +
      py.toFixed(1) +
      '" x2="' +
      (W - PR) +
      '" y2="' +
      py.toFixed(1) +
      '"/>';
    grid +=
      '<text class="lbl" x="' +
      (PL - 6) +
      '" y="' +
      (py + 3).toFixed(1) +
      '" text-anchor="end">' +
      yv.toFixed(1) +
      "</text>";
  }
  let xticks = "";
  for (let i = 0; i <= 4; i++) {
    const xv = xMin + ((xMax - xMin) * i) / 4;
    const px = sx(xv);
    xticks +=
      '<text class="lbl" x="' +
      px.toFixed(1) +
      '" y="' +
      (H - PB + 14) +
      '" text-anchor="middle">' +
      xv.toFixed(2) +
      "</text>";
  }

  const linePath = pts
    .map(
      (p, i) =>
        (i === 0 ? "M" : "L") +
        sx(p.threshold).toFixed(1) +
        "," +
        sy(p.expectancyPips).toFixed(1),
    )
    .join(" ");
  const y0 = sy(0);
  const areaPath =
    linePath +
    " L" +
    sx(pts[pts.length - 1].threshold).toFixed(1) +
    "," +
    y0.toFixed(1) +
    " L" +
    sx(pts[0].threshold).toFixed(1) +
    "," +
    y0.toFixed(1) +
    " Z";
  const dots = pts
    .map((p) => {
      const cls =
        p.threshold === sd.bestThreshold
          ? "pt best"
          : Math.abs(p.threshold - sd.current) < 1e-9
            ? "pt cur"
            : "pt";
      const r = cls === "pt" ? 3 : 5;
      return (
        '<circle class="' +
        cls +
        '" cx="' +
        sx(p.threshold).toFixed(1) +
        '" cy="' +
        sy(p.expectancyPips).toFixed(1) +
        '" r="' +
        r +
        '">' +
        "<title>thr=" +
        p.threshold.toFixed(2) +
        "  exp=" +
        p.expectancyPips.toFixed(2) +
        "  n=" +
        p.trades +
        "</title></circle>"
      );
    })
    .join("");

  return (
    '<svg class="chart" viewBox="0 0 ' +
    W +
    " " +
    H +
    '" preserveAspectRatio="xMidYMid meet">' +
    '<defs><linearGradient id="area-grad" x1="0" x2="0" y1="0" y2="1">' +
    '<stop offset="0%" stop-color="#7ab7ff" stop-opacity="0.35"/>' +
    '<stop offset="100%" stop-color="#7ab7ff" stop-opacity="0"/>' +
    "</linearGradient></defs>" +
    grid +
    '<line class="axis" x1="' +
    PL +
    '" y1="' +
    PT +
    '" x2="' +
    PL +
    '" y2="' +
    (H - PB) +
    '"/>' +
    '<line class="axis" x1="' +
    PL +
    '" y1="' +
    (H - PB) +
    '" x2="' +
    (W - PR) +
    '" y2="' +
    (H - PB) +
    '"/>' +
    '<path class="area" d="' +
    areaPath +
    '"/>' +
    '<path class="line" d="' +
    linePath +
    '"/>' +
    dots +
    xticks +
    '<line class="crosshair" id="ch-x" x1="0" y1="' +
    PT +
    '" x2="0" y2="' +
    (H - PB) +
    '"/>' +
    '<text class="axlbl" x="' +
    (PL + W - PR) / 2 +
    '" y="' +
    (H - 4) +
    '" text-anchor="middle">threshold</text>' +
    "</svg>"
  );
}

function wireChartHover() {
  const wrap = document.getElementById("chartwrap");
  if (!wrap) return;
  const svg = wrap.querySelector("svg");
  const ch = wrap.querySelector("#ch-x");
  if (!svg || !ch) return;
  wrap.addEventListener("mousemove", (ev) => {
    const r = svg.getBoundingClientRect();
    const vbW = svg.viewBox.baseVal.width;
    const x = (ev.clientX - r.left) * (vbW / r.width);
    ch.setAttribute("x1", x);
    ch.setAttribute("x2", x);
    wrap.classList.add("hover");
  });
  wrap.addEventListener("mouseleave", () => wrap.classList.remove("hover"));
}

// ---- refresh orchestration --------------------------------------------------
async function refreshAll() {
  await Promise.all([refreshStats(), refreshList()]);
}

// ---- filter wiring ----------------------------------------------------------
["f-status", "f-sev", "f-layer"].forEach((id) =>
  $("#" + id).addEventListener("change", refreshAll),
);
["f-cat", "f-rule"].forEach((id) =>
  $("#" + id).addEventListener("input", debounce(refreshAll, 250)),
);
$("#f-q").addEventListener("input", debounce(refreshList, 150));
$("#f-clear").addEventListener("click", () => {
  $("#f-status").value = "open";
  $("#f-sev").value = "low";
  $("#f-layer").value = "";
  $("#f-cat").value = "";
  $("#f-rule").value = "";
  $("#f-q").value = "";
  refreshAll();
  toast("Filters cleared", "info");
});

function debounce(fn, ms) {
  let t;
  return function () {
    const args = arguments;
    clearTimeout(t);
    t = setTimeout(() => fn.apply(null, args), ms);
  };
}

// ---- density toggle ---------------------------------------------------------
(function () {
  const saved = localStorage.getItem("triage.density") || "cozy";
  setDensity(saved);
  $$(".density button").forEach((b) =>
    b.addEventListener("click", () => setDensity(b.dataset.d)),
  );
})();
function setDensity(d) {
  document.body.classList.toggle("compact", d === "compact");
  $$(".density button").forEach((b) =>
    b.classList.toggle("on", b.dataset.d === d),
  );
  try {
    localStorage.setItem("triage.density", d);
  } catch {}
}

// ---- help modal -------------------------------------------------------------
$("#help-btn").addEventListener("click", () =>
  $("#help-modal").classList.add("on"),
);
$("#help-modal").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) e.currentTarget.classList.remove("on");
});

// ---- keyboard nav -----------------------------------------------------------
document.addEventListener("keydown", (e) => {
  const tag = (e.target && e.target.tagName) || "";
  const inField = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  if (e.key === "Escape") {
    if ($("#help-modal").classList.contains("on")) {
      $("#help-modal").classList.remove("on");
      return;
    }
    if (inField) {
      e.target.blur();
    }
    if ($("#f-q").value) {
      $("#f-q").value = "";
      refreshList();
    }
    return;
  }
  if (inField) return;

  if (e.key === "?") {
    $("#help-modal").classList.add("on");
    e.preventDefault();
    return;
  }
  if (e.key === "/") {
    $("#f-q").focus();
    e.preventDefault();
    return;
  }
  if (e.key === "j" || e.key === "k") {
    moveSel(e.key === "j" ? 1 : -1);
    e.preventDefault();
    return;
  }
  if (e.key === "Enter" && activeId != null) {
    loadDetail(activeId);
    return;
  }
  if (e.key === "g") {
    const now = Date.now();
    if (now - lastG < 600) {
      const first = lastRows[0];
      if (first) loadDetail(first.finding_id);
      lastG = 0;
    } else lastG = now;
    return;
  }
  if (e.key === "1") {
    switchTab("overview");
    return;
  }
  if (e.key === "2") {
    switchTab("sweep");
    return;
  }
  if (e.key === "3") {
    switchTab("code");
    return;
  }
  if (e.key === "4") {
    switchTab("meta");
    return;
  }
  if (e.key === "w" && activeId != null) {
    doWontfix(activeId);
    return;
  }
  if (e.key === "r" && activeId != null) {
    doResolve(activeId);
    return;
  }
  if (e.key === "R" && activeId != null) {
    doReopen(activeId);
    return;
  }
});
function moveSel(dir) {
  if (!lastRows.length) return;
  const idx = lastRows.findIndex((r) => r.finding_id === activeId);
  let next = idx + dir;
  if (idx < 0) next = dir > 0 ? 0 : lastRows.length - 1;
  next = Math.max(0, Math.min(lastRows.length - 1, next));
  loadDetail(lastRows[next].finding_id);
}

// ---- live (SSE) -------------------------------------------------------------
function openLive() {
  const live = $("#live");
  const lbl = $("#live-label");
  let es;
  const connect = () => {
    try {
      es = new EventSource("/api/events");
    } catch {
      lbl.textContent = "unavailable";
      return;
    }
    es.onopen = () => {
      live.classList.add("on");
      lbl.textContent = "live";
    };
    es.addEventListener("tick", () => {
      refreshAll();
      if (activeId != null) loadDetail(activeId);
    });
    es.onerror = () => {
      live.classList.remove("on");
      lbl.textContent = "reconnecting…";
      try {
        es.close();
      } catch {}
      setTimeout(connect, 3000);
    };
  };
  connect();
}

refreshAll();
openLive();
