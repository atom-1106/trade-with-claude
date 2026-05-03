/**
 * Inline triage dashboard. Single static HTML page served from `GET /`.
 * Uses vanilla JS + fetch against the same-origin /api endpoints. No build
 * step, no framework.
 *
 * The browser script lives in `dashboard.client.js` (sibling) and is
 * inlined at module load. This avoids the previous `String.raw` + nested
 * template-literal escaping that produced invalid JS in the served page
 * (browsers can't parse `\`` or `\${` outside of a string).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const _here = dirname(fileURLToPath(import.meta.url));
const _clientJs = readFileSync(join(_here, "dashboard.client.js"), "utf8");

const _htmlHead = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Critic Triage</title>
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  :root {
    --bg:#0b0d12; --bg-2:#0f1218; --panel:#151a23; --panel-2:#1a212d;
    --line:#232a37; --line-2:#2d3543; --fg:#eef2f8; --fg-dim:#cdd5e1;
    --muted:#8a93a4; --muted-2:#5a6273;
    --accent:#7ab7ff; --accent-2:#5e9aff; --accent-glow:rgba(122,183,255,.18);
    --crit:#ff5d6c; --high:#ff9f43; --med:#ffd166;
    --low:#9ad9b3; --info:#6dc1e8; --ok:#7ed7a5;
    --shadow-1:0 1px 2px rgba(0,0,0,.4),0 0 0 1px rgba(255,255,255,.02) inset;
    --shadow-2:0 8px 24px -8px rgba(0,0,0,.6),0 0 0 1px var(--line-2);
    --r-sm:4px; --r-md:6px; --r-lg:10px;
  }
  *{box-sizing:border-box}
  html,body{height:100%}
  body{margin:0;font:13px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
       background:radial-gradient(ellipse at top,#11151d 0%,var(--bg) 60%);color:var(--fg);
       -webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
  ::selection{background:var(--accent-glow);color:var(--fg)}

  /* Header */
  header{padding:10px 18px;border-bottom:1px solid var(--line);display:grid;
         grid-template-columns:auto 1fr auto auto;gap:18px;align-items:center;
         background:linear-gradient(180deg,#13171f 0%,#10141b 100%)}
  .brand{display:flex;align-items:center;gap:9px;font-weight:600;letter-spacing:.2px}
  .brand .logo{width:22px;height:22px;border-radius:6px;
       background:linear-gradient(135deg,var(--accent) 0%,#9d7aff 100%);
       display:inline-flex;align-items:center;justify-content:center;font-size:13px;
       box-shadow:0 0 14px var(--accent-glow)}
  .brand .name{font-size:13px}
  .brand .sub{font-size:10px;color:var(--muted);margin-left:4px;
       padding:2px 6px;border-radius:4px;background:var(--panel);border:1px solid var(--line)}

  .stats{display:flex;gap:8px;align-items:center;flex-wrap:wrap;color:var(--muted);font-size:12px}
  .pill{padding:3px 9px;border-radius:999px;background:var(--panel);border:1px solid var(--line);
        font-size:11px;color:var(--fg-dim);white-space:nowrap;display:inline-flex;align-items:center;gap:5px}
  .pill b{color:var(--fg);font-weight:600}
  .pill .dotc{width:6px;height:6px;border-radius:50%}
  .pill.crit .dotc{background:var(--crit)} .pill.high .dotc{background:var(--high)}
  .pill.med .dotc{background:var(--med)} .pill.low .dotc{background:var(--low)}
  .pill.info .dotc{background:var(--info)}

  .sevbar{display:flex;height:6px;width:160px;border-radius:3px;overflow:hidden;
          background:var(--panel);border:1px solid var(--line)}
  .sevbar i{display:block;height:100%}
  .sevbar i.crit{background:var(--crit)} .sevbar i.high{background:var(--high)}
  .sevbar i.med{background:var(--med)} .sevbar i.low{background:var(--low)}
  .sevbar i.info{background:var(--info)}

  .live{display:inline-flex;align-items:center;gap:6px;color:var(--muted);font-size:11px;
        padding:4px 9px;border-radius:999px;background:var(--panel);border:1px solid var(--line)}
  .live .dot{width:7px;height:7px;border-radius:50%;background:#555;transition:.2s}
  .live.on .dot{background:var(--ok);box-shadow:0 0 8px var(--ok),0 0 0 3px rgba(126,215,165,.12);
        animation:pulse 2.4s ease-in-out infinite}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.55}}

  .hbtn{background:transparent;border:1px solid var(--line);color:var(--fg-dim);
        padding:5px 10px;border-radius:6px;font-size:11px;cursor:pointer;
        display:inline-flex;align-items:center;gap:6px;transition:.15s}
  .hbtn:hover{background:var(--panel);border-color:var(--line-2);color:var(--fg)}
  .hbtn .kbd{font:10px ui-monospace,Consolas,monospace;color:var(--muted);
        padding:1px 5px;border-radius:3px;background:var(--bg-2);border:1px solid var(--line)}

  /* Layout */
  main{display:grid;grid-template-columns:minmax(380px,1fr) minmax(560px,1.5fr);
       gap:0;height:calc(100vh - 50px)}
  .col{overflow:auto;scrollbar-width:thin;scrollbar-color:#2d3543 transparent}
  .col::-webkit-scrollbar{width:8px;height:8px}
  .col::-webkit-scrollbar-thumb{background:#2d3543;border-radius:4px}
  .col::-webkit-scrollbar-thumb:hover{background:#3a4252}
  .col.left{border-right:1px solid var(--line);background:var(--bg-2)}

  /* Filters */
  .filterbar{display:flex;flex-direction:column;gap:8px;padding:10px 14px;
        border-bottom:1px solid var(--line);background:#10141b;
        position:sticky;top:0;z-index:2;backdrop-filter:blur(8px)}
  .searchwrap{position:relative;display:flex;align-items:center;gap:6px}
  .searchwrap .ico{position:absolute;left:9px;color:var(--muted);font-size:12px;pointer-events:none}
  .searchwrap input{flex:1;background:var(--panel);color:var(--fg);
        border:1px solid var(--line);border-radius:6px;
        padding:6px 30px 6px 28px;font-size:12px;transition:.15s}
  .searchwrap input:focus{outline:none;border-color:var(--accent);
        box-shadow:0 0 0 3px var(--accent-glow)}
  .searchwrap .sk{position:absolute;right:8px;font:10px ui-monospace,Consolas,monospace;
        color:var(--muted);padding:1px 5px;border:1px solid var(--line);border-radius:3px;
        background:var(--bg-2)}
  .chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
  .chip{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--fg-dim);
        background:var(--panel);border:1px solid var(--line);border-radius:999px;padding:3px 4px 3px 9px}
  .chip select{background:transparent;border:0;color:var(--fg-dim);font-size:11px;
        outline:none;cursor:pointer;padding:0 14px 0 0;
        appearance:none;-webkit-appearance:none;
        background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),
                         linear-gradient(135deg,var(--muted) 50%,transparent 50%);
        background-position:right 6px center,right 3px center;
        background-size:3px 3px,3px 3px;background-repeat:no-repeat}
  .chip select option{background:var(--panel);color:var(--fg)}
  .chip input{background:transparent;border:0;color:var(--fg-dim);font-size:11px;
        outline:none;width:90px;padding:0}
  .chip input::placeholder{color:var(--muted)}
  .chip-clear{font-size:10px;color:var(--muted);cursor:pointer;padding:3px 8px;border-radius:4px}
  .chip-clear:hover{color:var(--fg);background:var(--panel)}

  .listmeta{padding:6px 14px;color:var(--muted);font-size:11px;border-bottom:1px solid var(--line);
        display:flex;justify-content:space-between;align-items:center;background:var(--bg-2)}
  .density{display:inline-flex;border:1px solid var(--line);border-radius:5px;overflow:hidden}
  .density button{background:transparent;border:0;color:var(--muted);padding:2px 8px;
        font-size:10px;cursor:pointer;font-weight:500}
  .density button.on{background:var(--panel);color:var(--fg)}

  /* Rows */
  #list .row{position:relative;padding:11px 14px 11px 18px;border-bottom:1px solid var(--line);
        cursor:pointer;display:grid;grid-template-columns:1fr auto;gap:8px;
        transition:background .12s}
  body.compact #list .row{padding:7px 14px 7px 18px}
  #list .row::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;
        background:transparent;transition:.15s}
  #list .row.critical::before{background:var(--crit)}
  #list .row.high::before{background:var(--high)}
  #list .row.medium::before{background:var(--med)}
  #list .row.low::before{background:var(--low)}
  #list .row.info::before{background:var(--info)}
  #list .row:hover{background:#181d27}
  #list .row.active{background:#1c2230;box-shadow:inset 2px 0 0 var(--accent)}
  #list .row.active::before{width:4px}
  .row .top{display:flex;align-items:center;gap:8px;min-width:0}
  .row .title{font-weight:500;color:var(--fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
        flex:1;min-width:0}
  .row .meta{color:var(--muted);font-size:11px;margin-top:3px;display:flex;gap:6px;
        flex-wrap:wrap;align-items:center}
  .row .right{text-align:right;color:var(--muted);font-size:11px;white-space:nowrap;
        display:flex;flex-direction:column;align-items:flex-end;gap:3px}
  .row .occ{font-size:10px;color:var(--med);font-weight:600}

  .sev{font-size:9.5px;padding:2px 6px;border-radius:3px;letter-spacing:.5px;
       text-transform:uppercase;font-weight:700;font-family:ui-monospace,Consolas,monospace;
       border:1px solid transparent}
  .sev.critical{background:rgba(255,93,108,.13);color:var(--crit);border-color:rgba(255,93,108,.25)}
  .sev.high{background:rgba(255,159,67,.13);color:var(--high);border-color:rgba(255,159,67,.25)}
  .sev.medium{background:rgba(255,209,102,.13);color:var(--med);border-color:rgba(255,209,102,.25)}
  .sev.low{background:rgba(154,217,179,.13);color:var(--low);border-color:rgba(154,217,179,.25)}
  .sev.info{background:rgba(109,193,232,.13);color:var(--info);border-color:rgba(109,193,232,.25)}
  .badge{font-size:10px;color:var(--fg-dim);background:var(--panel);border:1px solid var(--line);
        padding:1px 6px;border-radius:3px;font-family:ui-monospace,Consolas,monospace}
  .badge.layer{color:var(--accent);border-color:rgba(122,183,255,.25);
        background:rgba(122,183,255,.07)}

  /* Skeleton loaders */
  .sk-row{padding:11px 14px 11px 18px;border-bottom:1px solid var(--line)}
  .sk-line{height:12px;background:linear-gradient(90deg,var(--panel) 0%,var(--panel-2) 50%,var(--panel) 100%);
        background-size:200% 100%;animation:shimmer 1.4s infinite linear;border-radius:4px;margin:4px 0}
  .sk-line.s{width:38%} .sk-line.m{width:62%} .sk-line.l{width:84%}
  @keyframes shimmer{0%{background-position:100% 0}100%{background-position:-100% 0}}

  /* Empty state */
  .empty{padding:60px 32px;text-align:center;color:var(--muted)}
  .empty .ico{font-size:36px;margin-bottom:14px;opacity:.55}
  .empty .ti{font-size:14px;color:var(--fg-dim);margin-bottom:4px}
  .empty .hint{font-size:12px;line-height:1.7}

  /* Detail */
  .detail{padding:18px 22px 60px}
  .detail .head{margin-bottom:16px}
  .detail h2{margin:0 0 8px 0;font-size:18px;font-weight:600;line-height:1.35;color:var(--fg)}
  .detail .sub{color:var(--muted);font-size:12px;display:flex;flex-wrap:wrap;gap:10px;
        align-items:center}
  .detail .sub .copy{cursor:pointer;color:var(--accent);font-size:11px}
  .detail .sub .copy:hover{text-decoration:underline}
  .detail .sub .dot{color:var(--muted-2)}

  .tabs{display:flex;gap:0;border-bottom:1px solid var(--line);margin:14px 0 0;
        position:sticky;top:0;background:var(--bg);z-index:1}
  .tab{padding:9px 14px;cursor:pointer;font-size:12px;color:var(--muted);font-weight:500;
        border-bottom:2px solid transparent;transition:.15s;display:inline-flex;align-items:center;gap:6px}
  .tab:hover{color:var(--fg-dim)}
  .tab.on{color:var(--fg);border-bottom-color:var(--accent)}
  .tab .n{font-size:10px;background:var(--panel);border:1px solid var(--line);
        padding:0 5px;border-radius:8px;color:var(--muted);font-weight:600}
  .tab.on .n{color:var(--accent);border-color:rgba(122,183,255,.3);
        background:rgba(122,183,255,.08)}
  .tabpanel{display:none;animation:fade .18s ease}
  .tabpanel.on{display:block}
  @keyframes fade{from{opacity:0;transform:translateY(2px)}to{opacity:1;transform:none}}

  .detail section{margin:14px 0;padding:14px 16px;background:var(--panel);
        border:1px solid var(--line);border-radius:var(--r-lg);box-shadow:var(--shadow-1)}
  .detail section h3{margin:0 0 10px 0;font-size:11px;color:var(--accent);
        font-weight:700;text-transform:uppercase;letter-spacing:.7px;
        display:flex;align-items:center;gap:6px}
  .detail section h3 .acc{flex:1;height:1px;background:linear-gradient(90deg,
        rgba(122,183,255,.18) 0%,transparent 100%)}
  .detail .kv{display:grid;grid-template-columns:160px 1fr;gap:6px 14px;font-size:12.5px}
  .detail .kv b{color:var(--muted);font-weight:500}

  .narrative{font-size:14px;line-height:1.65;color:var(--fg)}
  .risk{margin-top:10px;padding:10px 12px;background:rgba(255,159,67,.07);
        border-left:3px solid var(--high);border-radius:0 var(--r-md) var(--r-md) 0;
        font-size:12.5px;color:var(--high)}
  ul.fixes{margin:10px 0 0;padding-left:18px;font-size:12.5px;color:var(--fg-dim)}
  ul.fixes li{margin:4px 0}

  pre,code.kbd{background:#0a0d12;border:1px solid var(--line);
        font-family:ui-monospace,Consolas,monospace;color:#cfd6e0}
  pre{padding:10px;border-radius:var(--r-md);overflow:auto;font-size:11.5px;line-height:1.5}
  code.kbd{padding:1px 6px;border-radius:3px;font-size:11px;color:var(--accent)}

  .actionsbar{position:sticky;bottom:0;background:linear-gradient(180deg,
        rgba(11,13,18,0) 0%,var(--bg) 30%);padding:14px 0 0;display:flex;gap:8px;
        margin-top:16px;border-top:1px solid var(--line)}
  button{background:var(--accent);color:#08111a;border:0;padding:7px 13px;
        border-radius:var(--r-md);font-size:12px;font-weight:600;cursor:pointer;
        transition:.12s;display:inline-flex;align-items:center;gap:6px}
  button:hover{background:var(--accent-2)}
  button.secondary{background:var(--panel);color:var(--fg);border:1px solid var(--line)}
  button.secondary:hover{background:var(--panel-2);border-color:var(--line-2)}
  button .kbd{font:10px ui-monospace,Consolas,monospace;background:rgba(0,0,0,.2);
        padding:1px 5px;border-radius:3px;opacity:.8}

  .chain .item{padding:8px 10px;border-radius:var(--r-md);background:var(--bg-2);
        margin:6px 0;border:1px solid var(--line);display:flex;align-items:center;gap:8px;
        font-size:12.5px}
  .chain .item .arrow{color:var(--muted)}
  .chain a{color:var(--accent);text-decoration:none;cursor:pointer;font-weight:500}
  .chain a:hover{text-decoration:underline}

  /* Chart */
  .chartwrap{position:relative;background:#0a0d12;border:1px solid var(--line);
        border-radius:var(--r-md);padding:8px}
  .chart{width:100%;height:220px;display:block}
  .chart .axis{stroke:#3a4150;stroke-width:1}
  .chart .grid{stroke:#1d222c;stroke-width:1;stroke-dasharray:2 3}
  .chart .area{fill:url(#area-grad);opacity:.55}
  .chart .line{fill:none;stroke:var(--accent);stroke-width:1.6}
  .chart .pt{fill:var(--accent);stroke:var(--bg);stroke-width:1.5}
  .chart .pt.cur{fill:var(--med)}
  .chart .pt.best{fill:var(--low)}
  .chart .lbl{fill:var(--muted);font:10px ui-monospace,Consolas,monospace}
  .chart .axlbl{fill:var(--muted-2);font:9.5px ui-monospace,Consolas,monospace;
        text-transform:uppercase;letter-spacing:.5px}
  .chart .crosshair{stroke:var(--accent);stroke-width:1;stroke-dasharray:3 3;opacity:0}
  .chartwrap.hover .crosshair{opacity:.5}
  .chart-legend{display:flex;gap:14px;font-size:11px;color:var(--muted);
        margin-top:8px;flex-wrap:wrap;align-items:center}
  .chart-legend .lk{display:inline-flex;align-items:center;gap:5px}
  .chart-legend .lk i{width:8px;height:8px;border-radius:50%;display:inline-block}
  .chart-legend .lk i.cur{background:var(--med)}
  .chart-legend .lk i.best{background:var(--low)}
  .chart-legend .lk i.line{width:14px;height:2px;border-radius:0;background:var(--accent)}

  /* Toasts */
  #toasts{position:fixed;bottom:18px;right:18px;display:flex;flex-direction:column;gap:8px;
        z-index:50;pointer-events:none}
  .toast{background:var(--panel);border:1px solid var(--line-2);border-radius:8px;
        padding:9px 13px;font-size:12.5px;color:var(--fg);box-shadow:var(--shadow-2);
        min-width:240px;max-width:380px;display:flex;align-items:center;gap:10px;
        animation:slidein .25s ease;pointer-events:auto}
  .toast.ok{border-left:3px solid var(--ok)}
  .toast.err{border-left:3px solid var(--crit)}
  .toast.info{border-left:3px solid var(--accent)}
  .toast .ico{font-size:14px}
  .toast.fade{animation:slideout .25s ease forwards}
  @keyframes slidein{from{transform:translateX(20px);opacity:0}to{transform:none;opacity:1}}
  @keyframes slideout{from{transform:none;opacity:1}to{transform:translateX(20px);opacity:0}}

  /* Help modal */
  .modal-bg{position:fixed;inset:0;background:rgba(5,7,11,.75);backdrop-filter:blur(4px);
        display:none;align-items:center;justify-content:center;z-index:60}
  .modal-bg.on{display:flex;animation:fade .18s ease}
  .modal{background:var(--panel);border:1px solid var(--line-2);border-radius:var(--r-lg);
        padding:22px 26px;min-width:380px;box-shadow:var(--shadow-2)}
  .modal h3{margin:0 0 14px;font-size:14px;color:var(--fg)}
  .modal .gridkbd{display:grid;grid-template-columns:auto 1fr;gap:8px 16px;font-size:12.5px;
        color:var(--fg-dim)}
  .modal .gridkbd .k{display:flex;gap:4px}
  .modal .gridkbd code{font:11px ui-monospace,Consolas,monospace;background:var(--bg-2);
        border:1px solid var(--line);padding:2px 7px;border-radius:4px;color:var(--fg)}

  @media (max-width:880px){
    main{grid-template-columns:1fr}
    body.detail-open .col.left{display:none}
  }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span class="logo">⚡</span>
    <span class="name">Critic Triage</span>
    <span class="sub">v1</span>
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
        <input id="f-q" placeholder="Search title, rule, category…" autocomplete="off" />
        <span class="sk">/</span>
      </div>
      <div class="chips">
        <span class="chip">
          <select id="f-status">
            <option value="open" selected>open</option>
            <option value="wontfix">won't fix</option>
            <option value="resolved">resolved</option>
            <option value="all">all status</option>
          </select>
        </span>
        <span class="chip">
          <select id="f-sev">
            <option value="low" selected>≥ low</option>
            <option value="medium">≥ medium</option>
            <option value="high">≥ high</option>
            <option value="critical">critical only</option>
          </select>
        </span>
        <span class="chip">
          <select id="f-layer">
            <option value="">all layers</option>
            <option value="A">A · invariants</option>
            <option value="B">B · drift</option>
            <option value="C">C · counterfactual</option>
            <option value="enricher">enricher</option>
          </select>
        </span>
        <span class="chip"><input id="f-cat" placeholder="category" /></span>
        <span class="chip"><input id="f-rule" placeholder="ruleId" /></span>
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
      <div class="ti">No finding selected</div>
      <div class="hint">Select an item on the left, or press <code class="kbd">j</code>/<code class="kbd">k</code> to navigate.</div>
    </div>
  </div>
</main>

<div id="toasts"></div>

<div class="modal-bg" id="help-modal">
  <div class="modal">
    <h3>Keyboard shortcuts</h3>
    <div class="gridkbd">
      <div class="k"><code>j</code> <code>k</code></div><span>next / previous finding</span>
      <div class="k"><code>Enter</code></div><span>open finding</span>
      <div class="k"><code>/</code></div><span>focus search</span>
      <div class="k"><code>w</code></div><span>won't-fix (30d)</span>
      <div class="k"><code>r</code></div><span>resolve</span>
      <div class="k"><code>Shift</code> <code>R</code></div><span>re-open</span>
      <div class="k"><code>1</code> – <code>4</code></div><span>switch detail tab</span>
      <div class="k"><code>g</code> <code>g</code></div><span>jump to top</span>
      <div class="k"><code>Esc</code></div><span>clear search / close modal</span>
      <div class="k"><code>?</code></div><span>this help</span>
    </div>
  </div>
</div>
`;

const _htmlTail = `</body>
</html>`;

export const TRIAGE_DASHBOARD_HTML =
  _htmlHead + "<script>\n" + _clientJs + "\n</script>\n" + _htmlTail;
