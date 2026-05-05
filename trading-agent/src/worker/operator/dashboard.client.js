/* eslint-disable */
// Operator dashboard browser script.
// IMPORTANT: This file must contain no backtick or dollar-brace template
// markers (regression invariant — see worker.operator.server.test.ts).

(function () {
  "use strict";

  var state = {
    symbols: [],
    setups: [],
    selected: null,
    detail: null,
    tab: "overview",
    graph: null,
    graphLoadedFor: null,
    graphLoading: false,
    density: localStorage.getItem("op-density") || "cozy",
    filters: {
      q: "",
      verdict: "",
      grade: "",
      htfBias: "",
    },
  };

  function $(sel, root) {
    return (root || document).querySelector(sel);
  }
  function $$(sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  }

  function fmtMs(ms) {
    if (ms == null) return "—";
    if (ms < 1000) return ms + "ms";
    if (ms < 60000) return (ms / 1000).toFixed(1) + "s";
    var m = Math.floor(ms / 60000),
      s = Math.floor((ms % 60000) / 1000);
    if (ms < 3600000) return m + "m " + s + "s";
    var h = Math.floor(ms / 3600000),
      mm = Math.floor((ms % 3600000) / 60000);
    return h + "h " + mm + "m";
  }
  function fmtAgo(ts) {
    if (!ts) return "—";
    var d = Date.now() - ts;
    if (d < 1000) return "just now";
    if (d < 60000) return Math.floor(d / 1000) + "s ago";
    if (d < 3600000) return Math.floor(d / 60000) + "m ago";
    if (d < 86400000) return Math.floor(d / 3600000) + "h ago";
    return Math.floor(d / 86400000) + "d ago";
  }
  // Render timestamps in Indian Standard Time (UTC+05:30) so the
  // operator UI matches the main dashboard regardless of browser TZ.
  var IST_OFFSET_MIN_OP = 330;
  function _padOp(n) {
    return n < 10 ? "0" + n : "" + n;
  }
  function isoOf(ts) {
    if (ts == null || ts === "") return "";
    var t = typeof ts === "number" ? ts : Date.parse(String(ts));
    if (!isFinite(t)) return "";
    var d = new Date(t + IST_OFFSET_MIN_OP * 60000);
    return (
      d.getUTCFullYear() +
      "-" +
      _padOp(d.getUTCMonth() + 1) +
      "-" +
      _padOp(d.getUTCDate()) +
      " " +
      _padOp(d.getUTCHours()) +
      ":" +
      _padOp(d.getUTCMinutes()) +
      ":" +
      _padOp(d.getUTCSeconds()) +
      " IST"
    );
  }

  function verdictKind(v) {
    if (!v) return "info";
    if (v === "TRADE") return "ok";
    if (
      v === "NO_TRADE" ||
      v === "skipped_no_new_data" ||
      v === "skipped_locked"
    )
      return "muted";
    if (v === "error") return "crit";
    if (v.indexOf("gate") === 0 || v.indexOf("aborted") === 0) return "warn";
    return "info";
  }
  function verdictBadge(v) {
    var k = verdictKind(v);
    var cls = "vbadge " + k;
    return '<span class="' + cls + '">' + (v || "—") + "</span>";
  }
  function gradePill(g) {
    if (!g) return "";
    var k = "low";
    if (g === "A+" || g === "A") k = "ok";
    else if (g === "B") k = "med";
    else if (g === "C") k = "warn";
    return '<span class="grade ' + k + '">' + g + "</span>";
  }

  // ── Toasts ─────────────────────────────────────────────────────────────
  function toast(msg, kind) {
    var box = $("#toasts");
    if (!box) return;
    var el = document.createElement("div");
    el.className = "toast " + (kind || "info");
    el.innerHTML =
      '<span class="ico">' +
      (kind === "ok" ? "✓" : kind === "err" ? "✕" : "•") +
      "</span><span></span>";
    el.lastChild.textContent = msg;
    box.appendChild(el);
    setTimeout(function () {
      el.classList.add("fade");
    }, 2200);
    setTimeout(function () {
      el.remove();
    }, 2500);
  }

  // ── Header status pills ────────────────────────────────────────────────
  function renderStatus(s) {
    var box = $("#stats");
    if (!box || !s) return;
    var sched = s.paused ? "paused" : s.running ? "running" : "stopped";
    var schedKind = s.paused ? "warn" : s.running ? "ok" : "crit";
    var nextIn = s.nextTickAt ? Math.max(0, s.nextTickAt - Date.now()) : null;
    box.innerHTML =
      "" +
      '<span class="pill ' +
      schedKind +
      '"><span class="dotc"></span>scheduler <b>' +
      sched +
      "</b></span>" +
      '<span class="pill"><b>' +
      s.profile +
      "</b> profile</span>" +
      '<span class="pill">' +
      s.symbols.length +
      " <b>symbols</b></span>" +
      '<span class="pill">interval <b>' +
      fmtMs(s.intervalMs) +
      "</b></span>" +
      '<span class="pill">conc <b>' +
      s.maxConcurrency +
      "</b></span>" +
      '<span class="pill">uptime <b>' +
      fmtMs(s.uptimeMs) +
      "</b></span>" +
      '<span class="pill">ticks <b>' +
      s.tickCount +
      "</b></span>" +
      (s.errorCount > 0
        ? '<span class="pill crit"><span class="dotc"></span>err <b>' +
          s.errorCount +
          "</b></span>"
        : "") +
      (nextIn != null
        ? '<span class="pill">next <b>' + fmtMs(nextIn) + "</b></span>"
        : "");
  }

  // ── Symbol list ────────────────────────────────────────────────────────
  function passFilter(row) {
    var f = state.filters;
    if (f.q && row.symbol.toLowerCase().indexOf(f.q.toLowerCase()) < 0)
      return false;
    if (f.verdict && row.verdict !== f.verdict) return false;
    if (f.grade && (row.grade || "") !== f.grade) return false;
    if (f.htfBias && (row.htfBias || "") !== f.htfBias) return false;
    return true;
  }

  function renderList() {
    var listEl = $("#list");
    var meta = $("#list-count");
    if (!listEl) return;
    var rows = state.symbols.filter(passFilter);
    meta.textContent = rows.length + " of " + state.symbols.length + " symbols";
    if (!rows.length) {
      listEl.innerHTML =
        '<div class="empty"><div class="ico">∅</div><div class="ti">No symbols match</div><div class="hint">Try clearing filters with <code class="kbd">Esc</code>.</div></div>';
      return;
    }
    var html = "";
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var k = verdictKind(r.verdict);
      var rowCls = "row " + k + (state.selected === r.symbol ? " active" : "");
      html +=
        '<div class="' +
        rowCls +
        '" data-sym="' +
        r.symbol +
        '">' +
        "<div>" +
        '<div class="top">' +
        '<span class="title">' +
        r.symbol +
        "</span>" +
        verdictBadge(r.verdict) +
        (r.grade ? gradePill(r.grade) : "") +
        "</div>" +
        '<div class="meta">' +
        (r.htfBias
          ? '<span class="badge layer">' + r.htfBias + "</span>"
          : "") +
        (r.tradeClass
          ? '<span class="badge">' + r.tradeClass + "</span>"
          : "") +
        (r.score != null
          ? '<span class="badge">score ' + r.score + "</span>"
          : "") +
        "<span>" +
        r.fetched +
        " fetched · " +
        r.ingested +
        " new</span>" +
        (r.error ? '<span class="badge err">' + r.error + "</span>" : "") +
        "</div>" +
        "</div>" +
        '<div class="right">' +
        '<span title="' +
        isoOf(r.at) +
        '">' +
        fmtAgo(r.at) +
        "</span>" +
        '<span class="occ">' +
        fmtMs(r.durationMs) +
        "</span>" +
        "</div>" +
        "</div>";
    }
    listEl.innerHTML = html;
    $$("#list .row", listEl).forEach(function (el) {
      el.addEventListener("click", function () {
        selectSymbol(el.getAttribute("data-sym"));
      });
    });
  }

  // ── Detail panel ───────────────────────────────────────────────────────
  function renderDetail() {
    var d = $("#detail");
    if (!d) return;
    if (!state.selected) {
      d.className = "empty";
      d.innerHTML =
        '<div class="ico">◎</div><div class="ti">No symbol selected</div><div class="hint">Pick a symbol on the left, or press <code class="kbd">j</code>/<code class="kbd">k</code> to navigate.</div>';
      return;
    }
    var det = state.detail;
    if (!det) {
      d.className = "detail";
      d.innerHTML =
        '<div class="sk-row"><div class="sk-line l"></div><div class="sk-line m"></div><div class="sk-line s"></div></div>';
      return;
    }
    var row = det.row || { symbol: state.selected, verdict: "—", at: 0 };
    d.className = "detail";

    var tabs = [
      { id: "overview", label: "Overview", n: null },
      {
        id: "pipeline",
        label: "Pipeline",
        n: pipelineSteps(det.latestAnalysis).length,
      },
      { id: "graph", label: "Decision Graph", n: graphNodeCount() },
      { id: "setups", label: "Setups", n: (det.recentSetups || []).length },
      {
        id: "analyses",
        label: "Analyses",
        n: (det.recentAnalyses || []).length,
      },
    ];
    var tabsHtml = tabs
      .map(function (t) {
        return (
          '<div class="tab ' +
          (state.tab === t.id ? "on" : "") +
          '" data-tab="' +
          t.id +
          '">' +
          t.label +
          (t.n != null ? ' <span class="n">' + t.n + "</span>" : "") +
          "</div>"
        );
      })
      .join("");

    d.innerHTML =
      "" +
      '<div class="head">' +
      "<h2>" +
      row.symbol +
      " " +
      verdictBadge(row.verdict) +
      " " +
      (row.grade ? gradePill(row.grade) : "") +
      "</h2>" +
      '<div class="sub">' +
      '<span title="' +
      isoOf(row.at) +
      '">last tick ' +
      fmtAgo(row.at) +
      "</span>" +
      '<span class="dot">·</span>' +
      "<span>" +
      (row.htfBias || "no htf") +
      "</span>" +
      '<span class="dot">·</span>' +
      "<span>" +
      fmtMs(row.durationMs) +
      "</span>" +
      (row.tradeClass
        ? '<span class="dot">·</span><span>' + row.tradeClass + "</span>"
        : "") +
      '<span class="dot">·</span><span class="copy" data-copy="' +
      row.symbol +
      '">copy id</span>' +
      "</div>" +
      "</div>" +
      '<div class="tabs">' +
      tabsHtml +
      "</div>" +
      '<div class="tabpanels">' +
      '<div class="tabpanel ' +
      (state.tab === "overview" ? "on" : "") +
      '" data-panel="overview">' +
      renderOverview(det) +
      "</div>" +
      '<div class="tabpanel ' +
      (state.tab === "pipeline" ? "on" : "") +
      '" data-panel="pipeline">' +
      renderPipeline(det) +
      "</div>" +
      '<div class="tabpanel ' +
      (state.tab === "graph" ? "on" : "") +
      '" data-panel="graph">' +
      renderDecisionGraph(det) +
      "</div>" +
      '<div class="tabpanel ' +
      (state.tab === "setups" ? "on" : "") +
      '" data-panel="setups">' +
      renderSetups(det) +
      "</div>" +
      '<div class="tabpanel ' +
      (state.tab === "analyses" ? "on" : "") +
      '" data-panel="analyses">' +
      renderAnalyses(det) +
      "</div>" +
      "</div>" +
      '<div class="actionsbar">' +
      '<button id="op-tick" data-sym="' +
      row.symbol +
      '">Force Tick <span class="kbd">t</span></button>' +
      '<button class="secondary" id="op-backfill" data-sym="' +
      row.symbol +
      '">Backfill <span class="kbd">b</span></button>' +
      '<button class="secondary" id="op-pause">Pause <span class="kbd">p</span></button>' +
      '<button class="secondary" id="op-resume">Resume <span class="kbd">r</span></button>' +
      "</div>";

    $$(".tab", d).forEach(function (el) {
      el.addEventListener("click", function () {
        state.tab = el.getAttribute("data-tab");
        if (state.tab === "graph") maybeLoadGraph();
        renderDetail();
      });
    });
    $$(".copy", d).forEach(function (el) {
      el.addEventListener("click", function () {
        var v = el.getAttribute("data-copy") || "";
        navigator.clipboard.writeText(v).then(function () {
          toast("copied " + v, "ok");
        });
      });
    });
    var tickBtn = $("#op-tick", d);
    if (tickBtn)
      tickBtn.addEventListener("click", function () {
        doForceTick(row.symbol);
      });
    var bfBtn = $("#op-backfill", d);
    if (bfBtn)
      bfBtn.addEventListener("click", function (ev) {
        var force = !!(ev && (ev.shiftKey || ev.altKey));
        doBackfill(row.symbol, { force: force });
      });
    var pauseBtn = $("#op-pause", d);
    if (pauseBtn) pauseBtn.addEventListener("click", doPause);
    var resumeBtn = $("#op-resume", d);
    if (resumeBtn) resumeBtn.addEventListener("click", doResume);
  }

  function renderOverview(det) {
    var row = det.row || {};
    var la = det.latestAnalysis;
    var html =
      "" +
      '<section><h3>Last Tick <span class="acc"></span></h3>' +
      '<div class="kv">' +
      "<b>verdict</b><span>" +
      verdictBadge(row.verdict) +
      "</span>" +
      "<b>grade</b><span>" +
      (row.grade ? gradePill(row.grade) : "—") +
      "</span>" +
      "<b>score</b><span>" +
      (row.score != null ? row.score : "—") +
      "</span>" +
      "<b>trade class</b><span>" +
      (row.tradeClass || "—") +
      "</span>" +
      "<b>htf bias</b><span>" +
      (row.htfBias || "—") +
      "</span>" +
      "<b>fetched / ingested</b><span>" +
      (row.fetched || 0) +
      " / " +
      (row.ingested || 0) +
      "</span>" +
      "<b>duration</b><span>" +
      fmtMs(row.durationMs) +
      "</span>" +
      "<b>at</b><span title='" +
      isoOf(row.at) +
      "'>" +
      fmtAgo(row.at) +
      "</span>" +
      (row.reason ? "<b>reason</b><span>" + row.reason + "</span>" : "") +
      (row.error
        ? "<b>error</b><span style='color:var(--crit)'>" + row.error + "</span>"
        : "") +
      "</div></section>";

    if (la && la.payload && la.payload.summary) {
      var s = la.payload.summary;
      html +=
        '<section><h3>Latest Analysis Summary <span class="acc"></span></h3>' +
        '<div class="kv">' +
        (s.entry != null ? "<b>entry</b><span>" + s.entry + "</span>" : "") +
        (s.stopLoss != null
          ? "<b>stop</b><span>" + s.stopLoss + "</span>"
          : "") +
        (s.takeProfit1 != null
          ? "<b>tp1</b><span>" + s.takeProfit1 + "</span>"
          : "") +
        (s.riskRewardRatio != null
          ? "<b>rr</b><span>" + s.riskRewardRatio + "</span>"
          : "") +
        (s.setupScore != null
          ? "<b>setup score</b><span>" + s.setupScore + "</span>"
          : "") +
        "</div>" +
        (la.payload.abortReason
          ? '<div class="risk">Aborted at step ' +
            (la.payload.abortedAt || "?") +
            ": " +
            la.payload.abortReason +
            "</div>"
          : "") +
        "</section>";
    }

    // ── AI synthesis (Atlas v2 agent envelope) ─────────────────────────
    if (la && la.payload && la.payload.agentEnvelope) {
      var env = la.payload.agentEnvelope;
      var armed = Array.isArray(env.armedSetups) ? env.armedSetups.length : 0;
      var muts = Array.isArray(env.setupMutations)
        ? env.setupMutations.length
        : 0;
      var analysis = (env.analysis || "").toString();
      html +=
        '<section><h3>AI Synthesis <span class="acc"></span></h3>' +
        '<div class="kv">' +
        "<b>armed</b><span>" +
        armed +
        "</span>" +
        "<b>mutations</b><span>" +
        muts +
        "</span>" +
        "</div>" +
        (analysis
          ? '<div style="margin-top:8px;padding:8px;background:var(--panel2,#1a1a1a);border-radius:4px;font-size:12px;line-height:1.5">' +
            analysis +
            "</div>"
          : "") +
        "</section>";
    }
    return html;
  }

  function pipelineSteps(la) {
    if (!la || !la.payload) return [];
    var p = la.payload;
    if (Array.isArray(p.pipelineTrace)) return p.pipelineTrace;
    if (p.summary && Array.isArray(p.summary.pipelineTrace))
      return p.summary.pipelineTrace;
    return [];
  }

  function renderPipeline(det) {
    var steps = pipelineSteps(det.latestAnalysis);
    if (!steps.length) {
      return '<section><div class="empty"><div class="ico">⌬</div><div class="ti">No pipeline trace</div><div class="hint">Trace will appear after the next tick that records step results.</div></div></section>';
    }
    var html =
      '<section><h3>17-Step Pipeline Trace <span class="acc"></span></h3><div class="chain">';
    for (var i = 0; i < steps.length; i++) {
      var st = steps[i];
      var status = (st.status || "ok").toLowerCase();
      var dot =
        status === "pass" || status === "ok"
          ? "ok"
          : status === "fail" || status === "abort"
            ? "crit"
            : status === "skip"
              ? "muted"
              : "warn";
      html +=
        '<div class="item">' +
        '<span class="dot-' +
        dot +
        '"></span>' +
        '<span class="badge">' +
        (st.step != null ? "#" + st.step : "—") +
        "</span>" +
        '<span style="flex:1">' +
        (st.name || "step") +
        "</span>" +
        '<span class="badge ' +
        dot +
        '">' +
        status +
        "</span>" +
        (st.ms != null
          ? '<span class="badge">' + fmtMs(st.ms) + "</span>"
          : "") +
        "</div>";
      if (st.reason)
        html +=
          '<div style="font-size:11.5px;color:var(--muted);padding:0 10px 6px 28px">' +
          st.reason +
          "</div>";
    }
    html += "</div></section>";
    return html;
  }

  function renderSetups(det) {
    var setups = det.recentSetups || [];
    if (!setups.length)
      return '<section><div class="empty"><div class="ico">○</div><div class="ti">No recent setups</div></div></section>';
    var html = '<section><h3>Recent Setups <span class="acc"></span></h3>';
    for (var i = 0; i < setups.length; i++) {
      var s = setups[i];
      html +=
        '<div class="chain"><div class="item">' +
        gradePill(s.grade) +
        '<span class="badge layer">' +
        s.direction +
        "</span>" +
        '<span style="flex:1">entry ' +
        (s.entry != null ? s.entry : "—") +
        " · stop " +
        (s.stop != null ? s.stop : "—") +
        " · tp " +
        (s.target != null ? s.target : "—") +
        "</span>" +
        (s.rr != null ? '<span class="badge">RR ' + s.rr + "</span>" : "") +
        '<span class="badge" title="' +
        s.ts +
        '">' +
        fmtAgo(new Date(s.ts).getTime()) +
        "</span>" +
        "</div></div>";
    }
    html += "</section>";
    return html;
  }

  function renderAnalyses(det) {
    var rows = det.recentAnalyses || [];
    if (!rows.length)
      return '<section><div class="empty"><div class="ico">○</div><div class="ti">No analyses recorded</div></div></section>';
    var html = '<section><h3>Recent Analyses <span class="acc"></span></h3>';
    for (var i = 0; i < rows.length; i++) {
      var a = rows[i];
      html +=
        '<div class="chain"><div class="item">' +
        '<span class="badge">#' +
        a.id +
        "</span>" +
        verdictBadge(a.verdict) +
        (a.grade ? gradePill(a.grade) : "") +
        '<span style="flex:1">' +
        (a.htf_bias || "no htf") +
        (a.score != null ? " · score " + a.score : "") +
        "</span>" +
        '<span class="badge" title="' +
        a.ts +
        '">' +
        fmtAgo(new Date(a.ts).getTime()) +
        "</span>" +
        "</div></div>";
    }
    html += "</section>";
    return html;
  }

  // ── Decision Graph ─────────────────────────────────────────────────────
  function currentAnalysisId() {
    var det = state.detail;
    if (!det || !det.latestAnalysis) return null;
    return det.latestAnalysis.id || null;
  }

  function graphNodeCount() {
    var g = state.graph;
    if (!g || !Array.isArray(g.nodes)) return null;
    // Subtract synthetic start/end if present.
    var n = g.nodes.length;
    for (var i = 0; i < g.nodes.length; i++) {
      if (g.nodes[i].id === "start" || g.nodes[i].id === "end") n--;
    }
    return n > 0 ? n : g.nodes.length;
  }

  function maybeLoadGraph() {
    var aid = currentAnalysisId();
    if (!aid) return;
    if (state.graphLoading) return;
    if (state.graphLoadedFor === aid && state.graph) return;
    state.graphLoading = true;
    state.graphLoadedFor = aid;
    fetch("/api/analyses/" + encodeURIComponent(aid) + "/decision-graph")
      .then(function (r) {
        if (r.status === 404) return null;
        return r.json();
      })
      .then(function (g) {
        state.graphLoading = false;
        state.graph = g;
        if (state.tab === "graph") renderDetail();
      })
      .catch(function () {
        state.graphLoading = false;
        state.graph = null;
        if (state.tab === "graph") renderDetail();
      });
  }

  function statusKey(s) {
    s = (s || "").toLowerCase();
    if (s === "passed" || s === "ok" || s === "pass") return "passed";
    if (s === "warned" || s === "warning") return "warned";
    if (s === "gate_blocked" || s === "blocked") return "gate_blocked";
    if (s === "failed" || s === "error" || s === "fail") return "failed";
    if (s === "skipped" || s === "skip") return "skipped";
    if (s === "synthetic") return "synthetic";
    return "passed";
  }

  function statusBadge(s) {
    var k = statusKey(s);
    if (k === "passed") return '<span class="vbadge ok">passed</span>';
    if (k === "warned") return '<span class="vbadge warn">warned</span>';
    if (k === "gate_blocked") return '<span class="vbadge warn">blocked</span>';
    if (k === "failed") return '<span class="vbadge crit">failed</span>';
    if (k === "skipped") return '<span class="vbadge muted">skipped</span>';
    if (k === "synthetic") return '<span class="vbadge muted">marker</span>';
    return '<span class="vbadge muted">' + s + "</span>";
  }

  function escHtml(v) {
    if (v == null) return "";
    return String(v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function highlightLine(h) {
    if (!h || typeof h !== "object") return "";
    var out = "";
    for (var k in h) {
      if (!Object.prototype.hasOwnProperty.call(h, k)) continue;
      var v = h[k];
      if (v == null) continue;
      var rendered;
      if (typeof v === "object") {
        try {
          rendered = escHtml(JSON.stringify(v));
        } catch (e) {
          rendered = "[obj]";
        }
      } else {
        rendered = escHtml(v);
      }
      out += "<span><b>" + escHtml(k) + ":</b>" + rendered + "</span>";
    }
    return out;
  }

  function renderDecisionGraph(det) {
    var aid = currentAnalysisId();
    if (!aid) {
      return '<section><div class="empty"><div class="ico">⌬</div><div class="ti">No analysis yet</div><div class="hint">Decision graphs are recorded after each pipeline run.</div></div></section>';
    }
    if (state.graphLoading && !state.graph) {
      return '<section><div class="sk-row"><div class="sk-line l"></div><div class="sk-line m"></div><div class="sk-line s"></div></div></section>';
    }
    var g = state.graph;
    if (!g) {
      return (
        '<section><div class="empty"><div class="ico">⌬</div><div class="ti">No decision graph for analysis #' +
        aid +
        "</div><div class=\"hint\">Either the worker hasn't persisted one yet, or the migration hasn't been applied.</div></div></section>"
      );
    }

    // Header strip
    var verdict = g.final_verdict || "—";
    var headerCls =
      verdict === "TRADE"
        ? "ok"
        : verdict === "NO_TRADE" || verdict === "gate_blocked"
          ? "warn"
          : verdict === "error" || verdict === "failed"
            ? "crit"
            : "muted";
    var strip =
      '<div class="dg-strip">' +
      '<span class="seg"><b>verdict</b><span class="vbadge ' +
      headerCls +
      '">' +
      escHtml(verdict) +
      "</span></span>" +
      '<span class="seg"><b>steps</b><span class="v">' +
      (g.steps_completed || 0) +
      " / " +
      (g.total_steps || 0) +
      "</span></span>" +
      '<span class="seg"><b>duration</b><span class="v">' +
      fmtMs(g.total_ms) +
      "</span></span>" +
      '<span class="seg"><b>profile</b><span class="v">' +
      escHtml(g.profile || "—") +
      "</span></span>" +
      '<span class="seg"><b>entry tf</b><span class="v">' +
      escHtml(g.entry_tf || "—") +
      "</span></span>" +
      (g.run_id
        ? '<span class="seg"><b>run</b><span class="v">' +
          escHtml(String(g.run_id).slice(0, 10)) +
          "</span></span>"
        : "") +
      (g.aborted_at
        ? '<span class="seg"><b>aborted at</b><span class="vbadge warn">' +
          escHtml(String(g.aborted_at).replace(/^step:?/i, "step ")) +
          "</span></span>"
        : "") +
      "</div>" +
      (g.abort_reason
        ? '<div class="risk" style="margin-bottom:10px">Abort reason: ' +
          escHtml(g.abort_reason) +
          "</div>"
        : "");

    // Timeline of nodes
    var nodes = Array.isArray(g.nodes) ? g.nodes : [];
    var traces = Array.isArray(g.step_traces) ? g.step_traces : [];
    var traceByStep = {};
    for (var i = 0; i < traces.length; i++) {
      var tr = traces[i];
      if (tr && tr.step != null) traceByStep[String(tr.step)] = tr;
    }
    var timeline =
      '<section><h3>Pipeline Timeline <span class="acc"></span></h3><div class="dg-timeline">';
    for (var j = 0; j < nodes.length; j++) {
      var n = nodes[j];
      var k = statusKey(n.status);
      var trace = n.step != null ? traceByStep[String(n.step)] || {} : {};
      var phase = n.phase || trace.phase || "";
      var hi = highlightLine(n.highlights || {});
      var tools = Array.isArray(n.toolsUsed)
        ? n.toolsUsed
        : Array.isArray(trace.toolsUsed)
          ? trace.toolsUsed
          : [];
      var ms =
        n.durationMs != null
          ? n.durationMs
          : trace.durationMs != null
            ? trace.durationMs
            : null;
      var num =
        n.id === "start" || n.id === "end"
          ? "•"
          : n.step != null
            ? "#" + n.step
            : "—";
      timeline +=
        '<div class="dg-node s-' +
        k +
        (n.isGate ? " gate" : "") +
        '">' +
        '<div class="num">' +
        num +
        "</div>" +
        '<div class="body">' +
        '<div class="ln1"><span class="nm">' +
        escHtml(n.label || n.id) +
        "</span>" +
        (phase ? '<span class="ph">' + escHtml(phase) + "</span>" : "") +
        (n.isGate ? '<span class="vbadge info">gate</span>' : "") +
        statusBadge(n.status) +
        "</div>" +
        (n.reason
          ? '<div class="reason">' + escHtml(n.reason) + "</div>"
          : "") +
        (hi ? '<div class="hi">' + hi + "</div>" : "") +
        "</div>" +
        '<div class="right">' +
        (ms != null ? "<span>" + fmtMs(ms) + "</span>" : "") +
        (tools.length
          ? "<span>" +
            tools.length +
            " tool" +
            (tools.length === 1 ? "" : "s") +
            "</span>"
          : "") +
        "</div>" +
        "</div>";
    }
    timeline += "</div></section>";

    // Score trail
    var scores = g.scores || null;
    var scoreSection = "";
    if (scores) {
      scoreSection =
        '<section><h3>Scoring Trail <span class="acc"></span></h3><div class="dg-score">' +
        (scores.finalScore != null
          ? '<div class="cell"><div class="lbl">final score</div><div class="val">' +
            escHtml(scores.finalScore) +
            "</div></div>"
          : '<div class="cell"><div class="lbl">final score</div><div class="val">—</div></div>') +
        (scores.confluenceCount != null
          ? '<div class="cell"><div class="lbl">confluence</div><div class="val">' +
            escHtml(scores.confluenceCount) +
            "</div></div>"
          : "") +
        "</div>";
      var contribs = Array.isArray(scores.contributions)
        ? scores.contributions
        : [];
      if (contribs.length) {
        scoreSection += '<div class="dg-gate-log" style="margin-top:8px">';
        for (var c = 0; c < contribs.length; c++) {
          var ct = contribs[c];
          scoreSection +=
            '<div class="ln pass"><span class="badge">' +
            escHtml(ct.factor || "—") +
            "</span>" +
            '<span style="flex:1">' +
            (ct.weight != null ? "weight " + escHtml(ct.weight) : "") +
            "</span>" +
            '<span class="badge">' +
            escHtml(ct.value != null ? ct.value : "—") +
            "</span></div>";
        }
        scoreSection += "</div>";
      }
      scoreSection += "</section>";
    }

    // Gate log
    var gates = Array.isArray(g.gate_log) ? g.gate_log : [];
    var gateSection = "";
    if (gates.length) {
      gateSection =
        '<section><h3>Gate Log <span class="acc"></span></h3><div class="dg-gate-log">';
      for (var gi = 0; gi < gates.length; gi++) {
        var gv = gates[gi];
        var pass = gv.passed === true;
        gateSection +=
          '<div class="ln ' +
          (pass ? "pass" : "fail") +
          '">' +
          '<span class="badge">#' +
          escHtml(gv.step) +
          "</span>" +
          '<span style="flex:1">' +
          escHtml(gv.name || "") +
          "</span>" +
          statusBadge(pass ? "passed" : "gate_blocked") +
          (gv.reason
            ? '<span style="color:var(--muted);font-size:11px">' +
              escHtml(gv.reason) +
              "</span>"
            : "") +
          "</div>";
      }
      gateSection += "</div></section>";
    }

    return strip + timeline + scoreSection + gateSection;
  }

  // ── Actions ────────────────────────────────────────────────────────────
  function doPause() {
    fetch("/api/worker/pause", { method: "POST" })
      .then(function (r) {
        return r.json();
      })
      .then(function () {
        toast("scheduler paused", "ok");
        refreshAll();
      })
      .catch(function (e) {
        toast("pause failed: " + e, "err");
      });
  }
  function doResume() {
    fetch("/api/worker/resume", { method: "POST" })
      .then(function (r) {
        return r.json();
      })
      .then(function () {
        toast("scheduler resumed", "ok");
        refreshAll();
      })
      .catch(function (e) {
        toast("resume failed: " + e, "err");
      });
  }
  function doForceTick(sym) {
    toast("ticking " + sym + "…", "info");
    fetch("/api/worker/tick/" + encodeURIComponent(sym), { method: "POST" })
      .then(function (r) {
        return r.json();
      })
      .then(function (rep) {
        toast("tick done: " + (rep.verdict || "?"), "ok");
        refreshAll();
        if (state.selected === sym) loadDetail(sym);
      })
      .catch(function (e) {
        toast("tick failed: " + e, "err");
      });
  }
  function doBackfill(sym, opts) {
    var force = !!(opts && opts.force);
    var url =
      "/api/worker/backfill/" +
      encodeURIComponent(sym) +
      (force ? "?force=1" : "");
    toast(
      "backfill " + (force ? "(force) " : "") + "started: " + sym + "…",
      "info",
    );
    fetch(url, { method: "POST" })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, body: j };
        });
      })
      .then(function (out) {
        if (!out.ok) {
          toast(
            "backfill failed: " +
              (out.body && out.body.msg ? out.body.msg : "http error"),
            "err",
          );
          return;
        }
        var added =
          typeof out.body.totalAdded === "number"
            ? out.body.totalAdded
            : (out.body.reports || []).reduce(function (a, r) {
                return a + (r.added || 0);
              }, 0);
        toast("backfill done: " + sym + " (+" + added + " bars)", "ok");
        refreshAll();
        if (state.selected === sym) loadDetail(sym);
      })
      .catch(function (e) {
        toast("backfill failed: " + e, "err");
      });
  }

  // ── Selection ──────────────────────────────────────────────────────────
  function selectSymbol(sym) {
    state.selected = sym;
    state.detail = null;
    state.graph = null;
    state.graphLoadedFor = null;
    state.graphLoading = false;
    document.body.classList.add("detail-open");
    renderList();
    renderDetail();
    loadDetail(sym);
  }

  function loadDetail(sym) {
    fetch("/api/symbols/" + encodeURIComponent(sym))
      .then(function (r) {
        return r.json();
      })
      .then(function (d) {
        if (state.selected !== sym) return;
        state.detail = d;
        // Invalidate graph cache when the latest analysis id changes.
        var aid = d && d.latestAnalysis ? d.latestAnalysis.id : null;
        if (aid !== state.graphLoadedFor) {
          state.graph = null;
          state.graphLoadedFor = null;
        }
        renderDetail();
        if (state.tab === "graph") maybeLoadGraph();
      })
      .catch(function () {
        state.detail = null;
        renderDetail();
      });
  }

  // ── Refresh loop ───────────────────────────────────────────────────────
  function refreshAll() {
    fetch("/api/status")
      .then(function (r) {
        return r.json();
      })
      .then(renderStatus)
      .catch(function () {});
    fetch("/api/symbols")
      .then(function (r) {
        return r.json();
      })
      .then(function (rows) {
        state.symbols = rows || [];
        renderList();
      })
      .catch(function () {});
    if (state.selected) loadDetail(state.selected);
  }

  // ── SSE live indicator ─────────────────────────────────────────────────
  function setupSSE() {
    var live = $("#live");
    var lbl = $("#live-label");
    try {
      var es = new EventSource("/api/events");
      es.onopen = function () {
        live.classList.add("on");
        lbl.textContent = "live";
      };
      es.onmessage = function () {
        refreshAll();
      };
      es.onerror = function () {
        live.classList.remove("on");
        lbl.textContent = "reconnecting…";
      };
    } catch (e) {
      lbl.textContent = "no sse";
      setInterval(refreshAll, 3000);
    }
  }

  // ── Filters ────────────────────────────────────────────────────────────
  function bindFilters() {
    var q = $("#f-q");
    if (q)
      q.addEventListener("input", function () {
        state.filters.q = q.value;
        renderList();
      });
    ["verdict", "grade", "htfBias"].forEach(function (k) {
      var el = $("#f-" + k);
      if (el)
        el.addEventListener("change", function () {
          state.filters[k] = el.value;
          renderList();
        });
    });
    var clear = $("#f-clear");
    if (clear)
      clear.addEventListener("click", function () {
        state.filters = { q: "", verdict: "", grade: "", htfBias: "" };
        if (q) q.value = "";
        ["verdict", "grade", "htfBias"].forEach(function (k) {
          var el = $("#f-" + k);
          if (el) el.value = "";
        });
        renderList();
      });
    $$(".density button").forEach(function (b) {
      b.addEventListener("click", function () {
        var d = b.getAttribute("data-d");
        state.density = d;
        localStorage.setItem("op-density", d);
        document.body.classList.toggle("compact", d === "compact");
        $$(".density button").forEach(function (x) {
          x.classList.toggle("on", x === b);
        });
      });
    });
    if (state.density === "compact") {
      document.body.classList.add("compact");
      $$(".density button").forEach(function (x) {
        x.classList.toggle("on", x.getAttribute("data-d") === "compact");
      });
    }
  }

  // ── Keyboard ───────────────────────────────────────────────────────────
  function bindKeys() {
    document.addEventListener("keydown", function (e) {
      if (
        e.target &&
        (e.target.tagName === "INPUT" ||
          e.target.tagName === "SELECT" ||
          e.target.tagName === "TEXTAREA")
      ) {
        if (e.key === "Escape") e.target.blur();
        return;
      }
      if (e.key === "/") {
        e.preventDefault();
        var q = $("#f-q");
        if (q) q.focus();
        return;
      }
      if (e.key === "?") {
        toggleHelp(true);
        return;
      }
      if (e.key === "Escape") {
        toggleHelp(false);
        return;
      }
      if (e.key === "p") {
        doPause();
        return;
      }
      if (e.key === "r") {
        doResume();
        return;
      }
      if (e.key === "t" && state.selected) {
        doForceTick(state.selected);
        return;
      }
      if (e.key === "b" && state.selected) {
        doBackfill(state.selected, { force: !!e.shiftKey });
        return;
      }
      if (e.key === "j" || e.key === "k") {
        var rows = state.symbols.filter(passFilter);
        if (!rows.length) return;
        var idx = -1;
        for (var i = 0; i < rows.length; i++)
          if (rows[i].symbol === state.selected) {
            idx = i;
            break;
          }
        idx =
          e.key === "j"
            ? Math.min(rows.length - 1, idx + 1)
            : Math.max(0, idx - 1);
        if (idx < 0) idx = 0;
        selectSymbol(rows[idx].symbol);
      }
      if (e.key >= "1" && e.key <= "5") {
        var tabs = ["overview", "pipeline", "graph", "setups", "analyses"];
        state.tab = tabs[parseInt(e.key, 10) - 1] || "overview";
        if (state.tab === "graph") maybeLoadGraph();
        renderDetail();
      }
    });
    var hbtn = $("#help-btn");
    if (hbtn)
      hbtn.addEventListener("click", function () {
        toggleHelp(true);
      });
    var mb = $("#help-bg");
    if (mb)
      mb.addEventListener("click", function (e) {
        if (e.target === mb) toggleHelp(false);
      });
  }
  function toggleHelp(on) {
    var b = $("#help-bg");
    if (b) b.classList.toggle("on", !!on);
  }

  // -- Boot ---------------------------------------------------------------
  document.addEventListener("DOMContentLoaded", function () {
    bindFilters();
    bindKeys();
    setupSSE();
    refreshAll();
    setInterval(function () {
      // Keep "ago" labels & next-tick countdown fresh.
      fetch("/api/status")
        .then(function (r) {
          return r.json();
        })
        .then(renderStatus)
        .catch(function () {});
      renderList();
    }, 1000);
  });
})();
