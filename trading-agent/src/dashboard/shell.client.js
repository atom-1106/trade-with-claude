/* eslint-disable */
// Main Dashboard shell — sidebar navigation + iframe panels.
// IMPORTANT: no backtick or dollar-brace template markers (regression
// invariant — see dashboard.shell.test.ts).

(function () {
  "use strict";

  function $(s, r) {
    return (r || document).querySelector(s);
  }
  function $$(s, r) {
    return Array.prototype.slice.call((r || document).querySelectorAll(s));
  }

  // Endpoints injected by the server on the <body data-*> element.
  var CRITIC_URL = document.body.getAttribute("data-critic-url") || "";
  var OPERATOR_URL = document.body.getAttribute("data-operator-url") || "";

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
    return Math.floor(d / 3600000) + "h ago";
  }
  // ── Indian Standard Time helpers (UTC+05:30) ──────────────────────
  // All dashboard timestamps render in IST regardless of the browser TZ
  // so multiple operators see the same wall-clock values.
  var IST_OFFSET_MIN = 330;
  function _padIst(n) {
    return n < 10 ? "0" + n : "" + n;
  }
  function fmtIst(v, opts) {
    if (v == null || v === "") return "—";
    var t = typeof v === "number" ? v : Date.parse(String(v));
    if (!isFinite(t)) return "—";
    var d = new Date(t + IST_OFFSET_MIN * 60000);
    var s =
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
      _padIst(d.getUTCSeconds());
    if (opts && opts.short) s = s.slice(0, 16); // YYYY-MM-DD HH:mm
    return s + " IST";
  }

  // ── Toasts ───────────────────────────────────────────────────────────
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

  // ── Routing ──────────────────────────────────────────────────────────
  function currentView() {
    var h = (location.hash || "#overview").replace(/^#/, "");
    if (
      h !== "overview" &&
      h !== "operator" &&
      h !== "critic" &&
      h !== "config" &&
      h !== "watchlist" &&
      h !== "timeline" &&
      h !== "reviews" &&
      h !== "history" &&
      h !== "backlog"
    )
      return "overview";
    return h;
  }

  function setView(name) {
    if (location.hash !== "#" + name) location.hash = name;
    $$(".navitem").forEach(function (el) {
      el.classList.toggle("on", el.getAttribute("data-view") === name);
    });
    $$(".view").forEach(function (el) {
      el.classList.toggle("on", el.getAttribute("data-view") === name);
    });
    var sub = $("#crumb-sub");
    if (sub) {
      var labels = {
        overview: "Overview",
        operator: "Trading Worker",
        critic: "Critic Triage",
        config: "Configuration",
        watchlist: "Active Watchlist",
        timeline: "Setup Timeline",
        reviews: "Setup Reviews",
        history: "Setup History",
        backlog: "Improvement Backlog",
      };
      sub.textContent = labels[name] || name;
    }
    if (name === "overview") {
      refreshOverview();
      refreshProcesses();
    }
    if (name === "operator") loadIframe("operator", OPERATOR_URL);
    if (name === "critic") loadIframe("critic", CRITIC_URL);
    if (name === "config") loadConfig();
    if (name === "watchlist") loadWatchlist();
    if (name === "timeline") initTimelinePanel();
    if (name === "reviews") loadReviews();
    if (name === "history") loadHistory();
    if (name === "backlog") loadBacklog();
  }

  function loadIframe(view, url) {
    var f = document.querySelector('iframe[data-view="' + view + '"]');
    if (!f || !url) return;
    if (!f.getAttribute("src")) f.setAttribute("src", url);
  }

  // ── Overview aggregation ─────────────────────────────────────────────
  function fetchJson(url) {
    return fetch(url, { mode: "cors" })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .catch(function () {
        return null;
      });
  }

  function renderOpKpis(status, rows, rejections, watchlist) {
    var box = $("#op-kpis");
    if (!box) return;
    if (!status) {
      box.innerHTML =
        '<div class="kpi err"><div class="kt">offline</div><div class="kv">—</div><div class="ks">cannot reach operator</div></div>';
      return;
    }
    var sched = status.paused
      ? "Paused"
      : status.running
        ? "Running"
        : "Stopped";
    var schedKind = status.paused ? "warn" : status.running ? "ok" : "crit";
    var gate = 0,
      err = 0,
      noTrade = 0;
    (rows || []).forEach(function (r) {
      if (r.verdict === "error") err++;
      else if (String(r.verdict || "").indexOf("gate") === 0) gate++;
      else if (r.verdict === "NO_TRADE") noTrade++;
    });
    // Active = currently armed/triggered_open in DB (same source as the
    // Active Watchlist tab). The previous KPI counted symbols whose
    // *latest tick* verdict was TRADE, which diverged from the watchlist
    // whenever a setup was insta-cancelled or aged-out by the next tick.
    var watchSetups =
      (watchlist && watchlist.setups) ||
      (Array.isArray(watchlist) ? watchlist : []);
    var activeCount = watchSetups.length;
    var armedCount = 0,
      openCount = 0;
    watchSetups.forEach(function (s) {
      if (s && s.status === "triggered_open") openCount++;
      else if (s && s.status === "armed") armedCount++;
    });
    var activeSub =
      activeCount === 0
        ? "none in watchlist"
        : armedCount + " armed · " + openCount + " open";
    var activeKind = activeCount > 0 ? "ok" : "muted";
    var rjCounts = (rejections && rejections.counts) || {};
    var rjTotal = 0;
    var rjBits = [];
    Object.keys(rjCounts).forEach(function (kk) {
      rjTotal += rjCounts[kk] || 0;
    });
    var rjOrder = [
      "rr_below_threshold",
      "stop_too_tight",
      "duplicate_same_direction",
      "insert_failed",
    ];
    rjOrder.forEach(function (kk) {
      if (rjCounts[kk]) {
        var lbl =
          kk === "rr_below_threshold"
            ? "low RR"
            : kk === "stop_too_tight"
              ? "tight stop"
              : kk === "duplicate_same_direction"
                ? "dup dir"
                : "insert err";
        rjBits.push(rjCounts[kk] + " " + lbl);
      }
    });
    var rjSub = rjBits.length ? rjBits.join(" · ") : "no rejections (1h)";
    var rjKind = rjTotal > 0 ? "warn" : "muted";
    box.innerHTML =
      "" +
      '<div class="kpi ' +
      schedKind +
      '"><div class="kt">scheduler</div><div class="kv">' +
      sched +
      '</div><div class="ks">profile ' +
      status.profile +
      "</div></div>" +
      '<div class="kpi"><div class="kt">symbols</div><div class="kv">' +
      status.symbols.length +
      '</div><div class="ks">' +
      status.maxConcurrency +
      " concurrent</div></div>" +
      '<div class="kpi ' +
      activeKind +
      '"><div class="kt">active setups</div><div class="kv">' +
      activeCount +
      '</div><div class="ks">' +
      activeSub +
      "</div></div>" +
      '<div class="kpi ' +
      rjKind +
      '"><div class="kt">rejected</div><div class="kv">' +
      rjTotal +
      '</div><div class="ks">' +
      rjSub +
      "</div></div>" +
      '<div class="kpi warn"><div class="kt">blocked</div><div class="kv">' +
      gate +
      '</div><div class="ks">gate stops</div></div>' +
      '<div class="kpi muted"><div class="kt">no trade</div><div class="kv">' +
      noTrade +
      '</div><div class="ks">below threshold</div></div>' +
      '<div class="kpi crit"><div class="kt">errors</div><div class="kv">' +
      err +
      " / " +
      status.errorCount +
      '</div><div class="ks">live / total</div></div>' +
      '<div class="kpi"><div class="kt">uptime</div><div class="kv">' +
      fmtMs(status.uptimeMs) +
      '</div><div class="ks">' +
      status.tickCount +
      " ticks</div></div>" +
      '<div class="kpi"><div class="kt">interval</div><div class="kv">' +
      fmtMs(status.intervalMs) +
      '</div><div class="ks">last batch ' +
      fmtMs(status.lastBatchMs) +
      "</div></div>";

    var sym = $("#op-symbols");
    if (sym) {
      if (!rows || !rows.length) {
        sym.innerHTML =
          '<div class="empty"><div class="ti">No symbol activity</div></div>';
      } else {
        var html = "";
        rows.slice(0, 10).forEach(function (r) {
          var k =
            r.verdict === "TRADE"
              ? "ok"
              : r.verdict === "error"
                ? "crit"
                : String(r.verdict || "").indexOf("gate") === 0
                  ? "warn"
                  : "muted";
          html +=
            '<div class="srow"><div class="sleft">' +
            '<span class="dot-' +
            k +
            '"></span>' +
            "<b>" +
            r.symbol +
            "</b>" +
            '<span class="vbadge ' +
            k +
            '">' +
            r.verdict +
            "</span>" +
            (r.grade
              ? '<span class="grade ' +
                (r.grade === "A+" || r.grade === "A" ? "ok" : "med") +
                '">' +
                r.grade +
                "</span>"
              : "") +
            (r.htfBias
              ? '<span class="badge layer">' + r.htfBias + "</span>"
              : "") +
            "</div>" +
            '<div class="sright">' +
            (r.score != null ? "score " + r.score + " · " : "") +
            fmtAgo(r.at) +
            "</div></div>";
        });
        sym.innerHTML = html;
      }
    }
  }

  function renderOpRejections(rj) {
    var box = $("#op-rejections");
    if (!box) return;
    var items = (rj && rj.items) || [];
    if (!items.length) {
      box.innerHTML =
        '<div class="empty"><div class="ti">No rejections in the last hour</div></div>';
      return;
    }
    var html = "";
    items.slice(0, 8).forEach(function (it) {
      var reason = String(it.reason || "unknown");
      var kind =
        reason === "rr_below_threshold"
          ? "warn"
          : reason === "stop_too_tight"
            ? "warn"
            : reason === "duplicate_same_direction"
              ? "muted"
              : "crit";
      var lbl =
        reason === "rr_below_threshold"
          ? "low RR"
          : reason === "stop_too_tight"
            ? "tight stop"
            : reason === "duplicate_same_direction"
              ? "dup direction"
              : reason === "insert_failed"
                ? "insert err"
                : reason;
      var detail = "";
      if (
        reason === "rr_below_threshold" &&
        it.rr != null &&
        it.minRr != null
      ) {
        detail =
          "R=" +
          Number(it.rr).toFixed(2) +
          " < min " +
          Number(it.minRr).toFixed(2);
      } else if (it.message) {
        detail = String(it.message).slice(0, 80);
      }
      var tsMs = it.ts ? Date.parse(it.ts) : 0;
      html +=
        '<div class="srow" title="' +
        (it.message ? String(it.message).replace(/"/g, "&quot;") : "") +
        '">' +
        '<div class="sleft">' +
        '<span class="dot-' +
        kind +
        '"></span>' +
        "<b>" +
        (it.symbol || "?") +
        "</b>" +
        '<span class="vbadge ' +
        kind +
        '">' +
        lbl +
        "</span>" +
        (it.direction
          ? '<span class="badge layer">' + it.direction + "</span>"
          : "") +
        '<span style="margin-left:6px;color:var(--muted);font-size:11px">' +
        detail +
        "</span>" +
        "</div>" +
        '<div class="sright">' +
        (tsMs ? fmtAgo(new Date(tsMs).toISOString()) : "") +
        "</div></div>";
    });
    box.innerHTML = html;
  }

  function renderCriticKpis(stats, findings) {
    var box = $("#cr-kpis");
    if (!box) return;
    if (!stats && !findings) {
      box.innerHTML =
        '<div class="kpi err"><div class="kt">offline</div><div class="kv">—</div><div class="ks">cannot reach critic</div></div>';
      return;
    }
    var sev = (stats && stats.bySeverity) || {};
    var st = (stats && stats.byStatus) || {};
    var critical = sev.critical || 0;
    var high = sev.high || 0;
    var medium = sev.medium || 0;
    var low = sev.low || 0;
    var info = sev.info || 0;
    var total =
      (stats &&
        (stats.totalParents != null ? stats.totalParents : stats.totalAll)) ||
      (findings ? findings.length : 0);
    var open =
      st.open != null
        ? st.open
        : (findings || []).filter(function (f) {
            return f.status === "open" || !f.status;
          }).length;
    box.innerHTML =
      "" +
      '<div class="kpi ' +
      (critical > 0 ? "crit" : "ok") +
      '"><div class="kt">critical</div><div class="kv">' +
      critical +
      '</div><div class="ks">must-fix\u00a0now</div></div>' +
      '<div class="kpi ' +
      (high > 0 ? "warn" : "") +
      '"><div class="kt">high</div><div class="kv">' +
      high +
      '</div><div class="ks">prioritize</div></div>' +
      '<div class="kpi"><div class="kt">medium</div><div class="kv">' +
      medium +
      '</div><div class="ks">queue</div></div>' +
      '<div class="kpi muted"><div class="kt">low / info</div><div class="kv">' +
      (low + info) +
      '</div><div class="ks">backlog</div></div>' +
      '<div class="kpi"><div class="kt">open</div><div class="kv">' +
      open +
      '</div><div class="ks">all severities</div></div>' +
      '<div class="kpi"><div class="kt">findings</div><div class="kv">' +
      total +
      '</div><div class="ks">all time</div></div>';

    var list = $("#cr-recent");
    if (list) {
      var top = (findings || [])
        .filter(function (f) {
          return f.status === "open" || !f.status;
        })
        .slice(0, 8);
      if (!top.length) {
        list.innerHTML =
          '<div class="empty"><div class="ti">No open findings</div></div>';
      } else {
        var html = "";
        top.forEach(function (f) {
          var sevK = String(f.severity || "info").toLowerCase();
          var rule = f.ruleId || f.rule_id;
          var occ = f.occurrences != null ? f.occurrences : f.occurrence_count;
          var seenIso = f.lastSeenAt || f.last_seen_at;
          var seenMs = f.lastSeenMs || (seenIso ? Date.parse(seenIso) : null);
          html +=
            '<div class="srow ' +
            sevK +
            '"><div class="sleft">' +
            '<span class="sev ' +
            sevK +
            '">' +
            sevK +
            "</span>" +
            "<b>" +
            (f.title || "(untitled)") +
            "</b>" +
            (f.layer
              ? '<span class="badge layer">' + f.layer + "</span>"
              : "") +
            (rule ? '<span class="badge">' + rule + "</span>" : "") +
            "</div>" +
            '<div class="sright">' +
            (occ ? occ + "× · " : "") +
            fmtAgo(seenMs) +
            "</div></div>";
        });
        list.innerHTML = html;
      }
    }
  }

  function refreshOverview() {
    if (!OPERATOR_URL) return;
    Promise.all([
      fetchJson(OPERATOR_URL + "api/status"),
      fetchJson(OPERATOR_URL + "api/symbols"),
      fetchJson("/api/setups/rejections?limit=20&sinceMs=3600000"),
      fetchJson("/api/setups/watchlist"),
    ]).then(function (rs) {
      renderOpKpis(rs[0], rs[1], rs[2], rs[3]);
      renderOpRejections(rs[2]);
    });
    if (CRITIC_URL) {
      Promise.all([
        fetchJson(CRITIC_URL + "api/stats"),
        fetchJson(CRITIC_URL + "api/findings?status=open&limit=20"),
      ]).then(function (rs) {
        renderCriticKpis(rs[0], rs[1]);
      });
    }
    // Live pill is driven by refreshProcesses heartbeat (every 2s) since the
    // /api/processes endpoint is always wired and reflects dashboard
    // reachability rather than KPI fetch success.
  }

  // ── Process supervisor ───────────────────────────────────────────────
  var PROC_LOG_OPEN = {}; // name -> bool
  var PROC_LOG_EXPANDED = {}; // name -> bool

  function fmtProcMeta(p) {
    var bits = [];
    if (p.pid != null) bits.push("pid <b>" + p.pid + "</b>");
    if (p.servesPort != null) bits.push("port <b>" + p.servesPort + "</b>");
    if (p.uptimeMs != null) bits.push("up <b>" + fmtMs(p.uptimeMs) + "</b>");
    if (
      p.lastExitCode != null &&
      (p.status === "stopped" || p.status === "crashed")
    ) {
      bits.push("exit <b>" + p.lastExitCode + "</b>");
    }
    if (p.lastSignal) bits.push("sig <b>" + p.lastSignal + "</b>");
    if (p.restartCount > 0) bits.push("restarts <b>" + p.restartCount + "</b>");
    return bits.join(" \u00b7 ");
  }

  function classifyLog(line) {
    if (line.indexOf("[supervisor]") === 0) return "lo-sup";
    if (line.indexOf("[err]") === 0) return "lo-err";
    return "lo-out";
  }

  var PROC_STATUS_LABEL = {
    running: "Running",
    stopped: "Stopped",
    starting: "Starting",
    stopping: "Stopping",
    crashed: "Crashed",
    idle: "Idle",
  };
  function procStatusLabel(s) {
    return (
      PROC_STATUS_LABEL[s] || (s ? s.charAt(0).toUpperCase() + s.slice(1) : "—")
    );
  }

  function renderProcCard(snap) {
    var grid = $("#proc-grid");
    var meta = $("#proc-meta");
    if (!grid) return;
    if (!snap) {
      grid.innerHTML =
        '<div class="empty"><div class="ti">Supervisor offline (use scripts/run-live-dashboard.ts)</div></div>';
      if (meta) meta.textContent = "Supervisor offline";
      return;
    }
    if (meta) {
      var running = snap.processes.filter(function (p) {
        return p.status === "running";
      }).length;
      meta.innerHTML =
        "<b>" + running + "</b> / " + snap.processes.length + " running";
    }
    var html = "";
    snap.processes.forEach(function (p) {
      var st = p.status;
      var external = !!p.external;
      // External processes were started outside the supervisor (e.g. via
      // 'npm run worker:dev' in another terminal). We can detect them via
      // port probe but we don't own them — lifecycle buttons are disabled.
      var canStart = !external && (st === "stopped" || st === "crashed");
      var canStop = !external && (st === "running" || st === "starting");
      var canRestart =
        !external && (st === "running" || st === "stopped" || st === "crashed");
      var logsOpen = !!PROC_LOG_OPEN[p.name];
      var logsExpanded = !!PROC_LOG_EXPANDED[p.name];
      var tailN = logsExpanded ? 200 : 50;
      var logHtml = "";
      (p.logTail || []).slice(-tailN).forEach(function (l) {
        logHtml +=
          '<div class="' + classifyLog(l) + '">' + escHtml(l) + "</div>";
      });
      html +=
        '<div class="proc ' +
        st +
        '" data-proc="' +
        attr(p.name) +
        '">' +
        '<div class="pr-h">' +
        '<span class="pn">' +
        escHtml(p.label) +
        "</span>" +
        '<span class="pst ' +
        st +
        '"><i></i><span>' +
        procStatusLabel(st) +
        (external ? " \u00b7 external" : "") +
        "</span></span>" +
        "</div>" +
        '<div class="pr-meta">' +
        fmtProcMeta(p) +
        "</div>" +
        '<div class="pr-actions">' +
        '<button data-proc-act="start" data-proc-name="' +
        attr(p.name) +
        '"' +
        (canStart ? "" : " disabled") +
        ">Start</button>" +
        '<button class="danger" data-proc-act="stop" data-proc-name="' +
        attr(p.name) +
        '"' +
        (canStop ? "" : " disabled") +
        ">Stop</button>" +
        '<button data-proc-act="restart" data-proc-name="' +
        attr(p.name) +
        '"' +
        (canRestart ? "" : " disabled") +
        ">Restart</button>" +
        '<button data-proc-act="logs" data-proc-name="' +
        attr(p.name) +
        '">' +
        (logsOpen ? "Hide logs" : "Logs") +
        "</button>" +
        '<button data-proc-act="expand" data-proc-name="' +
        attr(p.name) +
        '"' +
        (logsOpen ? "" : " disabled") +
        ">" +
        (logsExpanded ? "Collapse" : "Expand") +
        "</button>" +
        '<button data-proc-act="popout" data-proc-name="' +
        attr(p.name) +
        '">Pop out</button>' +
        "</div>" +
        '<div class="pr-logs ' +
        (logsOpen ? "on " : "") +
        (logsExpanded ? "expanded" : "") +
        '" data-proc-logs="' +
        attr(p.name) +
        '">' +
        (logHtml || "(no output yet)") +
        "</div>" +
        "</div>";
    });
    grid.innerHTML = html;
    bindProcActions();

    // Mirror the per-process status into the rail nav badges.
    snap.processes.forEach(function (p) {
      var pst = document.querySelector('[data-proc-pst="' + p.name + '"]');
      if (pst) {
        pst.className = "pst " + p.status;
        pst.innerHTML =
          "<i></i><span>" +
          p.status +
          (p.external ? " \u00b7 ext" : "") +
          "</span>";
      }
    });
  }

  function bindProcActions() {
    $$("[data-proc-act]").forEach(function (b) {
      b.addEventListener("click", function () {
        var name = b.getAttribute("data-proc-name");
        var act = b.getAttribute("data-proc-act");
        if (act === "logs") {
          PROC_LOG_OPEN[name] = !PROC_LOG_OPEN[name];
          var box = document.querySelector('[data-proc-logs="' + name + '"]');
          if (box) box.classList.toggle("on", !!PROC_LOG_OPEN[name]);
          b.textContent = PROC_LOG_OPEN[name] ? "Hide logs" : "Logs";
          // Toggle the sibling Expand button's enabled state.
          var expBtn = document.querySelector(
            '[data-proc-act="expand"][data-proc-name="' + name + '"]',
          );
          if (expBtn) {
            if (PROC_LOG_OPEN[name]) expBtn.removeAttribute("disabled");
            else expBtn.setAttribute("disabled", "disabled");
          }
          return;
        }
        if (act === "expand") {
          PROC_LOG_EXPANDED[name] = !PROC_LOG_EXPANDED[name];
          var box2 = document.querySelector('[data-proc-logs="' + name + '"]');
          if (box2)
            box2.classList.toggle("expanded", !!PROC_LOG_EXPANDED[name]);
          b.textContent = PROC_LOG_EXPANDED[name] ? "Collapse" : "Expand";
          // Trigger a refresh so the larger tail (200 lines) is fetched.
          if (typeof refreshProcesses === "function") refreshProcesses();
          return;
        }
        if (act === "popout") {
          var w = window.open(
            "",
            "logs_" + name,
            "width=1100,height=700,resizable=yes,scrollbars=yes",
          );
          if (!w) {
            toast("Popup blocked", "err");
            return;
          }
          w.document.write(
            "<!doctype html><html><head><title>Logs \u2014 " +
              name +
              "</title><style>body{margin:0;background:#0b0d10;color:#cdd1d6;" +
              "font:12px ui-monospace,Consolas,monospace;padding:10px;white-space:pre;}" +
              ".lo-err{color:#ff6b6b}.lo-sup{color:#5fb7ff}</style></head>" +
              '<body><div id="out">loading\u2026</div>' +
              '<script>setInterval(function(){fetch("/api/processes/' +
              name +
              '/logs?tail=400").then(function(r){return r.json();}).then(function(j){' +
              'var d=document.getElementById("out");if(!d)return;' +
              'd.textContent=(j.logs||[]).join("\\n");' +
              "window.scrollTo(0,document.body.scrollHeight);});},1500);<\/script>" +
              "</body></html>",
          );
          w.document.close();
          return;
        }
        if (act === "start" || act === "stop" || act === "restart") {
          b.setAttribute("disabled", "disabled");
          fetch("/api/processes/" + name + "/" + act, { method: "POST" })
            .then(function (r) {
              return r.json().then(function (j) {
                return { ok: r.ok, j: j };
              });
            })
            .then(function (res) {
              if (!res.ok || res.j.error) {
                toast(
                  act + " " + name + " failed: " + (res.j.error || "?"),
                  "err",
                );
              } else {
                toast(
                  act + " " + name + " \u00b7 " + (res.j.status || "done"),
                  "ok",
                );
              }
              return refreshProcesses();
            })
            .catch(function () {
              toast("network error", "err");
              return refreshProcesses();
            });
        }
      });
    });
  }

  function setLivePill(on, label) {
    var live = $("#live");
    var lbl = $("#live-label");
    if (live) {
      if (on) live.classList.add("on");
      else live.classList.remove("on");
    }
    if (lbl) lbl.textContent = label;
  }

  function refreshProcesses() {
    return fetch("/api/processes")
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (snap) {
        renderProcCard(snap);
        setLivePill(true, "Live");
      })
      .catch(function () {
        renderProcCard(null);
        setLivePill(false, "reconnecting…");
      });
  }

  // ── Config tab ───────────────────────────────────────────────────────
  var CFG_LOADED = false;
  var CFG_PENDING = {}; // key -> dirty value (string)
  var CFG_COLLAPSED = {}; // group -> bool
  var CFG_SUBGROUPS = []; // SubgroupSpec[] from snapshot
  var CFG_FIELDS_BY_KEY = {}; // key -> field (for dependsOn/test handlers)

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }
  function attr(s) {
    return escHtml(s);
  }

  function originBadge(origin) {
    if (origin === "env") return '<span class="ofbadge env">env</span>';
    if (origin === "overlay")
      return '<span class="ofbadge overlay">overlay</span>';
    if (origin === "default")
      return '<span class="ofbadge default">default</span>';
    return '<span class="ofbadge unset">unset</span>';
  }

  function inputFor(field) {
    var k = field.key;
    var t = field.type;
    var sens = field.sensitivity;
    var disabled = sens === "readonly" ? " disabled" : "";
    var inputId = "cf-in-" + k;
    if (t === "select") {
      var opts = (field.options || [])
        .map(function (o) {
          return '<option value="' + attr(o) + '">' + escHtml(o) + "</option>";
        })
        .join("");
      var cur = field.origin === "unset" ? "" : field.value;
      var html =
        '<select id="' +
        inputId +
        '" data-cf="' +
        attr(k) +
        '"' +
        disabled +
        ">" +
        opts +
        "</select>";
      // Wrap to allow setting selected via post-render JS in renderConfigGroups
      return { html: html, current: cur };
    }
    if (t === "boolean") {
      var cur2 = field.origin === "unset" ? "false" : field.value;
      var html2 =
        '<select id="' +
        inputId +
        '" data-cf="' +
        attr(k) +
        '"' +
        disabled +
        ">" +
        '<option value="false">false</option><option value="true">true</option>' +
        "</select>";
      return { html: html2, current: cur2 };
    }
    if (t === "secret") {
      var ph = field.hasValue ? "set: " + escHtml(field.value) : "(not set)";
      var html3 =
        '<div class="row2">' +
        '<input id="' +
        inputId +
        '" data-cf="' +
        attr(k) +
        '" type="password" autocomplete="new-password" placeholder="' +
        ph +
        '"' +
        disabled +
        " />" +
        '<button class="reveal" data-cf-reveal="' +
        attr(k) +
        '" type="button">show</button>' +
        "</div>";
      return { html: html3, current: "" };
    }
    var cur3 = field.origin === "unset" ? "" : field.value;
    var typeAttr = t === "number" ? "number" : "text";
    var valAttr =
      cur3 !== "" && cur3 != null ? ' value="' + attr(cur3) + '"' : "";
    var html4 =
      '<input id="' +
      inputId +
      '" data-cf="' +
      attr(k) +
      '"' +
      valAttr +
      ' type="' +
      typeAttr +
      '" placeholder="' +
      attr(field.default || "") +
      '"' +
      disabled +
      " />";
    return { html: html4, current: cur3 };
  }

  function rowHtml(field) {
    var inp = inputFor(field);
    var flags = "";
    if (field.required)
      flags += '<span class="ofbadge required">required</span>';
    if (field.sensitivity === "secret")
      flags += '<span class="ofbadge secret">secret</span>';
    if (field.sensitivity === "readonly")
      flags += '<span class="ofbadge readonly">readonly</span>';
    var dep = "";
    if (field.dependsOn && field.dependsOn.key) {
      dep =
        ' data-cf-depends-key="' +
        attr(field.dependsOn.key) +
        '" data-cf-depends-equals="' +
        attr((field.dependsOn.equals || []).join("|")) +
        '"';
    }
    if (field.dependsOnAny && field.dependsOnAny.length) {
      // Encode as "key1=v1,v2;key2=v3" — row visible if ANY clause matches.
      var anyEnc = field.dependsOnAny
        .map(function (c) {
          return c.key + "=" + (c.equals || []).join(",");
        })
        .join(";");
      dep += ' data-cf-depends-any="' + attr(anyEnc) + '"';
    }
    var hint =
      field.sensitivity === "secret"
        ? field.hasValue
          ? '<span class="hint">stored: ' +
            escHtml(field.value) +
            " \u00b7 " +
            originBadge(field.origin) +
            "</span>"
          : '<span class="hint">' + originBadge(field.origin) + "</span>"
        : '<span class="hint">' +
          originBadge(field.origin) +
          (field.default != null
            ? " \u00b7 default <code>" + escHtml(field.default) + "</code>"
            : "") +
          "</span>";
    var saveBtn =
      field.sensitivity === "readonly"
        ? "<button disabled>locked</button>"
        : '<button class="save" data-cf-save="' +
          attr(field.key) +
          '" disabled>save</button>';
    var clearBtn =
      field.sensitivity === "readonly"
        ? ""
        : '<button data-cf-clear="' + attr(field.key) + '">clear</button>';
    var histBtn =
      '<button class="histbtn" data-cf-hist="' +
      attr(field.key) +
      '" title="Show change history">history</button>';
    return (
      '<div class="cfgrow" data-cf-row="' +
      attr(field.key) +
      '"' +
      dep +
      ">" +
      '<div class="cflbl">' +
      '<span class="ll">' +
      escHtml(field.label) +
      " " +
      flags +
      "</span>" +
      '<span class="lk">' +
      escHtml(field.key) +
      "</span>" +
      '<span class="ld">' +
      escHtml(field.description) +
      "</span>" +
      '<span class="lf">' +
      escHtml(field.source) +
      "</span>" +
      "</div>" +
      '<div class="cfval" data-cf-val="' +
      attr(field.key) +
      '">' +
      inp.html +
      hint +
      "</div>" +
      '<div class="cfact">' +
      saveBtn +
      clearBtn +
      histBtn +
      "</div>" +
      "</div>"
    );
  }

  // Fields rendered by the dedicated keys table inside Data Providers; skip
  // their default single-value rows to avoid duplicate UI.
  var CFG_HIDDEN_FIELDS = { TWELVEDATA_API_KEY: 1 };

  function visibleFields(g) {
    return g.fields.filter(function (f) {
      return !CFG_HIDDEN_FIELDS[f.key];
    });
  }

  function getSubgroupSpec(id) {
    for (var i = 0; i < CFG_SUBGROUPS.length; i++) {
      if (CFG_SUBGROUPS[i].subgroup === id) return CFG_SUBGROUPS[i];
    }
    return null;
  }

  function subgroupCardHtml(spec, fields) {
    var rows = fields.map(rowHtml).join("");
    var test = "";
    var sid = spec ? spec.subgroup : "";
    if (spec && spec.testAction) {
      test =
        '<button class="cfg-test-btn" data-cf-test="' +
        attr(sid) +
        '" type="button">Test Connection</button>' +
        '<span class="cfg-test-result" data-cf-test-result="' +
        attr(sid) +
        '"></span>';
    }
    var title = spec ? spec.label : "";
    var desc = spec && spec.description ? spec.description : "";
    return (
      '<div class="cfg-subcard" data-cf-subcard="' +
      attr(sid) +
      '">' +
      '<div class="cfg-subhd">' +
      '<span class="cfg-subtitle">' +
      escHtml(title) +
      "</span>" +
      (desc ? '<span class="cfg-subdesc">' + escHtml(desc) + "</span>" : "") +
      '<span class="cfg-subactions">' +
      test +
      "</span>" +
      "</div>" +
      '<div class="cfg-subbody">' +
      rows +
      "</div>" +
      "</div>"
    );
  }

  function groupHtml(g) {
    var collapsed = CFG_COLLAPSED[g.group] ? " collapsed" : "";
    var fields = visibleFields(g);
    // Partition into ungrouped + by subgroup, preserving original order.
    var ungrouped = [];
    var subgroupOrder = [];
    var bySubgroup = {};
    fields.forEach(function (f) {
      if (f.subgroup) {
        if (!bySubgroup[f.subgroup]) {
          bySubgroup[f.subgroup] = [];
          subgroupOrder.push(f.subgroup);
        }
        bySubgroup[f.subgroup].push(f);
      } else {
        ungrouped.push(f);
      }
    });
    var body = ungrouped.map(rowHtml).join("");
    subgroupOrder.forEach(function (id) {
      body += subgroupCardHtml(getSubgroupSpec(id), bySubgroup[id]);
    });
    return (
      '<div class="cfggroup' +
      collapsed +
      '" data-cf-grp="' +
      attr(g.group) +
      '">' +
      '<div class="ghd" data-cf-toggle="' +
      attr(g.group) +
      '">' +
      '<span class="gchev">\u25be</span>' +
      '<span class="gtitle">' +
      escHtml(g.group) +
      "</span>" +
      '<span class="gcount">' +
      fields.length +
      " fields</span>" +
      "</div>" +
      '<div class="gbody">' +
      body +
      "</div>" +
      "</div>"
    );
  }

  function setHint(key, kind, msg) {
    var box = document.querySelector('[data-cf-val="' + key + '"]');
    if (!box) return;
    var h = box.querySelector(".hint");
    if (!h) return;
    h.className = "hint " + (kind || "");
    h.textContent = msg;
  }

  function applySnapshot(snap) {
    var groupsBox = $("#cfg-groups");
    if (!groupsBox) return;
    // Cache subgroup specs + per-key field metadata for handlers.
    CFG_SUBGROUPS = Array.isArray(snap.subgroups) ? snap.subgroups : [];
    CFG_FIELDS_BY_KEY = {};
    snap.groups.forEach(function (g) {
      g.fields.forEach(function (f) {
        CFG_FIELDS_BY_KEY[f.key] = f;
      });
    });
    // Detach the TwelveData keys + Symbol Profiles cards before nuking
    // innerHTML so we don't destroy them (we relocated them into their
    // host groups on a prior render).
    var tdkGroup = document.getElementById("tdk-group");
    var spcGroup = document.getElementById("spc-group");
    var execPanel = document.getElementById("exec-panel-card");
    var cfgWrap = document.getElementById("cfg-wrap");
    if (tdkGroup && tdkGroup.parentNode) {
      tdkGroup.parentNode.removeChild(tdkGroup);
    }
    if (spcGroup && spcGroup.parentNode) {
      spcGroup.parentNode.removeChild(spcGroup);
    }
    if (execPanel && execPanel.parentNode) {
      execPanel.parentNode.removeChild(execPanel);
    }
    var html = "";
    snap.groups.forEach(function (g) {
      html += groupHtml(g);
    });
    groupsBox.innerHTML = html;

    // Relocate the TwelveData keys manager inside the Data Providers group so
    // it visually replaces the legacy single TWELVEDATA_API_KEY row. Fall
    // back to the original Config wrap location if Data Providers is missing.
    var dpBody = document.querySelector(
      '[data-cf-grp="Data Providers"] > .gbody',
    );
    if (tdkGroup) {
      if (dpBody) {
        tdkGroup.classList.add("nested");
        dpBody.insertBefore(tdkGroup, dpBody.firstChild);
      } else if (cfgWrap) {
        tdkGroup.classList.remove("nested");
        cfgWrap.insertBefore(tdkGroup, groupsBox);
      }
    }

    // Relocate the Symbol Profiles manager inside the Trading Profile &
    // Symbols group so it sits next to the SYMBOLS field it controls. Fall
    // back to the cfg wrap if the host group is missing.
    var tpsBody = document.querySelector(
      '[data-cf-grp="Trading Profile & Symbols"] > .gbody',
    );
    if (spcGroup) {
      if (tpsBody) {
        spcGroup.classList.add("nested");
        tpsBody.insertBefore(spcGroup, tpsBody.firstChild);
      } else if (cfgWrap) {
        spcGroup.classList.remove("nested");
        cfgWrap.insertBefore(spcGroup, groupsBox);
      }
    }

    var mt5Body = document.querySelector(
      '[data-cf-grp="MT5 Live Execution"] > .gbody',
    );
    if (execPanel) {
      var liveOn =
        CFG_FIELDS_BY_KEY.MT5_LIVE_EXECUTION_ENABLED &&
        CFG_FIELDS_BY_KEY.MT5_LIVE_EXECUTION_ENABLED.value === "true";
      execPanel.style.display = liveOn ? "" : "none";
      if (mt5Body && liveOn) {
        execPanel.classList.add("nested");
        mt5Body.insertBefore(execPanel, mt5Body.firstChild);
        loadExecPanel();
      } else if (cfgWrap) {
        execPanel.classList.remove("nested");
      }
    }

    // Set initial values for inputs and bind handlers.
    // need value set programmatically because options are emitted without a
    // selected attribute. Text/number inputs are also re-set here as a
    // safety net (the value attribute in HTML covers fresh renders, but if
    // the user had a pending edit on another field while saving this one,
    // CFG_PENDING wins so their unsaved edit isn't visually clobbered).
    snap.groups.forEach(function (g) {
      g.fields.forEach(function (f) {
        var inp = document.querySelector('[data-cf="' + f.key + '"]');
        if (!inp) return;
        var pending = CFG_PENDING[f.key];
        if (f.type === "select" || f.type === "boolean") {
          var cur =
            pending !== undefined
              ? pending
              : f.origin === "unset"
                ? f.type === "boolean"
                  ? "false"
                  : ""
                : f.value;
          if (cur != null) inp.value = cur;
        } else if (f.type === "text" || f.type === "number") {
          var curT =
            pending !== undefined
              ? pending
              : f.origin === "unset"
                ? ""
                : f.value;
          if (curT != null) inp.value = curT;
        } else if (f.type === "secret" && pending !== undefined) {
          inp.value = pending;
        }
        inp.addEventListener("input", onCfInput);
        inp.addEventListener("change", onCfInput);
      });
    });

    $$("[data-cf-save]").forEach(function (b) {
      b.addEventListener("click", function () {
        saveField(b.getAttribute("data-cf-save"));
      });
    });
    $$("[data-cf-clear]").forEach(function (b) {
      b.addEventListener("click", function () {
        clearField(b.getAttribute("data-cf-clear"));
      });
    });
    $$("[data-cf-reveal]").forEach(function (b) {
      b.addEventListener("click", function () {
        var k = b.getAttribute("data-cf-reveal");
        var inp = document.querySelector('[data-cf="' + k + '"]');
        if (!inp) return;
        if (inp.type === "password") {
          inp.type = "text";
          b.textContent = "hide";
        } else {
          inp.type = "password";
          b.textContent = "show";
        }
      });
    });
    $$("[data-cf-toggle]").forEach(function (h) {
      h.addEventListener("click", function () {
        var g = h.getAttribute("data-cf-toggle");
        CFG_COLLAPSED[g] = !CFG_COLLAPSED[g];
        var box = document.querySelector('[data-cf-grp="' + g + '"]');
        if (box) box.classList.toggle("collapsed", !!CFG_COLLAPSED[g]);
      });
    });
    $$("[data-cf-test]").forEach(function (b) {
      b.addEventListener("click", function () {
        runLlmTest(b.getAttribute("data-cf-test"));
      });
    });
    applyDependsVisibility();

    var meta = $("#cfg-meta");
    if (meta) {
      var total = 0;
      snap.groups.forEach(function (g) {
        total += visibleFields(g).length;
      });
      meta.innerHTML =
        "<b>" +
        total +
        "</b> fields \u00b7 <b>" +
        snap.groups.length +
        "</b> groups \u00b7 overlay <b>" +
        snap.overlayKeys.length +
        "</b> keys";
    }
    var op = $("#cfg-overlay-path");
    if (op) op.textContent = snap.overlayPath;
    var badge = $("#cf-badge");
    if (badge) badge.textContent = String(snap.overlayKeys.length);
  }

  function onCfInput(e) {
    var inp = e.target;
    var k = inp.getAttribute("data-cf");
    if (!k) return;
    CFG_PENDING[k] = inp.value;
    var btn = document.querySelector('[data-cf-save="' + k + '"]');
    if (btn) btn.removeAttribute("disabled");
    setHint(k, "dirty", "unsaved \u00b7 click save");
    // Re-run dependsOn visibility in case this key gates other rows.
    applyDependsVisibility();
  }

  function currentInputValue(key) {
    if (CFG_PENDING[key] !== undefined) return CFG_PENDING[key];
    var inp = document.querySelector('[data-cf="' + key + '"]');
    if (inp) return inp.value || "";
    var f = CFG_FIELDS_BY_KEY[key];
    if (!f) return "";
    return f.origin === "unset" ? "" : f.value || "";
  }

  function applyDependsVisibility() {
    // Union of rows that have either dependsOn or dependsOnAny.
    var seen = {};
    var rows = [];
    function add(list) {
      for (var i = 0; i < list.length; i++) {
        var id = list[i].getAttribute("data-cf-row");
        if (id && !seen[id]) {
          seen[id] = 1;
          rows.push(list[i]);
        }
      }
    }
    add(document.querySelectorAll("[data-cf-depends-key]"));
    add(document.querySelectorAll("[data-cf-depends-any]"));
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var match = false;
      var depKey = row.getAttribute("data-cf-depends-key");
      if (depKey) {
        var equalsRaw = row.getAttribute("data-cf-depends-equals") || "";
        var equals = equalsRaw ? equalsRaw.split("|") : [];
        if (equals.indexOf(currentInputValue(depKey)) !== -1) match = true;
      }
      if (!match) {
        var anyEnc = row.getAttribute("data-cf-depends-any");
        if (anyEnc) {
          var clauses = anyEnc.split(";");
          for (var j = 0; j < clauses.length; j++) {
            var eq = clauses[j].indexOf("=");
            if (eq < 0) continue;
            var k = clauses[j].slice(0, eq);
            var vs = clauses[j].slice(eq + 1).split(",");
            if (vs.indexOf(currentInputValue(k)) !== -1) {
              match = true;
              break;
            }
          }
        }
      }
      // If row had ONLY dependsOnAny (no dependsOn), default visibility
      // already handled above; rows lacking both are not in the list.
      row.style.display = match ? "" : "none";
    }
  }

  function setTestResult(id, kind, msg) {
    var el = document.querySelector('[data-cf-test-result="' + id + '"]');
    if (!el) return;
    el.className = "cfg-test-result " + (kind || "");
    el.textContent = msg || "";
  }

  function runLlmTest(subgroupId) {
    var spec = getSubgroupSpec(subgroupId);
    if (!spec || !spec.testAction) return;
    var act = spec.testAction;
    var payload = {};
    if (act.staticFields) {
      for (var sk in act.staticFields) {
        if (Object.prototype.hasOwnProperty.call(act.staticFields, sk)) {
          payload[sk] = act.staticFields[sk];
        }
      }
    }
    if (act.fieldMap) {
      for (var pkey in act.fieldMap) {
        if (!Object.prototype.hasOwnProperty.call(act.fieldMap, pkey)) continue;
        var srcKey = act.fieldMap[pkey];
        var v = currentInputValue(srcKey);
        if (v !== "") payload[pkey] = v;
      }
    }
    var btn = document.querySelector('[data-cf-test="' + subgroupId + '"]');
    if (btn) btn.setAttribute("disabled", "disabled");
    setTestResult(subgroupId, "pending", "testing\u2026");
    fetch(act.url || "/api/llm/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, status: r.status, j: j };
        });
      })
      .then(function (res) {
        if (btn) btn.removeAttribute("disabled");
        if (res.status === 429) {
          var sec = Math.ceil((res.j.retryAfterMs || 0) / 1000);
          setTestResult(
            subgroupId,
            "err",
            "rate limited \u00b7 retry in " + sec + "s",
          );
          return;
        }
        if (!res.ok || res.j.ok === false) {
          var code = res.j.errorCode ? " (" + res.j.errorCode + ")" : "";
          setTestResult(
            subgroupId,
            "err",
            "fail" +
              code +
              " \u00b7 " +
              (res.j.errorMessage || res.j.error || "unknown"),
          );
          return;
        }
        var ms =
          res.j.latencyMs != null ? " \u00b7 " + res.j.latencyMs + "ms" : "";
        var sample = res.j.sample
          ? " \u00b7 \u201c" + res.j.sample + "\u201d"
          : "";
        setTestResult(subgroupId, "ok", "ok" + ms + sample);
      })
      .catch(function () {
        if (btn) btn.removeAttribute("disabled");
        setTestResult(subgroupId, "err", "network error");
      });
  }

  function saveField(key) {
    var inp = document.querySelector('[data-cf="' + key + '"]');
    if (!inp) return;
    var val = inp.value;
    setHint(key, "", "saving\u2026");
    fetch("/api/config/update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: key, value: val }),
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, j: j };
        });
      })
      .then(function (res) {
        var btn = document.querySelector('[data-cf-save="' + key + '"]');
        if (!res.ok || res.j.ok === false) {
          setHint(key, "err", "error: " + (res.j.error || "save_failed"));
          toast("save failed: " + key, "err");
          return;
        }
        delete CFG_PENDING[key];
        if (btn) btn.setAttribute("disabled", "disabled");
        var restart = res.j.restartRequired ? " \u00b7 restart required" : "";
        setHint(key, "ok", "Saved \u00b7 origin " + res.j.origin + restart);
        toast("Saved " + key, "ok");
        if (res.j.restartRequired) {
          showApplyNowBanner();
        }
        if (key === "TWELVEDATA_API_KEY" || res.j.origin === "overlay") {
          // Refresh the badge count after a short delay
          setTimeout(loadConfig, 250);
        }
      })
      .catch(function (e) {
        setHint(key, "err", "network error");
        toast("network error", "err");
      });
  }

  function clearField(key) {
    var inp = document.querySelector('[data-cf="' + key + '"]');
    if (inp) inp.value = "";
    saveField(key);
  }

  function showApplyNowBanner() {
    var existing = document.getElementById("cfg-apply-banner");
    if (existing) return;
    var anchor =
      document.getElementById("cfg-overlay-path") ||
      document.querySelector(".cfg-restart-note") ||
      document.getElementById("cfg-groups");
    if (!anchor) return;
    var bar = document.createElement("div");
    bar.id = "cfg-apply-banner";
    bar.style.cssText =
      "margin:8px 0;padding:10px 12px;border:1px solid #f6c343;background:#fff8e1;color:#5d4708;border-radius:6px;display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:13px;";
    bar.innerHTML =
      "<span><b>Restart required</b> to apply your changes to the worker / critic.</span>" +
      '<span><button id="cfg-apply-now" style="padding:6px 14px;background:#1f6feb;color:#fff;border:none;border-radius:4px;cursor:pointer;font-weight:600;">Apply now</button>' +
      ' <button id="cfg-apply-dismiss" style="padding:6px 10px;background:transparent;border:1px solid #c8b06a;border-radius:4px;cursor:pointer;color:#5d4708;">Dismiss</button></span>';
    var parent = anchor.closest(".cfg-restart-note") || anchor.parentNode;
    if (!parent) return;
    parent.appendChild(bar);
    document
      .getElementById("cfg-apply-dismiss")
      .addEventListener("click", function () {
        bar.remove();
      });
    document
      .getElementById("cfg-apply-now")
      .addEventListener("click", function () {
        applyNow(bar);
      });
  }

  function applyNow(bar) {
    var btn = document.getElementById("cfg-apply-now");
    if (btn) {
      btn.setAttribute("disabled", "disabled");
      btn.textContent = "Restarting\u2026";
    }
    fetch("/api/processes/restart-affected", { method: "POST" })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, j: j };
        });
      })
      .then(function (res) {
        if (!res.ok || res.j.ok === false) {
          if (btn) {
            btn.removeAttribute("disabled");
            btn.textContent = "Apply now";
          }
          var msg = "restart failed";
          if (res.j && Array.isArray(res.j.results)) {
            var failed = res.j.results.filter(function (r) {
              return !r.ok;
            });
            if (failed.length)
              msg +=
                ": " +
                failed
                  .map(function (f) {
                    return f.name + " (" + (f.error || "?") + ")";
                  })
                  .join(", ");
          }
          toast(msg, "err");
          return;
        }
        toast("Worker + critic restarted", "ok");
        if (bar) bar.remove();
        // Give children a beat to bind their ports, then refresh.
        setTimeout(function () {
          if (typeof loadConfig === "function") loadConfig();
        }, 1500);
      })
      .catch(function () {
        if (btn) {
          btn.removeAttribute("disabled");
          btn.textContent = "Apply now";
        }
        toast("network error", "err");
      });
  }

  function loadConfig() {
    fetch("/api/config/all", { mode: "cors" })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (snap) {
        if (!snap) {
          var box = $("#cfg-groups");
          if (box)
            box.innerHTML =
              '<div class="empty"><div class="ti">Failed to load config</div></div>';
          return;
        }
        CFG_LOADED = true;
        applySnapshot(snap);
      });
    loadTdKeys();
    loadSpcProfiles();
    loadAuditLog();
  }

  // ── Config audit log ────────────────────────────────────────────────
  function fmtAuditTs(iso) {
    return fmtIst(iso);
  }

  function truncVal(v, max) {
    if (v == null) return "";
    var s = String(v);
    if (s.length <= max) return s;
    return s.slice(0, max) + "…";
  }

  function renderAuditRows(entries) {
    if (!entries || !entries.length) {
      return '<div class="empty"><div class="ti">No changes recorded yet</div></div>';
    }
    var html = "";
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      var kind = e.changeKind || "update";
      var diff = "";
      if (kind === "create") {
        diff =
          '<span class="nv">' + escHtml(truncVal(e.newValue, 80)) + "</span>";
      } else if (kind === "delete") {
        diff =
          '<span class="ov">' +
          escHtml(truncVal(e.oldValue, 80)) +
          "</span>" +
          '<span class="arrow">→</span><span class="nv">(deleted)</span>';
      } else {
        diff =
          '<span class="ov">' +
          escHtml(truncVal(e.oldValue, 60)) +
          "</span>" +
          '<span class="arrow">→</span><span class="nv">' +
          escHtml(truncVal(e.newValue, 60)) +
          "</span>";
      }
      html +=
        '<div class="cfg-aud-row">' +
        '<span class="cfg-aud-kind ' +
        kind +
        '">' +
        kind +
        "</span>" +
        '<span class="ak" title="' +
        attr(e.key) +
        '">' +
        escHtml(e.key) +
        "</span>" +
        '<span class="ad kind-' +
        kind +
        '">' +
        diff +
        "</span>" +
        '<span class="aa" title="' +
        attr(e.actor || "") +
        '">' +
        escHtml(e.actor || "—") +
        "</span>" +
        '<span class="at">' +
        escHtml(fmtAuditTs(e.ts)) +
        "</span>" +
        "</div>";
    }
    return html;
  }

  function loadAuditLog() {
    var listBox = $("#cfg-aud-list");
    var meta = $("#cfg-aud-meta");
    var count = $("#cfg-aud-count");
    if (!listBox) return;
    var filter = (
      ($("#cfg-aud-filter") && $("#cfg-aud-filter").value) ||
      ""
    ).trim();
    var limitSel = $("#cfg-aud-limit");
    var limit = limitSel ? parseInt(limitSel.value, 10) || 100 : 100;
    var url = "/api/config/audit?limit=" + limit;
    if (filter) url += "&key=" + encodeURIComponent(filter);
    if (meta) meta.textContent = "loading…";
    fetch(url, { mode: "cors" })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        if (!data || !data.entries) {
          listBox.innerHTML =
            '<div class="empty"><div class="ti">Failed to load audit log</div></div>';
          if (meta) meta.textContent = "error";
          if (count) count.textContent = "— entries";
          return;
        }
        listBox.innerHTML = renderAuditRows(data.entries);
        if (meta)
          meta.textContent =
            "fetched at " + fmtAuditTs(new Date().toISOString());
        if (count)
          count.textContent =
            data.entries.length +
            " " +
            (data.entries.length === 1 ? "entry" : "entries");
      })
      .catch(function () {
        listBox.innerHTML =
          '<div class="empty"><div class="ti">Network error loading audit log</div></div>';
        if (meta) meta.textContent = "error";
      });
  }

  function openHistoryModal(key) {
    var modal = $("#cfg-hist-modal");
    var keyEl = $("#cfg-hist-key");
    var body = $("#cfg-hist-body");
    if (!modal || !body) return;
    if (keyEl) keyEl.textContent = key;
    body.innerHTML = '<div class="empty"><div class="ti">Loading…</div></div>';
    modal.classList.add("on");
    fetch("/api/config/audit?limit=200&key=" + encodeURIComponent(key), {
      mode: "cors",
    })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        if (!data || !data.entries) {
          body.innerHTML =
            '<div class="empty"><div class="ti">Failed to load history</div></div>';
          return;
        }
        if (!data.entries.length) {
          body.innerHTML =
            '<div class="empty"><div class="ti">No history for ' +
            escHtml(key) +
            "</div></div>";
          return;
        }
        body.innerHTML =
          '<div class="cfg-aud-list">' +
          renderAuditRows(data.entries) +
          "</div>";
      })
      .catch(function () {
        body.innerHTML =
          '<div class="empty"><div class="ti">Network error</div></div>';
      });
  }

  // Wire audit toolbar + modal once. Idempotent guard.
  if (!window.__CFG_AUDIT_WIRED) {
    window.__CFG_AUDIT_WIRED = true;
    document.addEventListener("click", function (ev) {
      var t = ev.target;
      if (!t) return;
      var hist = t.closest && t.closest("[data-cf-hist]");
      if (hist) {
        ev.preventDefault();
        openHistoryModal(hist.getAttribute("data-cf-hist"));
        return;
      }
      if (t.id === "cfg-aud-refresh") {
        ev.preventDefault();
        loadAuditLog();
        return;
      }
      if (t.id === "cfg-hist-close" || t.id === "cfg-hist-modal") {
        var m = $("#cfg-hist-modal");
        if (m) m.classList.remove("on");
        return;
      }
      var hd = t.closest && t.closest("[data-cfg-aud-collapse]");
      if (hd) {
        var grp = hd.parentNode;
        if (grp && grp.classList) grp.classList.toggle("collapsed");
        return;
      }
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") {
        var m = $("#cfg-hist-modal");
        if (m) m.classList.remove("on");
      }
    });
    document.addEventListener("input", function (ev) {
      if (ev.target && ev.target.id === "cfg-aud-filter") {
        if (window.__CFG_AUDIT_FILTER_T)
          clearTimeout(window.__CFG_AUDIT_FILTER_T);
        window.__CFG_AUDIT_FILTER_T = setTimeout(loadAuditLog, 250);
      }
    });
    document.addEventListener("change", function (ev) {
      if (ev.target && ev.target.id === "cfg-aud-limit") loadAuditLog();
    });
  }

  // ── TwelveData API keys (Config tab) ─────────────────────────────────
  var TDK = {
    rows: [],
    summary: null,
    perKey: {},
    polling: null,
    formOpen: false,
  };

  function escHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      }[c];
    });
  }

  function tdkFmtNum(n) {
    if (n == null || isNaN(n)) return "0";
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function loadExecPanel() {
    var body = document.getElementById("exec-panel-body");
    var status = document.getElementById("exec-panel-status");
    if (!body) return;
    fetch("/api/broker/execution-panel")
      .then(function (r) {
        return r.json();
      })
      .then(function (j) {
        if (!j.enabled) {
          if (status) status.textContent = "off";
          return;
        }
        var acct = j.health && j.health.account ? j.health.account : null;
        var sess = j.pnl && j.pnl.byPeriod ? j.pnl.byPeriod.session : null;
        if (status) {
          status.textContent = acct
            ? acct.login + " @ " + acct.server
            : j.health && j.health.mt5Connected
              ? "connected"
              : "disconnected";
        }
        var cap = j.lossCapUsd || 0;
        var sessPnl = sess ? sess.total : 0;
        var symRows = (j.pnl && j.pnl.bySymbol ? j.pnl.bySymbol : [])
          .map(function (s) {
            return (
              "<tr><td>" +
              s.symbol +
              "</td><td>" +
              s.realized.toFixed(2) +
              "</td><td>" +
              s.unrealized.toFixed(2) +
              "</td></tr>"
            );
          })
          .join("");
        body.innerHTML =
          '<div class="ovgrid">' +
          '<div><span class="oll">Balance</span><span class="olv">' +
          (acct ? acct.balance.toFixed(2) : "—") +
          "</span></div>" +
          '<div><span class="oll">Equity</span><span class="olv">' +
          (acct ? acct.equity.toFixed(2) : "—") +
          "</span></div>" +
          '<div><span class="oll">Session P/L</span><span class="olv">' +
          sessPnl.toFixed(2) +
          " / cap -" +
          cap +
          "</span></div>" +
          "</div>" +
          '<table class="tdk-table" style="margin-top:10px"><thead><tr><th>Symbol</th><th>Realized</th><th>Unrealized</th></tr></thead><tbody>' +
          (symRows || '<tr><td colspan="3">—</td></tr>') +
          "</tbody></table>";
      })
      .catch(function () {
        if (status) status.textContent = "error";
      });
  }

  function loadTdKeys() {
    fetch("/api/td-keys")
      .then(function (r) {
        return r.ok ? r.json() : [];
      })
      .then(function (rows) {
        TDK.rows = Array.isArray(rows) ? rows : [];
        try {
          renderTdKeys();
        } catch (e) {
          console.error("renderTdKeys failed", e);
        }
        // Fan out per-key 24h usage so the table can show real consumption
        // even after a worker restart (in-process counters reset on boot).
        TDK.rows.forEach(function (row) {
          fetch("/api/td-keys/usage/summary?windowHours=24&id=" + row.id)
            .then(function (resp) {
              return resp.ok ? resp.json() : null;
            })
            .then(function (s) {
              if (!s) return;
              TDK.perKey[row.id] = s;
              try {
                renderTdKeys();
              } catch (e) {
                console.error("renderTdKeys failed", e);
              }
            })
            .catch(function () {});
        });
      })
      .catch(function () {
        var box = $("#tdk-list");
        if (box)
          box.innerHTML =
            '<div class="tdk-empty">' +
            "<b>Operator unreachable.</b> Start the worker to manage API keys." +
            "</div>";
      });
    fetch("/api/td-keys/usage/summary?windowHours=24")
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (s) {
        TDK.summary = s;
        var meta = $("#tdk-summary");
        if (meta && s) {
          meta.textContent =
            "24h \u00b7 " +
            tdkFmtNum(s.requests || 0) +
            " req \u00b7 " +
            tdkFmtNum(s.creditsUsed || 0) +
            " credits \u00b7 " +
            tdkFmtNum(s.rateLimited || 0) +
            " 429s";
        }
      })
      .catch(function () {});
  }

  function renderTdKeys() {
    var box = $("#tdk-list");
    var count = $("#tdk-count");
    if (count)
      count.textContent =
        TDK.rows.length + " " + (TDK.rows.length === 1 ? "key" : "keys");
    if (!box) return;
    if (!TDK.rows.length) {
      box.innerHTML =
        '<div class="tdk-empty">' +
        "<div>No keys configured.</div>" +
        '<div style="margin-top:4px">Click <b>+ add key</b> to add your first TwelveData key.</div>' +
        "</div>";
      return;
    }
    var html =
      '<table class="tdk-table"><thead><tr>' +
      "<th>Label</th>" +
      "<th>Key</th>" +
      "<th>Enabled</th>" +
      '<th class="num">Rate / min</th>' +
      "<th>Available</th>" +
      '<th class="num">24h req / credits</th>' +
      "<th>Status</th>" +
      '<th class="num">Actions</th>' +
      "</tr></thead><tbody>";
    var now = Date.now();
    for (var i = 0; i < TDK.rows.length; i++) {
      var r = TDK.rows[i];
      var st = r.status || {};
      var pct =
        st.capacity > 0
          ? Math.max(
              0,
              Math.min(100, Math.round((st.available / st.capacity) * 100)),
            )
          : 0;
      var tone = pct > 60 ? "ok" : pct > 25 ? "med" : "crit";
      var avail =
        st.capacity != null ? st.available + " / " + st.capacity : "\u2014";
      var statusBadge;
      if (!r.enabled)
        statusBadge = '<span class="vbadge muted">Disabled</span>';
      else if (st.coolUntil && st.coolUntil > now) {
        var s = Math.max(0, Math.ceil((st.coolUntil - now) / 1000));
        statusBadge = '<span class="vbadge crit">cooling ' + s + "s</span>";
      } else if (st.lastErrorMsg)
        statusBadge =
          '<span class="vbadge warn" title="' +
          escHtml(st.lastErrorMsg) +
          '">last err</span>';
      else statusBadge = '<span class="vbadge ok">ready</span>';
      var toggleCls = "tdk-toggle" + (r.enabled ? " on" : "");
      html +=
        '<tr data-id="' +
        r.id +
        '">' +
        '<td><span class="lbl">' +
        escHtml(r.label) +
        "</span></td>" +
        '<td class="mono">' +
        escHtml(r.apiKeyHint) +
        "</td>" +
        "<td>" +
        '<span class="' +
        toggleCls +
        '" data-tdk-toggle="' +
        r.id +
        '" data-en="' +
        (r.enabled ? "1" : "0") +
        '" role="button" tabindex="0">' +
        '<span class="pip"></span>' +
        (r.enabled ? "on" : "off") +
        "</span>" +
        "</td>" +
        '<td class="num">' +
        r.ratePerMin +
        "</td>" +
        '<td><div class="tdk-bar">' +
        '<div class="track"><div class="fill ' +
        tone +
        '" style="width:' +
        pct +
        '%"></div></div>' +
        '<span class="nv">' +
        escHtml(avail) +
        "</span>" +
        "</div></td>" +
        '<td class="num mono">' +
        (function () {
          var pk = TDK.perKey[r.id];
          if (!pk) return '<span class="muted">\u2014</span>';
          return (
            tdkFmtNum(pk.requests || 0) +
            " / " +
            tdkFmtNum(pk.creditsUsed || 0) +
            (pk.rateLimited
              ? ' <span class="vbadge crit">' + pk.rateLimited + " 429</span>"
              : "")
          );
        })() +
        "</td>" +
        "<td>" +
        statusBadge +
        "</td>" +
        '<td class="num"><div class="tdk-actions">' +
        '<button class="tdk-btn" data-tdk-test="' +
        r.id +
        '">test</button>' +
        '<button class="tdk-btn danger" data-tdk-del="' +
        r.id +
        '" title="delete">\u2715</button>' +
        "</div></td>" +
        "</tr>";
    }
    html += "</tbody></table>";
    box.innerHTML = html;
    bindTdKeyRowActions();
  }

  function bindTdKeyRowActions() {
    $$("[data-tdk-toggle]").forEach(function (el) {
      el.addEventListener("click", function () {
        var id = parseInt(el.getAttribute("data-tdk-toggle"), 10);
        var en = el.getAttribute("data-en") === "1";
        toggleTdKey(id, !en);
      });
    });
    $$("[data-tdk-test]").forEach(function (el) {
      el.addEventListener("click", function () {
        testTdKey(parseInt(el.getAttribute("data-tdk-test"), 10));
      });
    });
    $$("[data-tdk-del]").forEach(function (el) {
      el.addEventListener("click", function () {
        var id = parseInt(el.getAttribute("data-tdk-del"), 10);
        if (!confirm("Delete this API key?")) return;
        deleteTdKey(id);
      });
    });
  }

  function toggleTdKey(id, enabled) {
    fetch("/api/td-keys/" + id, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: enabled }),
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, body: j };
        });
      })
      .then(function (out) {
        if (!out.ok) {
          toast(
            "toggle failed: " +
              (out.body && out.body.error ? out.body.error : "http error"),
            "err",
          );
          return;
        }
        toast("Key " + (enabled ? "enabled" : "disabled"), "ok");
        loadTdKeys();
      })
      .catch(function () {
        toast("network error", "err");
      });
  }

  function testTdKey(id) {
    toast("testing key\u2026");
    fetch("/api/td-keys/" + id + "/test", { method: "POST" })
      .then(function (r) {
        return r.json();
      })
      .then(function (j) {
        if (j && j.ok) {
          var msg = "OK";
          if (j.plan) msg += " \u00b7 " + j.plan;
          if (typeof j.creditsUsed === "number")
            msg +=
              " \u00b7 " +
              j.creditsUsed +
              "/" +
              (j.creditsLimit || "?") +
              " credits";
          toast("Test: " + msg, "ok");
        } else {
          toast("test failed: " + (j && j.msg ? j.msg : "unknown"), "err");
        }
      })
      .catch(function () {
        toast("test failed", "err");
      });
  }

  function deleteTdKey(id) {
    fetch("/api/td-keys/" + id, { method: "DELETE" })
      .then(function (r) {
        if (!r.ok) {
          toast("delete failed", "err");
          return;
        }
        toast("Key deleted", "ok");
        loadTdKeys();
      })
      .catch(function () {
        toast("network error", "err");
      });
  }

  function tdkFormToggle(open) {
    TDK.formOpen = !!open;
    var f = $("#tdk-add-form");
    if (!f) return;
    f.style.display = open ? "block" : "none";
    if (open) {
      var labelI = $("#tdk-f-label");
      var keyI = $("#tdk-f-key");
      var rateI = $("#tdk-f-rate");
      var msg = $("#tdk-f-msg");
      if (labelI) {
        labelI.value = "";
        labelI.focus();
      }
      if (keyI) keyI.value = "";
      if (rateI) rateI.value = "8";
      if (msg) {
        msg.textContent = "";
        msg.className = "tdk-form-msg";
      }
    }
  }

  function tdkSetMsg(text, kind) {
    var msg = $("#tdk-f-msg");
    if (!msg) return;
    msg.textContent = text;
    msg.className = "tdk-form-msg" + (kind ? " " + kind : "");
  }

  function bindTdKeyForm() {
    var addBtn = $("#tdk-add-btn");
    if (addBtn)
      addBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        tdkFormToggle(!TDK.formOpen);
      });
    var cancel = $("#tdk-f-cancel");
    if (cancel)
      cancel.addEventListener("click", function () {
        tdkFormToggle(false);
      });
    var test = $("#tdk-f-test");
    if (test)
      test.addEventListener("click", function () {
        var keyI = $("#tdk-f-key");
        var apiKey = keyI ? keyI.value.trim() : "";
        if (!apiKey) {
          tdkSetMsg("enter an API key first", "err");
          return;
        }
        tdkSetMsg("testing\u2026");
        fetch("/api/td-keys/test-raw", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ apiKey: apiKey }),
        })
          .then(function (r) {
            return r.json();
          })
          .then(function (j) {
            if (j && j.ok) {
              var t = "OK";
              if (j.plan) t += " \u00b7 " + j.plan;
              if (typeof j.creditsUsed === "number")
                t +=
                  " \u00b7 " +
                  j.creditsUsed +
                  "/" +
                  (j.creditsLimit || "?") +
                  " credits";
              tdkSetMsg(t, "ok");
            } else
              tdkSetMsg("failed: " + (j && j.msg ? j.msg : "unknown"), "err");
          })
          .catch(function () {
            tdkSetMsg("network error", "err");
          });
      });
    var save = $("#tdk-f-save");
    if (save)
      save.addEventListener("click", function () {
        var label = ($("#tdk-f-label") || {}).value || "";
        var apiKey = ($("#tdk-f-key") || {}).value || "";
        var rateRaw = ($("#tdk-f-rate") || {}).value || "8";
        label = label.trim();
        apiKey = apiKey.trim();
        var ratePerMin = parseInt(rateRaw, 10);
        if (!label || !apiKey) {
          tdkSetMsg("label and api key are required", "err");
          return;
        }
        if (!ratePerMin || ratePerMin < 1) ratePerMin = 8;
        tdkSetMsg("saving\u2026");
        fetch("/api/td-keys", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            label: label,
            apiKey: apiKey,
            ratePerMin: ratePerMin,
            enabled: true,
          }),
        })
          .then(function (r) {
            return r.json().then(function (j) {
              return { ok: r.ok, body: j };
            });
          })
          .then(function (out) {
            if (!out.ok) {
              tdkSetMsg(
                "failed: " +
                  (out.body && out.body.error ? out.body.error : "http error"),
                "err",
              );
              return;
            }
            toast("Key added: " + label, "ok");
            tdkFormToggle(false);
            loadTdKeys();
          })
          .catch(function () {
            tdkSetMsg("network error", "err");
          });
      });

    // Header click toggles the section like other cfggroups.
    var hd = document.querySelector("#tdk-group [data-tdk-collapse]");
    if (hd)
      hd.addEventListener("click", function (e) {
        // Don't collapse when clicking the add-key button or anything inside the form.
        if (e.target.closest && e.target.closest("#tdk-add-btn")) return;
        var grp = $("#tdk-group");
        if (grp) grp.classList.toggle("collapsed");
      });
  }

  // ── Symbol Profiles (SPC) ───────────────────────────────────────────
  var SPC = { profiles: [], formOpen: false, editId: null };

  function spcEsc(s) {
    s = s == null ? "" : String(s);
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function spcSetMsg(text, kind) {
    var msg = $("#spc-f-msg");
    if (!msg) return;
    msg.textContent = text || "\u00a0";
    msg.className = "tdk-form-msg" + (kind ? " " + kind : "");
  }

  function spcFormToggle(open) {
    SPC.formOpen = !!open;
    var form = $("#spc-add-form");
    if (form) form.style.display = SPC.formOpen ? "" : "none";
    if (SPC.formOpen) {
      var n = $("#spc-f-name");
      if (n) {
        n.value = "";
        n.focus();
      }
      var s = $("#spc-f-symbols");
      if (s) s.value = "";
      spcSetMsg("");
    }
  }

  function loadSpcProfiles() {
    fetch("/api/symbol-profiles")
      .then(function (r) {
        return r.json();
      })
      .then(function (j) {
        SPC.profiles = (j && j.profiles) || [];
        try {
          renderSpcProfiles();
        } catch (e) {
          console.error("renderSpcProfiles failed", e);
        }
      })
      .catch(function () {
        var box = $("#spc-list");
        if (box)
          box.innerHTML =
            '<div class="empty"><div class="ti">Failed to load profiles</div></div>';
      });
  }

  function renderSpcProfiles() {
    var list = $("#spc-list");
    var count = $("#spc-count");
    var active = $("#spc-active");
    if (!list) return;
    var profiles = SPC.profiles || [];
    if (count)
      count.textContent =
        String(profiles.length) +
        " profile" +
        (profiles.length === 1 ? "" : "s");
    var act = null;
    for (var i = 0; i < profiles.length; i++) {
      if (profiles[i].isActive) {
        act = profiles[i];
        break;
      }
    }
    if (active) {
      if (act) {
        active.textContent = "active: " + act.name + " \u00b7 " + act.symbols;
        active.style.color = "var(--ok)";
      } else {
        active.textContent = "no active profile";
        active.style.color = "var(--muted)";
      }
    }
    if (!profiles.length) {
      list.innerHTML =
        '<div class="empty"><div class="ti">No profiles yet</div>' +
        '<div class="ts">Click <b>+ New Profile</b> to create one.</div></div>';
      return;
    }
    var html = "";
    for (var k = 0; k < profiles.length; k++) {
      var p = profiles[k];
      var isEdit = SPC.editId === p.id;
      if (isEdit) {
        html +=
          '<div class="spc-edit-row" data-spc-edit="' +
          p.id +
          '">' +
          '<div class="grid">' +
          '<label><span class="ll">Profile name</span>' +
          '<input data-spc-edit-name="' +
          p.id +
          '" type="text" value="' +
          spcEsc(p.name) +
          '" /></label>' +
          '<label><span class="ll">Symbols (comma-separated)</span>' +
          '<input data-spc-edit-symbols="' +
          p.id +
          '" type="text" value="' +
          spcEsc(p.symbols) +
          '" /></label>' +
          '<div class="acts">' +
          '<button class="tdk-btn save" type="button" data-spc-act="edit-save" data-spc-id="' +
          p.id +
          '">Save</button>' +
          '<button class="tdk-btn" type="button" data-spc-act="edit-cancel" data-spc-id="' +
          p.id +
          '">Cancel</button>' +
          "</div></div>" +
          '<div class="msg" data-spc-edit-msg="' +
          p.id +
          '">&nbsp;</div>' +
          "</div>";
        continue;
      }
      var statusHtml = p.isActive
        ? '<span class="spc-active-badge"><i></i>Active</span>'
        : '<span class="spc-inactive-badge">Inactive</span>';
      var activateBtn = p.isActive
        ? ""
        : '<button class="tdk-btn" type="button" data-spc-act="activate" data-spc-id="' +
          p.id +
          '">Activate</button>';
      html +=
        '<div class="spc-row" data-spc-row="' +
        p.id +
        '">' +
        '<div class="spc-name" title="' +
        spcEsc(p.name) +
        '">' +
        spcEsc(p.name) +
        "</div>" +
        '<div class="spc-syms" title="' +
        spcEsc(p.symbols) +
        '">' +
        spcEsc(p.symbols) +
        "</div>" +
        '<div class="spc-status">' +
        statusHtml +
        "</div>" +
        '<div class="spc-actions">' +
        activateBtn +
        '<button class="tdk-btn" type="button" data-spc-act="edit" data-spc-id="' +
        p.id +
        '">Edit</button>' +
        '<button class="tdk-btn" type="button" data-spc-act="delete" data-spc-id="' +
        p.id +
        '">Delete</button>' +
        "</div></div>";
    }
    list.innerHTML = html;
  }

  function spcCreate() {
    var name = (($("#spc-f-name") || {}).value || "").trim();
    var symbols = (($("#spc-f-symbols") || {}).value || "").trim();
    if (!name) {
      spcSetMsg("name is required", "err");
      return;
    }
    if (!symbols) {
      spcSetMsg("at least one symbol is required", "err");
      return;
    }
    spcSetMsg("saving\u2026");
    fetch("/api/symbol-profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name, symbols: symbols }),
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, body: j };
        });
      })
      .then(function (out) {
        if (!out.ok) {
          spcSetMsg(
            "failed: " +
              (out.body && out.body.error ? out.body.error : "http error"),
            "err",
          );
          return;
        }
        toast("Profile created: " + name, "ok");
        spcFormToggle(false);
        loadSpcProfiles();
      })
      .catch(function () {
        spcSetMsg("network error", "err");
      });
  }

  function spcActivate(id) {
    fetch("/api/symbol-profiles/" + id + "/activate", { method: "POST" })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, body: j };
        });
      })
      .then(function (out) {
        if (!out.ok) {
          toast(
            "Activate failed: " +
              (out.body && out.body.error ? out.body.error : "http error"),
            "err",
          );
          return;
        }
        var name =
          out.body && out.body.profile ? out.body.profile.name : "profile";
        var msg = "Activated: " + name;
        if (out.body && out.body.restarted) msg += " \u00b7 worker restarted";
        else if (out.body && out.body.restartError)
          msg += " \u00b7 restart failed: " + out.body.restartError;
        toast(msg, "ok");
        loadSpcProfiles();
        // Refresh main config so the SYMBOLS field shows the new value.
        if (typeof loadConfig === "function") {
          try {
            loadConfig();
          } catch (e) {
            /* noop */
          }
        }
      })
      .catch(function () {
        toast("Activate: network error", "err");
      });
  }

  function spcDelete(id) {
    var p = null;
    for (var i = 0; i < SPC.profiles.length; i++)
      if (SPC.profiles[i].id === id) {
        p = SPC.profiles[i];
        break;
      }
    var label = p ? p.name : "this profile";
    if (!window.confirm('Delete profile "' + label + '"?')) return;
    fetch("/api/symbol-profiles/" + id, { method: "DELETE" })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, body: j };
        });
      })
      .then(function (out) {
        if (!out.ok) {
          toast(
            "Delete failed: " +
              (out.body && out.body.error ? out.body.error : "http error"),
            "err",
          );
          return;
        }
        toast("Deleted: " + label, "ok");
        loadSpcProfiles();
      })
      .catch(function () {
        toast("Delete: network error", "err");
      });
  }

  function spcEditSave(id) {
    var nameI = document.querySelector('[data-spc-edit-name="' + id + '"]');
    var symsI = document.querySelector('[data-spc-edit-symbols="' + id + '"]');
    var msg = document.querySelector('[data-spc-edit-msg="' + id + '"]');
    var name = nameI ? (nameI.value || "").trim() : "";
    var symbols = symsI ? (symsI.value || "").trim() : "";
    if (!name) {
      if (msg) {
        msg.textContent = "name is required";
        msg.className = "msg err";
      }
      return;
    }
    if (!symbols) {
      if (msg) {
        msg.textContent = "at least one symbol is required";
        msg.className = "msg err";
      }
      return;
    }
    if (msg) {
      msg.textContent = "saving\u2026";
      msg.className = "msg";
    }
    fetch("/api/symbol-profiles/" + id, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name, symbols: symbols }),
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, body: j };
        });
      })
      .then(function (out) {
        if (!out.ok) {
          if (msg) {
            msg.textContent =
              "failed: " +
              (out.body && out.body.error ? out.body.error : "http error");
            msg.className = "msg err";
          }
          return;
        }
        toast("Profile updated: " + name, "ok");
        SPC.editId = null;
        loadSpcProfiles();
        if (out.body && out.body.symbolsApplied) {
          if (typeof loadConfig === "function") {
            try {
              loadConfig();
            } catch (e) {
              /* noop */
            }
          }
        }
      })
      .catch(function () {
        if (msg) {
          msg.textContent = "network error";
          msg.className = "msg err";
        }
      });
  }

  function bindSpcForm() {
    var addBtn = $("#spc-add-btn");
    if (addBtn)
      addBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        spcFormToggle(!SPC.formOpen);
      });
    var cancel = $("#spc-f-cancel");
    if (cancel)
      cancel.addEventListener("click", function () {
        spcFormToggle(false);
      });
    var save = $("#spc-f-save");
    if (save) save.addEventListener("click", spcCreate);

    // Event delegation for row actions.
    var list = $("#spc-list");
    if (list)
      list.addEventListener("click", function (e) {
        var btn = e.target.closest && e.target.closest("[data-spc-act]");
        if (!btn) return;
        var act = btn.getAttribute("data-spc-act");
        var idStr = btn.getAttribute("data-spc-id");
        var id = idStr ? parseInt(idStr, 10) : 0;
        if (!id) return;
        if (act === "activate") spcActivate(id);
        else if (act === "delete") spcDelete(id);
        else if (act === "edit") {
          SPC.editId = id;
          renderSpcProfiles();
        } else if (act === "edit-cancel") {
          SPC.editId = null;
          renderSpcProfiles();
        } else if (act === "edit-save") spcEditSave(id);
      });

    // Header click toggles the section like other cfggroups.
    var hd = document.querySelector("#spc-group [data-spc-collapse]");
    if (hd)
      hd.addEventListener("click", function (e) {
        if (e.target.closest && e.target.closest("#spc-add-btn")) return;
        if (e.target.closest && e.target.closest("#spc-add-form")) return;
        var grp = $("#spc-group");
        if (grp) grp.classList.toggle("collapsed");
      });
  }

  // ── Phase 2.5 dashboard pages — Atlas panels ─────────────────────────
  function escHtml(s) {
    s = s == null ? "" : String(s);
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }
  function fmtNum(n, dp) {
    if (n == null || !isFinite(n)) return "—";
    return Number(n).toFixed(dp == null ? 2 : dp);
  }

  // ── Active Watchlist ────────────────────────────────────────────────
  function loadWatchlist() {
    var meta = $("#wl-meta");
    if (meta) meta.textContent = "Loading…";
    fetchJson("/api/setups/watchlist").then(function (r) {
      var setups = r && r.setups ? r.setups : [];
      var box = $("#wl-list");
      var badge = $("#wl-badge");
      if (badge) badge.textContent = String(setups.length);
      if (meta) meta.textContent = setups.length + " active";
      if (!box) return;
      if (!setups.length) {
        box.innerHTML =
          '<div class="empty"><div class="ti">No armed or open setups</div></div>';
        return;
      }
      var html = setups
        .map(function (s) {
          var statusCls = s.status === "triggered_open" ? "ok" : "warn";
          // Detect SL crossed entry. For SHORT, SL below entry = locked
          // profit. For LONG, SL above entry = locked profit. Once
          // triggered_open this is intentional trailing; while still armed
          // it would be malformed (the LLM shouldn't propose it, and the
          // mutation gate should reject it).
          var dir = (s.direction || "").toLowerCase();
          var slLocked = false,
            slInvalid = false;
          if (
            s.entry != null &&
            s.stop != null &&
            (dir === "long" || dir === "short")
          ) {
            var crossed = dir === "short" ? s.stop < s.entry : s.stop > s.entry;
            if (crossed) {
              if (s.status === "triggered_open") slLocked = true;
              else slInvalid = true;
            }
          }
          var slTag = "";
          if (slLocked)
            slTag =
              ' <span class="at-tag info" title="Stop trailed past entry — locked profit / risk-free">SL trailed</span>';
          else if (slInvalid)
            slTag =
              ' <span class="at-tag crit" title="Stop is on the wrong side of entry for this direction">SL invalid</span>';
          // RR display: show "—" when null, "BE" when 0 (locked-profit
          // sentinel from agentSetupMutations), else the number.
          var rrTxt;
          if (s.rr == null) rrTxt = "—";
          else if (s.rr === 0) rrTxt = "BE";
          else rrTxt = fmtNum(s.rr, 2);
          return (
            '<div class="atrow wl-click" data-setup-id="' +
            s.id +
            '" style="cursor:pointer">' +
            "<b>#" +
            s.id +
            "</b>" +
            "<span><b>" +
            escHtml(s.symbol) +
            "</b> " +
            escHtml(s.direction || "—") +
            " · entry " +
            fmtNum(s.entry, 4) +
            " · stop " +
            fmtNum(s.stop, 4) +
            " · tgt " +
            fmtNum(s.target, 4) +
            slTag +
            "</span>" +
            '<span class="at-tag ' +
            statusCls +
            '">' +
            escHtml(s.status) +
            "</span>" +
            "<span>R " +
            rrTxt +
            "</span>" +
            "<span>" +
            escHtml(s.last_event_kind || "—") +
            "</span>" +
            "<span>" +
            (s.last_event_at
              ? fmtAgo(new Date(s.last_event_at).getTime())
              : "—") +
            "</span>" +
            "</div>"
          );
        })
        .join("");
      box.innerHTML = html;
      // Click row → open Setup Timeline
      box.querySelectorAll(".wl-click").forEach(function (el) {
        el.addEventListener("click", function () {
          var id = Number(el.getAttribute("data-setup-id"));
          if (!(id > 0)) return;
          var inp = $("#tl-input");
          if (inp) inp.value = String(id);
          window.location.hash = "#timeline";
          setView("timeline");
          loadTimeline(id);
        });
      });
    });
  }
  // ── Setup Timeline ──────────────────────────────────────────────────
  function statusBadgeCls(kind) {
    if (kind === "triggered") return "warn";
    if (kind === "closed") return "ok";
    if (kind === "cancelled" || kind === "expired") return "off";
    if (kind === "updated" || kind === "revalidated_unchanged") return "muted";
    return "info";
  }
  function fmtTs(v) {
    if (!v) return "—";
    var t = Date.parse(String(v));
    if (!isFinite(t)) return String(v);
    return fmtIst(t) + "  (" + fmtAgo(t) + ")";
  }
  function valueGrid(items) {
    var cells = items
      .filter(function (kv) {
        return kv && kv[1] != null && kv[1] !== "";
      })
      .map(function (kv) {
        return (
          '<div class="tl-kv"><span class="tl-k">' +
          escHtml(kv[0]) +
          "</span>" +
          '<span class="tl-v">' +
          escHtml(String(kv[1])) +
          "</span></div>"
        );
      })
      .join("");
    return cells ? '<div class="tl-grid">' + cells + "</div>" : "";
  }
  function reasoningPanel(label, txt) {
    if (!txt) return "";
    return (
      '<div class="tl-reason"><div class="tl-reason-h">' +
      escHtml(label) +
      '</div><div class="tl-reason-b">' +
      escHtml(String(txt)) +
      "</div></div>"
    );
  }
  function renderTimelineSummary(s) {
    if (!s) {
      var bx = $("#tl-summary");
      if (bx) bx.innerHTML = "";
      return;
    }
    var ocDisp = outcomeDisplay(s.outcome, s.realizedR);
    var statusCls =
      s.status === "closed"
        ? ocDisp.cls
        : s.status === "triggered_open"
          ? "warn"
          : s.status === "cancelled" || s.status === "expired"
            ? "off"
            : "info";
    var hold = "—";
    if (s.triggeredAt && s.closedAt) {
      var ms = Date.parse(s.closedAt) - Date.parse(s.triggeredAt);
      if (isFinite(ms) && ms >= 0) hold = Math.round(ms / 60000) + " min";
    }
    var html =
      '<div class="atwrap" style="margin:8px 0">' +
      '<div class="atbar">' +
      '<span class="ti">Setup #' +
      s.id +
      " · " +
      escHtml(s.symbol) +
      " · " +
      escHtml(s.direction || "—") +
      "</span>" +
      '<span class="at-tag ' +
      statusCls +
      '">' +
      escHtml(s.status) +
      (ocDisp.label ? " · " + escHtml(ocDisp.label) : "") +
      "</span>" +
      '<span class="meta">' +
      s.eventCount +
      " events</span>" +
      "</div>" +
      '<div style="padding:8px">' +
      valueGrid([
        ["Entry (current)", fmtNum(s.currentEntry, 4)],
        ["Stop (current)", fmtNum(s.currentStop, 4)],
        ["Target (current)", fmtNum(s.currentTarget, 4)],
        ["R:R (current)", fmtNum(s.currentRR, 2)],
        ["Realized R", s.realizedR == null ? "—" : fmtNum(s.realizedR, 2)],
        ["Exit price", s.exitPrice == null ? "—" : fmtNum(s.exitPrice, 4)],
        ["Hold time", hold],
        ["Armed at", fmtTs(s.armedAt)],
        ["Triggered at", fmtTs(s.triggeredAt)],
        ["Closed at", fmtTs(s.closedAt)],
        ["Expires at", fmtTs(s.expiresAt)],
      ]) +
      reasoningPanel("Original rationale", s.rationale) +
      "</div></div>";
    var box = $("#tl-summary");
    if (box) box.innerHTML = html;
  }
  function renderTimelineCard(row) {
    var kind = row.event_kind || "—";
    var pl = row.payload_json || {};
    var rows = [];
    if (pl.entry != null) rows.push(["entry", fmtNum(pl.entry, 4)]);
    if (pl.stop != null) rows.push(["stop", fmtNum(pl.stop, 4)]);
    if (pl.target != null) rows.push(["target", fmtNum(pl.target, 4)]);
    if (pl.rr != null) rows.push(["rr", fmtNum(pl.rr, 2)]);
    if (pl.exitPrice != null) rows.push(["exit", fmtNum(pl.exitPrice, 4)]);
    if (pl.realizedR != null) rows.push(["realR", fmtNum(pl.realizedR, 2)]);
    if (pl.outcome) rows.push(["outcome", String(pl.outcome)]);
    if (pl.outcomeReason) rows.push(["reason", String(pl.outcomeReason)]);
    if (pl.patch && typeof pl.patch === "object") {
      Object.keys(pl.patch).forEach(function (k) {
        var v = pl.patch[k];
        if (v == null) return;
        rows.push(["→ " + k, typeof v === "number" ? fmtNum(v, 4) : String(v)]);
      });
    }
    if (pl.trigger && typeof pl.trigger === "object") {
      rows.push(["trigger", JSON.stringify(pl.trigger).slice(0, 120)]);
    }
    var reason =
      (pl.rationale && String(pl.rationale)) ||
      (pl.reason && String(pl.reason)) ||
      (pl.note && String(pl.note)) ||
      (pl.postMortem &&
        pl.postMortem.summary &&
        String(pl.postMortem.summary)) ||
      "";
    var fullPayload;
    try {
      fullPayload = JSON.stringify(pl, null, 2);
    } catch (e) {
      fullPayload = String(pl);
    }
    var atFmt = fmtTs(row.at);
    return (
      '<div class="tlcard">' +
      '<div class="tlcard-h">' +
      '<span class="at-tag ' +
      statusBadgeCls(kind) +
      '">' +
      escHtml(kind) +
      "</span>" +
      '<span class="tlcard-v">v' +
      row.version +
      "</span>" +
      '<span class="tlcard-at">' +
      escHtml(atFmt) +
      "</span>" +
      '<span class="tlcard-src">' +
      escHtml(row.source || "—") +
      (row.run_id ? " · run " + escHtml(String(row.run_id).slice(0, 8)) : "") +
      "</span>" +
      "</div>" +
      valueGrid(rows) +
      reasoningPanel("Reasoning", reason) +
      '<details class="tl-raw"><summary>raw payload</summary><pre>' +
      escHtml(fullPayload) +
      "</pre></details>" +
      "</div>"
    );
  }
  function loadTimeline(setupId) {
    var meta = $("#tl-meta");
    var box = $("#tl-list");
    if (meta) meta.textContent = "Loading setup #" + setupId + "…";
    fetchJson("/api/setups/" + encodeURIComponent(String(setupId)) + "/summary")
      .then(function (r) {
        renderTimelineSummary(r && r.summary);
      })
      .catch(function () {
        renderTimelineSummary(null);
      });
    fetchJson(
      "/api/setups/timeline?setupId=" + encodeURIComponent(String(setupId)),
    ).then(function (r) {
      var lineage = r && r.lineage ? r.lineage : [];
      if (meta) meta.textContent = lineage.length + " events";
      if (!box) return;
      if (!lineage.length) {
        box.innerHTML =
          '<div class="empty"><div class="ti">No lineage rows for setup #' +
          setupId +
          "</div></div>";
        return;
      }
      box.innerHTML = lineage.map(renderTimelineCard).join("");
    });
  }
  function initTimelinePanel() {
    var meta = $("#tl-meta");
    var inp = $("#tl-input");
    if (inp && inp.value) {
      var n = Number(inp.value);
      if (n > 0) loadTimeline(n);
      return;
    }
    if (meta) meta.textContent = "Enter a setup ID";
  }

  function loadRootCause(setupId) {
    var box = $("#tl-rootcause-result");
    if (!box) return;
    box.innerHTML =
      '<div class="empty"><div class="ti">Synthesizing root cause for #' +
      setupId +
      "…</div></div>";
    fetchJson("/api/setups/" + setupId + "/root-cause").then(function (r) {
      if (!r || !r.synthesis) {
        box.innerHTML =
          '<div class="empty"><div class="ti">No synthesis available</div></div>';
        return;
      }
      var s = r.synthesis;
      var rc = s.rootCause || {};
      var rec = s.recommendation || {};
      var pat = s.pattern || { occurrenceCount: 0, results: [] };
      var pats =
        (pat.results || [])
          .slice(0, 5)
          .map(function (p) {
            return "<li>" + escHtml(JSON.stringify(p).slice(0, 200)) + "</li>";
          })
          .join("") || "<li><i>none</i></li>";
      box.innerHTML =
        '<div class="atwrap" style="margin-top:12px">' +
        '<div class="atbar"><span class="ti">Root Cause · setup #' +
        setupId +
        "</span></div>" +
        '<div style="padding:8px">' +
        '<div><b>Cause</b></div><pre style="white-space:pre-wrap">' +
        escHtml(rc.causeText || "—") +
        "</pre>" +
        "<div><b>Recommendation</b> (" +
        escHtml(rec.kind || "—") +
        ")</div>" +
        '<pre style="white-space:pre-wrap">' +
        escHtml(rec.text || "—") +
        "</pre>" +
        "<div><b>Pattern matches</b> (" +
        pat.occurrenceCount +
        ")</div>" +
        "<ul>" +
        pats +
        "</ul>" +
        (s.pattern_lookup_unavailable
          ? '<div style="color:#fa8">pattern lookup unavailable (sidecar slow / unreachable / disabled) — SQL-only path</div>'
          : "") +
        "</div></div>";
    });
  }

  // ── Setup Reviews ───────────────────────────────────────────────────
  function loadReviews() {
    var meta = $("#rv-meta");
    var box = $("#rv-list");
    if (meta) meta.textContent = "Loading…";
    var qs = [];
    var o = $("#rv-outcome");
    var m = $("#rv-mistake");
    var c = $("#rv-context-gap");
    if (o && o.value) qs.push("outcome=" + encodeURIComponent(o.value));
    if (m && m.value) qs.push("mistake=" + encodeURIComponent(m.value));
    if (c && c.value) qs.push("context_gap=" + encodeURIComponent(c.value));
    var url = "/api/setups/reviews" + (qs.length ? "?" + qs.join("&") : "");
    fetchJson(url).then(function (r) {
      var setups = r && r.setups ? r.setups : [];
      if (meta) meta.textContent = setups.length + " reviews";
      if (!box) return;
      if (!setups.length) {
        box.innerHTML =
          '<div class="empty"><div class="ti">No matching reviews</div></div>';
        return;
      }
      var html = setups
        .map(function (s) {
          var ocd = outcomeDisplay(s.outcome, s.realized_r);
          var oc =
            ocd.cls === "off" ? "crit" : ocd.cls === "ok" ? "ok" : "warn";
          var flags = [];
          if (s.has_mistakes) flags.push("mistakes");
          if (s.has_context_gaps) flags.push("ctx_gaps");
          return (
            '<div class="atrow">' +
            "<b>#" +
            s.setup_id +
            "</b>" +
            "<span><b>" +
            escHtml(s.symbol) +
            "</b> " +
            escHtml(s.direction || "—") +
            " · " +
            escHtml(flags.join(" / ") || "clean") +
            "</span>" +
            '<span class="at-tag ' +
            oc +
            '">' +
            escHtml(ocd.label) +
            "</span>" +
            "<span>R " +
            fmtNum(s.realized_r, 2) +
            "</span>" +
            "<span>" +
            (s.hold_minutes != null ? s.hold_minutes + "m" : "—") +
            "</span>" +
            "<span>" +
            escHtml(fmtIst(s.generated_at, { short: true })) +
            "</span>" +
            "</div>"
          );
        })
        .join("");
      box.innerHTML = html;
    });
  }

  // ── Improvement Backlog ─────────────────────────────────────────────
  function loadBacklog() {
    var meta = $("#bl-meta");
    var box = $("#bl-list");
    if (meta) meta.textContent = "Loading…";
    var qs = [];
    var k = $("#bl-kind");
    var st = $("#bl-status");
    if (k && k.value) qs.push("kind=" + encodeURIComponent(k.value));
    if (st && st.value) qs.push("status=" + encodeURIComponent(st.value));
    var url =
      "/api/improvement-candidates" + (qs.length ? "?" + qs.join("&") : "");
    fetchJson(url).then(function (r) {
      var rows = r && r.candidates ? r.candidates : [];
      var badge = $("#bl-badge");
      var openCount = 0;
      for (var i = 0; i < rows.length; i++)
        if (rows[i].status === "open") openCount++;
      if (badge) badge.textContent = String(openCount);
      if (meta)
        meta.textContent = rows.length + " items · " + openCount + " open";
      if (!box) return;
      if (!rows.length) {
        box.innerHTML =
          '<div class="empty"><div class="ti">No backlog items</div></div>';
        return;
      }
      var html = rows
        .map(function (row, idx) {
          var statuses = [
            "open",
            "investigating",
            "shipped",
            "rejected",
            "duplicate_of",
          ];
          var opts = statuses
            .map(function (s) {
              return (
                '<option value="' +
                s +
                '"' +
                (s === row.status ? " selected" : "") +
                ">" +
                s +
                "</option>"
              );
            })
            .join("");
          return (
            '<div class="blrow" data-bl-idx="' +
            idx +
            '">' +
            "<span>" +
            escHtml(row.kind) +
            "</span>" +
            "<span><b>" +
            escHtml(row.class) +
            "</b></span>" +
            "<span>×" +
            row.occurrence_count +
            "</span>" +
            "<span>" +
            row.distinct_setups +
            " setups</span>" +
            "<span>" +
            escHtml(fmtIst(row.last_seen, { short: true })) +
            "</span>" +
            "<select data-bl-status>" +
            opts +
            "</select>" +
            '<div class="bl-notes">' +
            '<input type="text" data-bl-notes value="' +
            escHtml(row.curation_notes || "") +
            '" placeholder="curation notes (optional)" />' +
            '<button class="atbtn" data-bl-save type="button">Save</button>' +
            "</div>" +
            "</div>"
          );
        })
        .join("");
      box.innerHTML = html;
      // Wire save buttons
      $$("#bl-list .blrow").forEach(function (el, idx) {
        var btn = el.querySelector("[data-bl-save]");
        if (!btn) return;
        btn.addEventListener("click", function () {
          var row = rows[idx];
          if (!row) return;
          var sel = el.querySelector("[data-bl-status]");
          var notes = el.querySelector("[data-bl-notes]");
          var body = {
            kind: row.kind,
            class: row.class,
            status: sel ? sel.value : row.status,
            notes: notes ? notes.value : null,
          };
          btn.disabled = true;
          fetch("/api/improvement-candidates/state", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          })
            .then(function (r) {
              return r.ok ? r.json() : null;
            })
            .then(function (j) {
              btn.disabled = false;
              if (j && j.ok) {
                toast("Saved", "ok");
                loadBacklog();
              } else {
                toast("Save failed", "err");
              }
            })
            .catch(function () {
              btn.disabled = false;
              toast("Network error", "err");
            });
        });
      });
    });
  }

  // ── Setup History page ──────────────────────────────────────────────
  var HISTORY_PAGE = 100;
  var historyOffset = 0;
  // Derive a display-friendly outcome label + CSS class from the raw
  // outcome + realizedR. A "sl_hit" with realizedR > 0 means the stop
  // was trailed past entry and the trade exited in profit on the trail
  // — we tag it "sl_hit · trail+" with the win class. realizedR ~= 0
  // means the stop was moved to break-even and the trade closed flat
  // — tagged "sl_hit · BE" with a muted class.
  function outcomeDisplay(outcome, realizedR) {
    if (!outcome) return { label: "", cls: "muted" };
    var r =
      typeof realizedR === "number" && isFinite(realizedR) ? realizedR : null;
    if ((outcome === "sl_hit" || outcome === "manual_close") && r != null) {
      if (r > 1e-6) return { label: outcome + " · trail+", cls: "ok" };
      if (r < -1e-6) return { label: outcome, cls: "off" };
      return { label: outcome + " · BE", cls: "muted" };
    }
    if (outcome === "tp_hit") return { label: outcome, cls: "ok" };
    if (outcome === "sl_hit") return { label: outcome, cls: "off" };
    return { label: outcome, cls: "muted" };
  }
  function pct(n) {
    if (n == null || !isFinite(n)) return "—";
    return (n * 100).toFixed(1) + "%";
  }
  function renderHistorySummary(s) {
    var box = $("#hi-summary");
    if (!box) return;
    if (!s) {
      box.innerHTML = "";
      return;
    }
    var tile = function (label, value, cls) {
      return (
        '<div class="hi-tile' +
        (cls ? " " + cls : "") +
        '">' +
        '<div class="hi-tile-v">' +
        escHtml(String(value)) +
        "</div>" +
        '<div class="hi-tile-l">' +
        escHtml(label) +
        "</div>" +
        "</div>"
      );
    };
    box.innerHTML =
      '<div class="hi-tiles">' +
      tile("Total", s.total) +
      tile("Wins", s.wins, "ok") +
      tile("Losses", s.losses, "off") +
      tile("Breakeven", s.breakeven) +
      tile("Cancelled", s.cancelled) +
      tile("Expired", s.expired) +
      tile("Open", s.open, "warn") +
      tile("Win rate", pct(s.winRate), "info") +
      tile(
        "Avg R",
        s.avgRealizedR == null ? "—" : Number(s.avgRealizedR).toFixed(2),
      ) +
      tile("Sum R", Number(s.sumRealizedR || 0).toFixed(2)) +
      "</div>";
  }
  function renderHistoryRows(rows) {
    var box = $("#hi-list");
    if (!box) return;
    if (!rows || !rows.length) {
      box.innerHTML =
        '<div class="empty"><div class="ti">No setups match these filters</div></div>';
      return;
    }
    var html = rows
      .map(function (r) {
        var oc = outcomeDisplay(r.outcome, r.realizedR);
        var statusCls =
          r.status === "closed"
            ? oc.cls
            : r.status === "triggered_open"
              ? "warn"
              : r.status === "cancelled" || r.status === "expired"
                ? "off"
                : "info";
        var hold = r.holdMinutes == null ? "—" : r.holdMinutes + " min";
        return (
          '<div class="atrow hi-row hi-click" data-setup-id="' +
          r.id +
          '" style="cursor:pointer">' +
          "<b>#" +
          r.id +
          "</b>" +
          "<span><b>" +
          escHtml(r.symbol) +
          "</b> " +
          escHtml(r.direction || "—") +
          "</span>" +
          '<span class="at-tag ' +
          statusCls +
          '">' +
          escHtml(r.status) +
          (oc.label ? " · " + escHtml(oc.label) : "") +
          "</span>" +
          "<span>entry " +
          fmtNum(r.entry, 4) +
          " · stop " +
          fmtNum(r.stop, 4) +
          " · tgt " +
          fmtNum(r.target, 4) +
          "</span>" +
          "<span>R " +
          fmtNum(r.rr, 2) +
          (r.realizedR != null ? " · realR " + fmtNum(r.realizedR, 2) : "") +
          "</span>" +
          "<span>hold " +
          escHtml(hold) +
          "</span>" +
          "<span>" +
          escHtml(
            r.closedAt
              ? fmtIst(r.closedAt)
              : r.armedAt
                ? fmtIst(r.armedAt)
                : "—",
          ) +
          "</span>" +
          "</div>"
        );
      })
      .join("");
    box.innerHTML = html;
    box.querySelectorAll(".hi-click").forEach(function (el) {
      el.addEventListener("click", function () {
        var id = Number(el.getAttribute("data-setup-id"));
        if (!(id > 0)) return;
        var inp = $("#tl-input");
        if (inp) inp.value = String(id);
        window.location.hash = "#timeline";
        setView("timeline");
        loadTimeline(id);
      });
    });
  }
  function loadHistory() {
    var meta = $("#hi-meta");
    if (meta) meta.textContent = "Loading…";
    var p = new URLSearchParams();
    var sym = ($("#hi-symbol") || {}).value;
    var oc = ($("#hi-outcome") || {}).value;
    var st = ($("#hi-status") || {}).value;
    var df = ($("#hi-from") || {}).value;
    var dt = ($("#hi-to") || {}).value;
    if (sym) p.set("symbol", sym.toUpperCase());
    if (oc) p.set("outcome", oc);
    if (st) p.set("status", st);
    if (df) p.set("dateFrom", df);
    if (dt) p.set("dateTo", dt + "T23:59:59Z");
    p.set("limit", String(HISTORY_PAGE));
    p.set("offset", String(historyOffset));
    fetchJson("/api/setups/history?" + p.toString())
      .then(function (r) {
        var summary = (r && r.summary) || null;
        var rows = (r && r.rows) || [];
        renderHistorySummary(summary);
        renderHistoryRows(rows);
        if (meta) {
          var shown = rows.length;
          var total = summary ? summary.total : shown;
          var endIdx = historyOffset + shown;
          meta.textContent = total
            ? historyOffset + 1 + "–" + endIdx + " of " + total
            : "0 of 0";
        }
      })
      .catch(function () {
        if (meta) meta.textContent = "Error";
      });
  }

  function bindAtlasPanels() {
    var wlBtn = $("#wl-refresh");
    if (wlBtn) wlBtn.addEventListener("click", loadWatchlist);
    var tlBtn = $("#tl-load");
    var tlInp = $("#tl-input");
    if (tlBtn && tlInp) {
      tlBtn.addEventListener("click", function () {
        var n = Number(tlInp.value);
        if (n > 0) loadTimeline(n);
      });
      tlInp.addEventListener("keydown", function (e) {
        if (e.key === "Enter") {
          var n = Number(tlInp.value);
          if (n > 0) loadTimeline(n);
        }
      });
    }
    var rvBtn = $("#rv-apply");
    if (rvBtn) rvBtn.addEventListener("click", loadReviews);
    var rcBtn = $("#tl-rootcause");
    if (rcBtn) {
      rcBtn.addEventListener("click", function () {
        var inp = $("#tl-input");
        var n = inp ? Number(inp.value) : 0;
        if (n > 0) loadRootCause(n);
      });
    }
    var blBtn = $("#bl-apply");
    if (blBtn) blBtn.addEventListener("click", loadBacklog);
    var hiApply = $("#hi-apply");
    if (hiApply)
      hiApply.addEventListener("click", function () {
        historyOffset = 0;
        loadHistory();
      });
    var hiPrev = $("#hi-prev");
    if (hiPrev)
      hiPrev.addEventListener("click", function () {
        historyOffset = Math.max(0, historyOffset - HISTORY_PAGE);
        loadHistory();
      });
    var hiNext = $("#hi-next");
    if (hiNext)
      hiNext.addEventListener("click", function () {
        historyOffset = historyOffset + HISTORY_PAGE;
        loadHistory();
      });
    ["hi-symbol", "hi-outcome", "hi-status", "hi-from", "hi-to"].forEach(
      function (id) {
        var el = $("#" + id);
        if (el)
          el.addEventListener("keydown", function (e) {
            if (e.key === "Enter") {
              historyOffset = 0;
              loadHistory();
            }
          });
      },
    );
  }

  // ── Boot ─────────────────────────────────────────────────────────────
  document.addEventListener("DOMContentLoaded", function () {
    $$(".navitem").forEach(function (el) {
      el.addEventListener("click", function (e) {
        e.preventDefault();
        setView(el.getAttribute("data-view"));
      });
    });
    window.addEventListener("hashchange", function () {
      setView(currentView());
    });
    setView(currentView());
    refreshProcesses();
    bindTdKeyForm();
    bindSpcForm();
    bindAtlasPanels();
    setInterval(function () {
      if (currentView() === "overview") refreshOverview();
      if (currentView() === "config") {
        loadTdKeys();
        loadSpcProfiles();
        loadExecPanel();
      }
      if (currentView() === "watchlist") loadWatchlist();
    }, 4000);
    setInterval(refreshProcesses, 2000);
  });
})();
