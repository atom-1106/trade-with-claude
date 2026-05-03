/**
 * Operator dashboard for the main worker loop. Single static HTML page served
 * from `GET /` of the operator HTTP server. Vanilla JS + fetch against the
 * same-origin /api endpoints.
 *
 * The look-and-feel is intentionally identical to the Critic Triage UI: the
 * theme CSS is sourced verbatim from `src/critic/triage/dashboard.ts` (the
 * head section between the first `<style>` and `</style>`). Only the
 * brand name, filter chips, and help modal differ.
 *
 * Browser script lives in `dashboard.client.js` (sibling). Same escape
 * invariant — no backtick or dollar-brace template markers in the served
 * client script.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const _here = dirname(fileURLToPath(import.meta.url));
const _clientJs = readFileSync(join(_here, "dashboard.client.js"), "utf8");

// Pull the theme CSS from the critic dashboard so visual changes propagate.
const _criticDashTs = readFileSync(
  join(_here, "..", "..", "critic", "triage", "dashboard.ts"),
  "utf8",
);
const _styleStart = _criticDashTs.indexOf("<style>");
const _styleEnd = _criticDashTs.indexOf("</style>", _styleStart);
const _themeCss = _styleStart >= 0 && _styleEnd > _styleStart
  ? _criticDashTs.slice(_styleStart + "<style>".length, _styleEnd)
  : ":root{--bg:#0b0d12;--fg:#eef2f8}body{background:var(--bg);color:var(--fg);font:13px/1.55 system-ui}";

// Small additive ruleset for operator-specific badges (verdict colour cues
// and pipeline gate dots). Kept inline to avoid asset-pipeline coupling.
const _operatorCss = `
  .vbadge{font-size:10px;padding:2px 6px;border-radius:3px;letter-spacing:.4px;
        text-transform:uppercase;font-weight:700;font-family:ui-monospace,Consolas,monospace;
        border:1px solid transparent}
  .vbadge.ok{background:rgba(126,215,165,.14);color:var(--ok);border-color:rgba(126,215,165,.28)}
  .vbadge.warn{background:rgba(255,159,67,.13);color:var(--high);border-color:rgba(255,159,67,.25)}
  .vbadge.crit{background:rgba(255,93,108,.13);color:var(--crit);border-color:rgba(255,93,108,.25)}
  .vbadge.muted{background:var(--panel);color:var(--muted);border-color:var(--line)}
  .vbadge.info{background:rgba(109,193,232,.13);color:var(--info);border-color:rgba(109,193,232,.25)}
  .grade{font-size:10px;padding:2px 6px;border-radius:3px;font-weight:700;
        font-family:ui-monospace,Consolas,monospace;border:1px solid transparent}
  .grade.ok{background:rgba(126,215,165,.18);color:var(--ok);border-color:rgba(126,215,165,.32)}
  .grade.med{background:rgba(255,209,102,.16);color:var(--med);border-color:rgba(255,209,102,.3)}
  .grade.warn{background:rgba(255,159,67,.13);color:var(--high);border-color:rgba(255,159,67,.25)}
  .grade.low{background:var(--panel);color:var(--fg-dim);border-color:var(--line)}
  .pill.ok{border-color:rgba(126,215,165,.28)}
  .pill.ok .dotc{background:var(--ok)}
  .pill.warn{border-color:rgba(255,159,67,.25)}
  .pill.warn .dotc{background:var(--high)}
  .pill.crit{border-color:rgba(255,93,108,.28)}
  .pill.crit .dotc{background:var(--crit)}
  .badge.err{color:var(--crit);border-color:rgba(255,93,108,.25);background:rgba(255,93,108,.07)}
  .badge.ok{color:var(--ok);border-color:rgba(126,215,165,.28);background:rgba(126,215,165,.07)}
  .badge.warn{color:var(--high);border-color:rgba(255,159,67,.25);background:rgba(255,159,67,.07)}
  .badge.crit{color:var(--crit);border-color:rgba(255,93,108,.28);background:rgba(255,93,108,.07)}
  .badge.muted{color:var(--muted);border-color:var(--line);background:var(--panel)}
  .dot-ok,.dot-warn,.dot-crit,.dot-muted{width:8px;height:8px;border-radius:50%;display:inline-block}
  .dot-ok{background:var(--ok)} .dot-warn{background:var(--high)}
  .dot-crit{background:var(--crit)} .dot-muted{background:var(--muted)}
  /* Decision graph */
  .dg-strip{display:flex;flex-wrap:wrap;gap:8px;margin:6px 0 12px}
  .dg-strip .seg{padding:4px 9px;border:1px solid var(--line);border-radius:4px;
    background:var(--panel);font-size:11.5px;font-family:ui-monospace,Consolas,monospace;
    display:inline-flex;align-items:center;gap:6px}
  .dg-strip .seg b{color:var(--fg);font-weight:600}
  .dg-strip .seg .v{color:var(--fg-dim)}
  .dg-timeline{display:flex;flex-direction:column;gap:6px}
  .dg-node{display:grid;grid-template-columns:36px 1fr auto;gap:10px;align-items:flex-start;
    padding:8px 10px;border:1px solid var(--line);border-radius:5px;background:var(--panel)}
  .dg-node.gate{border-left:3px solid var(--info)}
  .dg-node.s-passed{border-color:rgba(126,215,165,.32)}
  .dg-node.s-warned{border-color:rgba(255,209,102,.32)}
  .dg-node.s-gate_blocked{border-color:rgba(255,159,67,.34);background:rgba(255,159,67,.06)}
  .dg-node.s-failed{border-color:rgba(255,93,108,.34);background:rgba(255,93,108,.06)}
  .dg-node.s-skipped{opacity:.55}
  .dg-node.s-synthetic{background:transparent;border-style:dashed}
  .dg-node .num{font-family:ui-monospace,Consolas,monospace;font-size:11px;color:var(--muted);
    text-align:center;padding-top:1px}
  .dg-node .body{display:flex;flex-direction:column;gap:4px;min-width:0}
  .dg-node .ln1{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .dg-node .ln1 .nm{font-weight:600;color:var(--fg)}
  .dg-node .ln1 .ph{font-size:10px;letter-spacing:.4px;text-transform:uppercase;color:var(--muted)}
  .dg-node .reason{font-size:11.5px;color:var(--muted)}
  .dg-node .hi{display:flex;flex-wrap:wrap;gap:4px 8px;font-size:11px;color:var(--fg-dim);
    font-family:ui-monospace,Consolas,monospace}
  .dg-node .hi span b{color:var(--muted);font-weight:500;margin-right:3px}
  .dg-node .right{display:flex;flex-direction:column;align-items:flex-end;gap:4px;
    font-size:10.5px;color:var(--muted);font-family:ui-monospace,Consolas,monospace;white-space:nowrap}
  .dg-gate-log{display:flex;flex-direction:column;gap:4px}
  .dg-gate-log .ln{display:flex;align-items:center;gap:8px;padding:5px 8px;border:1px solid var(--line);
    border-radius:4px;background:var(--panel);font-size:11.5px}
  .dg-gate-log .ln.pass{border-left:3px solid var(--ok)}
  .dg-gate-log .ln.fail{border-left:3px solid var(--high)}
  .dg-score{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px}
  .dg-score .cell{padding:8px 10px;border:1px solid var(--line);border-radius:5px;background:var(--panel)}
  .dg-score .cell .lbl{font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.4px}
  .dg-score .cell .val{font-size:18px;color:var(--fg);font-weight:700;
    font-family:ui-monospace,Consolas,monospace}
`;

const _htmlHead = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Trading Worker — Operator</title>
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>${_themeCss}${_operatorCss}</style>
</head>
<body>
<header>
  <div class="brand">
    <span class="logo">▶</span>
    <span class="name">Trading Worker</span>
    <span class="sub">operator</span>
  </div>
  <div class="stats" id="stats"></div>
  <button class="hbtn" id="help-btn" title="Keyboard shortcuts">
    <span>shortcuts</span><span class="kbd">?</span>
  </button>
  <div class="live" id="live"><span class="dot"></span><span id="live-label">connecting…</span></div>
</header>
<main>
  <div class="col left">
    <div class="filterbar">
      <div class="searchwrap">
        <span class="ico">⌕</span>
        <input id="f-q" placeholder="Search symbol…" autocomplete="off" />
        <span class="sk">/</span>
      </div>
      <div class="chips">
        <span class="chip">
          <select id="f-verdict">
            <option value="">all verdicts</option>
            <option value="TRADE">TRADE</option>
            <option value="NO_TRADE">NO_TRADE</option>
            <option value="gate_blocked">gate_blocked</option>
            <option value="aborted">aborted</option>
            <option value="error">error</option>
            <option value="skipped_no_new_data">skipped (no data)</option>
            <option value="skipped_locked">skipped (locked)</option>
          </select>
        </span>
        <span class="chip">
          <select id="f-grade">
            <option value="">any grade</option>
            <option value="A+">A+</option>
            <option value="A">A</option>
            <option value="B">B</option>
            <option value="C">C</option>
          </select>
        </span>
        <span class="chip">
          <select id="f-htfBias">
            <option value="">any HTF bias</option>
            <option value="bullish">bullish</option>
            <option value="bearish">bearish</option>
            <option value="neutral">neutral</option>
            <option value="conflicting">conflicting</option>
          </select>
        </span>
        <span class="chip-clear" id="f-clear">clear</span>
      </div>
    </div>
    <div class="listmeta">
      <span id="list-count">—</span>
      <span class="density">
        <button data-d="cozy" class="on">cozy</button>
        <button data-d="compact">compact</button>
      </span>
    </div>
    <div id="list"></div>
  </div>
  <div class="col right">
    <div id="detail" class="empty">
      <div class="ico">◎</div>
      <div class="ti">No symbol selected</div>
      <div class="hint">Pick a symbol on the left, or press <code class="kbd">j</code>/<code class="kbd">k</code> to navigate.</div>
    </div>
  </div>
</main>

<div id="toasts"></div>

<div class="modal-bg" id="help-bg">
  <div class="modal">
    <h3>Keyboard shortcuts</h3>
    <div class="gridkbd">
      <div class="k"><code>j</code> <code>k</code></div><span>next / previous symbol</span>
      <div class="k"><code>/</code></div><span>focus search</span>
      <div class="k"><code>p</code></div><span>pause scheduler</span>
      <div class="k"><code>r</code></div><span>resume scheduler</span>
      <div class="k"><code>t</code></div><span>force tick on selected symbol</span>
      <div class="k"><code>b</code></div><span>backfill selected symbol (Shift+b = force)</span>
      <div class="k"><code>1</code> – <code>5</code></div><span>switch detail tab</span>
      <div class="k"><code>Esc</code></div><span>close modal / blur input</span>
      <div class="k"><code>?</code></div><span>this help</span>
    </div>
  </div>
</div>

`;

const _htmlTail = `</body>
</html>`;

export const OPERATOR_DASHBOARD_HTML =
  _htmlHead + "<script>\n" + _clientJs + "\n</script>\n" + _htmlTail;
