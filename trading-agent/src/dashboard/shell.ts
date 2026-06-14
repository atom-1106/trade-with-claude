/**
 * Main dashboard shell — top bar + left sidebar + iframe-hosted panels for
 * the Critic Triage and Trading Worker Operator subsystems.
 *
 * Theme CSS is sourced verbatim from `src/critic/triage/dashboard.ts` so the
 * shell, critic, and operator UIs share an identical visual language.
 *
 * Browser script lives in `shell.client.js` (sibling). Same escape invariant
 * as the operator dashboard — no backtick or dollar-brace template markers
 * in the served client script.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const _here = dirname(fileURLToPath(import.meta.url));
const _clientJs = readFileSync(join(_here, "shell.client.js"), "utf8");

const _criticDashTs = readFileSync(
  join(_here, "..", "critic", "triage", "dashboard.ts"),
  "utf8",
);
const _styleStart = _criticDashTs.indexOf("<style>");
const _styleEnd = _criticDashTs.indexOf("</style>", _styleStart);
const _themeCss = _styleStart >= 0 && _styleEnd > _styleStart
  ? _criticDashTs.slice(_styleStart + "<style>".length, _styleEnd)
  : ":root{--bg:#0b0d12;--fg:#eef2f8}body{background:var(--bg);color:var(--fg);font:13px/1.55 system-ui}";

// Shell-specific layout: full-bleed top bar, fixed left rail, content area
// fills the rest. Reuses critic/operator tokens (--bg, --panel, --line,
// --accent, --muted, --ok, --high, --crit, --med, --info).
const _shellCss = `
  body{display:flex;flex-direction:column;height:100vh;overflow:hidden}
  body > header{flex:0 0 auto}
  /* Theme-matched scrollbars (WebKit + Firefox). Applied globally so every
     scrollable region in the shell — rail, .ovwrap, .cfgwrap, .view > .atwrap,
     modals, code blocks, etc. — picks up the dark palette instead of the
     OS default. Track uses --panel, thumb uses --line darkened, hover uses
     --accent. Firefox uses scrollbar-width/-color (no pseudo-elements). */
  *{scrollbar-width:thin;scrollbar-color:#2b3140 transparent}
  *::-webkit-scrollbar{width:10px;height:10px;background:transparent}
  *::-webkit-scrollbar-track{background:transparent}
  *::-webkit-scrollbar-thumb{background:#2b3140;border-radius:6px;
        border:2px solid transparent;background-clip:padding-box}
  *::-webkit-scrollbar-thumb:hover{background:#3a4254;background-clip:padding-box;
        border:2px solid transparent}
  *::-webkit-scrollbar-thumb:active{background:var(--accent);background-clip:padding-box;
        border:2px solid transparent}
  *::-webkit-scrollbar-corner{background:transparent}
  .shell{flex:1 1 auto;display:flex;min-height:0}
  .rail{flex:0 0 220px;background:var(--panel);border-right:1px solid var(--line);
        display:flex;flex-direction:column;overflow:hidden}
  .rail .ghdr{padding:14px 18px 8px;font-size:10px;letter-spacing:1.4px;
        text-transform:uppercase;color:var(--muted);font-weight:600}
  .rail nav{flex:1 1 auto;overflow:auto}
  .navitem{display:flex;align-items:center;gap:10px;padding:10px 18px;
        cursor:pointer;color:var(--fg-dim);border-left:3px solid transparent;
        text-decoration:none;font-size:13px;line-height:1.2}
  .navitem:hover{background:var(--bg);color:var(--fg)}
  .navitem.on{background:var(--bg);color:var(--fg);border-left-color:var(--accent)}
  .navitem .nico{font-size:14px;width:18px;text-align:center;color:var(--muted)}
  .navitem.on .nico{color:var(--accent)}
  .navitem .nlbl{flex:1 1 auto}
  .navitem .nbadge{font-size:10px;padding:1px 6px;border-radius:8px;
        background:var(--bg);color:var(--muted);border:1px solid var(--line)}
  .rail .footer{padding:10px 18px;border-top:1px solid var(--line);
        font-size:11px;color:var(--muted);display:flex;justify-content:space-between;gap:8px}
  .crumb{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--muted)}
  .crumb b{color:var(--fg);font-weight:600}
  .crumb .sep{color:var(--line)}
  .content{flex:1 1 auto;display:flex;flex-direction:column;min-width:0;background:var(--bg)}
  .view{display:none;flex:1 1 auto;min-height:0;overflow:hidden}
  .view.on{display:flex;flex-direction:column}
  .view iframe{flex:1 1 auto;border:0;width:100%;height:100%;background:var(--bg)}
  .ovwrap{flex:1 1 auto;overflow:auto;padding:18px 22px}
  .ovgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;margin-bottom:22px}
  @media (max-width:1100px){.ovgrid{grid-template-columns:1fr}}
  .ovcard{background:var(--panel);border:1px solid var(--line);border-radius:6px;
        padding:14px 16px;display:flex;flex-direction:column;min-height:0}
  .ovcard .h{display:flex;align-items:center;gap:10px;margin-bottom:10px}
  .ovcard .h .ico{width:26px;height:26px;border-radius:5px;background:var(--bg);
        display:inline-flex;align-items:center;justify-content:center;
        border:1px solid var(--line);color:var(--accent);font-size:14px}
  .ovcard .h .ti{font-size:14px;font-weight:600;color:var(--fg);flex:1 1 auto}
  .ovcard .h a{font-size:11px;color:var(--accent);text-decoration:none;
        text-transform:uppercase;letter-spacing:.6px}
  .ovcard .h a:hover{text-decoration:underline}
  .kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-bottom:12px}
  @media (max-width:900px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}
  .kpi{background:var(--bg);border:1px solid var(--line);border-radius:5px;
        padding:9px 11px;display:flex;flex-direction:column;gap:2px}
  .kpi .kt{font-size:9px;text-transform:uppercase;letter-spacing:1px;color:var(--muted)}
  .kpi .kv{font-size:18px;font-weight:700;color:var(--fg);font-family:ui-monospace,Consolas,monospace}
  .kpi .ks{font-size:10px;color:var(--muted)}
  .kpi.ok .kv{color:var(--ok)} .kpi.warn .kv{color:var(--high)}
  .kpi.crit .kv{color:var(--crit)} .kpi.med .kv{color:var(--med)}
  .kpi.muted .kv{color:var(--muted)} .kpi.err .kv{color:var(--crit)}
  .ovcard .lst{display:flex;flex-direction:column;gap:1px;
        background:var(--line);border-radius:4px;overflow:hidden}
  .srow{display:flex;align-items:center;justify-content:space-between;gap:10px;
        padding:7px 10px;background:var(--panel);font-size:12px;color:var(--fg-dim)}
  .srow:hover{background:var(--bg)}
  .srow .sleft{display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 auto}
  .srow .sleft b{color:var(--fg);font-weight:600;font-family:ui-monospace,Consolas,monospace}
  .srow .sright{font-size:11px;color:var(--muted);white-space:nowrap}
  .empty{padding:18px;text-align:center;color:var(--muted);font-size:12px;background:var(--panel);border-radius:4px}
  .empty .ti{font-weight:600;color:var(--fg-dim);margin-bottom:2px}
  .vbadge{font-size:10px;padding:1px 6px;border-radius:3px;letter-spacing:.4px;
        text-transform:uppercase;font-weight:700;font-family:ui-monospace,Consolas,monospace;
        border:1px solid transparent}
  .vbadge.ok{background:rgba(126,215,165,.14);color:var(--ok);border-color:rgba(126,215,165,.28)}
  .vbadge.warn{background:rgba(255,159,67,.13);color:var(--high);border-color:rgba(255,159,67,.25)}
  .vbadge.crit{background:rgba(255,93,108,.13);color:var(--crit);border-color:rgba(255,93,108,.25)}
  .vbadge.muted{background:var(--bg);color:var(--muted);border-color:var(--line)}
  .grade{font-size:10px;padding:1px 6px;border-radius:3px;font-weight:700;
        font-family:ui-monospace,Consolas,monospace;border:1px solid transparent}
  .grade.ok{background:rgba(126,215,165,.18);color:var(--ok);border-color:rgba(126,215,165,.32)}
  .grade.med{background:rgba(255,209,102,.16);color:var(--med);border-color:rgba(255,209,102,.3)}
  .dot-ok,.dot-warn,.dot-crit,.dot-muted{width:8px;height:8px;border-radius:50%;display:inline-block;flex:0 0 auto}
  .dot-ok{background:var(--ok)} .dot-warn{background:var(--high)}
  .dot-crit{background:var(--crit)} .dot-muted{background:var(--muted)}
  .srow .sev{font-size:10px;padding:1px 6px;border-radius:3px;letter-spacing:.4px;
        text-transform:uppercase;font-weight:700;font-family:ui-monospace,Consolas,monospace;
        border:1px solid transparent}
  .srow .sev.critical{background:rgba(255,93,108,.13);color:var(--crit);border-color:rgba(255,93,108,.25)}
  .srow .sev.high{background:rgba(255,159,67,.13);color:var(--high);border-color:rgba(255,159,67,.25)}
  .srow .sev.medium{background:rgba(255,209,102,.13);color:var(--med);border-color:rgba(255,209,102,.25)}
  .srow .sev.low{background:rgba(109,193,232,.10);color:var(--info);border-color:rgba(109,193,232,.22)}
  .srow .sev.info{background:var(--bg);color:var(--muted);border-color:var(--line)}
  .ov-hero{background:var(--panel);border:1px solid var(--line);border-radius:6px;
        padding:18px 22px;margin-bottom:18px;display:flex;align-items:center;gap:18px}
  .ov-hero .hi{font-size:32px;color:var(--accent);width:54px;height:54px;
        border-radius:8px;background:var(--bg);border:1px solid var(--line);
        display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto}
  .ov-hero .ht{flex:1 1 auto}
  .ov-hero .ht h1{font-size:18px;font-weight:600;margin:0 0 4px;color:var(--fg)}
  .ov-hero .ht p{font-size:12px;color:var(--muted);margin:0}
  .ov-hero .ha{display:flex;gap:8px}
  .ov-hero .ha a{font-size:11px;text-transform:uppercase;letter-spacing:.6px;
        text-decoration:none;color:var(--accent);padding:6px 12px;border:1px solid var(--line);
        border-radius:4px;background:var(--bg)}
  .ov-hero .ha a:hover{border-color:var(--accent)}

  /* ---- Config tab ---- */
  .cfgwrap{flex:1 1 auto;overflow:auto;padding:18px 22px;display:flex;flex-direction:column;gap:14px}
  .cfgbar{display:flex;align-items:center;gap:12px;background:var(--panel);border:1px solid var(--line);
        border-radius:6px;padding:10px 14px;flex-wrap:wrap}
  .cfgbar .ti{font-size:13px;color:var(--fg);font-weight:600;flex:1 1 auto}
  .cfgbar .meta{font-size:11px;color:var(--muted);font-family:ui-monospace,Consolas,monospace}
  .cfgbar .meta b{color:var(--fg-dim);font-weight:600}
  .cfgbar .legend{display:flex;gap:10px;font-size:10px;text-transform:uppercase;letter-spacing:.6px;color:var(--muted)}
  .cfgbar .legend span{display:inline-flex;align-items:center;gap:4px}
  .cfgbar .legend i{display:inline-block;width:8px;height:8px;border-radius:2px}
  .cfg-warn{background:rgba(255,209,102,.07);border:1px solid rgba(255,209,102,.25);border-radius:6px;
        padding:10px 14px;font-size:12px;color:var(--med);display:flex;gap:10px;align-items:flex-start}
  .cfg-warn b{color:var(--med);font-weight:600}
  .cfggroup{background:var(--panel);border:1px solid var(--line);border-radius:6px;overflow:hidden;flex-shrink:0}
  .cfggroup > .ghd{display:flex;align-items:center;gap:10px;padding:10px 14px;background:var(--bg);
        border-bottom:1px solid var(--line);cursor:pointer;user-select:none}
  .cfggroup > .ghd .gtitle{font-size:13px;color:var(--fg);font-weight:600;flex:1 1 auto}
  .cfggroup > .ghd .gcount{font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.6px;
        font-family:ui-monospace,Consolas,monospace}
  .cfggroup > .ghd .gchev{color:var(--muted);font-size:11px;width:14px;text-align:center;transition:transform .15s}
  .cfggroup.collapsed > .ghd .gchev{transform:rotate(-90deg)}
  .cfggroup.collapsed > .gbody{display:none}
  .gbody{display:flex;flex-direction:column}
  .cfgrow{display:grid;grid-template-columns:240px 1fr 110px;gap:14px;padding:11px 14px;
        border-bottom:1px solid var(--line);align-items:start}
  .cfgrow:last-child{border-bottom:0}
  @media (max-width:900px){.cfgrow{grid-template-columns:1fr;gap:6px}}
  .cfgrow .cflbl{display:flex;flex-direction:column;gap:3px;min-width:0}
  .cfgrow .cflbl .ll{font-size:13px;color:var(--fg);font-weight:600}
  .cfgrow .cflbl .lk{font-size:10px;color:var(--muted);font-family:ui-monospace,Consolas,monospace;
        text-transform:uppercase;letter-spacing:.4px}
  .cfgrow .cflbl .ld{font-size:11px;color:var(--muted);line-height:1.4}
  .cfgrow .cflbl .lf{font-size:10px;color:var(--muted);font-family:ui-monospace,Consolas,monospace;opacity:.7}
  .cfgrow .cfval{display:flex;flex-direction:column;gap:4px;min-width:0}
  .cfgrow .cfval input,.cfgrow .cfval select{
        background:var(--bg);border:1px solid var(--line);color:var(--fg);
        border-radius:4px;padding:7px 9px;font:12px ui-monospace,Consolas,monospace;
        width:100%;box-sizing:border-box;outline:none}
  .cfgrow .cfval input:focus,.cfgrow .cfval select:focus{border-color:var(--accent)}
  .cfgrow .cfval input[disabled],.cfgrow .cfval select[disabled]{opacity:.6;cursor:not-allowed}
  .cfgrow .cfval .row2{display:flex;gap:6px;align-items:center}
  .cfgrow .cfval .reveal{font-size:10px;text-transform:uppercase;letter-spacing:.6px;
        background:var(--bg);border:1px solid var(--line);color:var(--muted);
        padding:6px 9px;border-radius:4px;cursor:pointer;flex:0 0 auto}
  .cfgrow .cfval .reveal:hover{border-color:var(--accent);color:var(--accent)}
  .cfgrow .cfval .hint{font-size:10px;color:var(--muted);font-family:ui-monospace,Consolas,monospace}
  .cfgrow .cfval .hint.dirty{color:var(--med)}
  .cfgrow .cfval .hint.ok{color:var(--ok)}
  .cfgrow .cfval .hint.err{color:var(--crit)}
  .cfgrow .cfact{display:flex;flex-direction:column;gap:4px;align-items:flex-end}
  .cfgrow .cfact button{font-size:10px;text-transform:uppercase;letter-spacing:.6px;
        background:var(--bg);border:1px solid var(--line);color:var(--fg);
        padding:6px 10px;border-radius:4px;cursor:pointer;min-width:92px}
  .cfgrow .cfact button.save{border-color:var(--accent);color:var(--accent)}
  .cfgrow .cfact button:hover:not([disabled]){border-color:var(--accent);color:var(--accent)}
  .cfgrow .cfact button[disabled]{opacity:.4;cursor:not-allowed}
  .ofbadge{font-size:9px;padding:1px 5px;border-radius:3px;letter-spacing:.4px;text-transform:uppercase;
        font-weight:700;font-family:ui-monospace,Consolas,monospace;border:1px solid transparent;display:inline-block}
  .ofbadge.env{background:rgba(126,215,165,.14);color:var(--ok);border-color:rgba(126,215,165,.28)}
  .ofbadge.overlay{background:rgba(255,209,102,.12);color:var(--med);border-color:rgba(255,209,102,.28)}
  .ofbadge.default{background:var(--bg);color:var(--muted);border-color:var(--line)}
  .ofbadge.unset{background:rgba(255,93,108,.10);color:var(--crit);border-color:rgba(255,93,108,.22)}
  .ofbadge.secret{background:rgba(109,193,232,.10);color:var(--info);border-color:rgba(109,193,232,.22)}
  .ofbadge.readonly{background:var(--bg);color:var(--muted);border-color:var(--line)}
  .ofbadge.required{background:rgba(255,93,108,.10);color:var(--crit);border-color:rgba(255,93,108,.22)}

  /* ---- Config audit log ---- */
  .cfgrow .cfact button.histbtn{min-width:0;padding:6px 8px;font-size:9px}
  .cfg-aud-bar{display:flex;align-items:center;gap:8px;padding:10px 14px;background:var(--bg);
        border-bottom:1px solid var(--line);flex-wrap:wrap}
  .cfg-aud-bar input{background:var(--panel);border:1px solid var(--line);color:var(--fg);
        border-radius:4px;padding:5px 8px;font:11px ui-monospace,Consolas,monospace;min-width:160px}
  .cfg-aud-bar input:focus{border-color:var(--accent);outline:none}
  .cfg-aud-bar select{background:var(--panel);border:1px solid var(--line);color:var(--fg);
        border-radius:4px;padding:5px 8px;font:11px ui-monospace,Consolas,monospace}
  .cfg-aud-bar .meta{font-size:10px;color:var(--muted);font-family:ui-monospace,Consolas,monospace;
        flex:1 1 auto;text-align:right}
  .cfg-aud-bar button{font-size:10px;text-transform:uppercase;letter-spacing:.6px;
        background:var(--bg);border:1px solid var(--line);color:var(--fg);
        padding:5px 10px;border-radius:4px;cursor:pointer}
  .cfg-aud-bar button:hover:not([disabled]){border-color:var(--accent);color:var(--accent)}
  .cfg-aud-bar button[disabled]{opacity:.4;cursor:not-allowed}
  .cfg-aud-list{display:flex;flex-direction:column}
  .cfg-aud-row{display:grid;grid-template-columns:80px 200px 1fr 130px 130px;gap:12px;
        padding:9px 14px;border-bottom:1px solid var(--line);align-items:center;font-size:12px}
  .cfg-aud-row:last-child{border-bottom:0}
  .cfg-aud-row:hover{background:var(--bg)}
  @media (max-width:1100px){.cfg-aud-row{grid-template-columns:1fr;gap:4px}}
  .cfg-aud-row .ak{font-family:ui-monospace,Consolas,monospace;color:var(--fg);font-weight:600;
        white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .cfg-aud-row .ad{font-family:ui-monospace,Consolas,monospace;color:var(--fg-dim);
        white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:11px}
  .cfg-aud-row .ad .arrow{color:var(--muted);margin:0 5px}
  .cfg-aud-row .ad .ov{color:var(--muted);text-decoration:line-through;opacity:.7}
  .cfg-aud-row .ad .nv{color:var(--ok)}
  .cfg-aud-row .ad.kind-delete .nv{color:var(--crit);font-style:italic}
  .cfg-aud-row .aa{color:var(--muted);font-size:11px;font-family:ui-monospace,Consolas,monospace;
        white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .cfg-aud-row .at{color:var(--muted);font-size:11px;font-family:ui-monospace,Consolas,monospace;
        text-align:right;white-space:nowrap}
  @media (max-width:1100px){.cfg-aud-row .at{text-align:left}}
  .cfg-aud-kind{font-size:9px;padding:1px 6px;border-radius:3px;letter-spacing:.4px;text-transform:uppercase;
        font-weight:700;font-family:ui-monospace,Consolas,monospace;border:1px solid transparent;display:inline-block}
  .cfg-aud-kind.create{background:rgba(126,215,165,.14);color:var(--ok);border-color:rgba(126,215,165,.28)}
  .cfg-aud-kind.update{background:rgba(255,209,102,.12);color:var(--med);border-color:rgba(255,209,102,.28)}
  .cfg-aud-kind.delete{background:rgba(255,93,108,.10);color:var(--crit);border-color:rgba(255,93,108,.22)}

  /* ---- Audit history modal ---- */
  .cfg-aud-modal{position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;
        align-items:center;justify-content:center;z-index:1000}
  .cfg-aud-modal.on{display:flex}
  .cfg-aud-modal .box{background:var(--panel);border:1px solid var(--line);border-radius:6px;
        width:min(820px,92vw);max-height:80vh;display:flex;flex-direction:column;overflow:hidden}
  .cfg-aud-modal .h{display:flex;align-items:center;gap:10px;padding:11px 14px;
        background:var(--bg);border-bottom:1px solid var(--line)}
  .cfg-aud-modal .h .ti{font-size:13px;color:var(--fg);font-weight:600;flex:1 1 auto}
  .cfg-aud-modal .h .tk{font-family:ui-monospace,Consolas,monospace;color:var(--accent);font-size:12px}
  .cfg-aud-modal .h button{font-size:11px;background:var(--bg);border:1px solid var(--line);
        color:var(--muted);padding:5px 10px;border-radius:4px;cursor:pointer}
  .cfg-aud-modal .h button:hover{border-color:var(--accent);color:var(--accent)}
  .cfg-aud-modal .body{flex:1 1 auto;overflow:auto;padding:0}

  /* ---- LLM provider sub-cards (Reasoner / Critic) ---- */
  .cfg-subcard{margin:10px 14px;border:1px solid var(--line);border-radius:5px;background:var(--bg);overflow:hidden}
  .cfg-subhd{display:flex;align-items:center;gap:10px;padding:8px 12px;background:var(--panel);
    border-bottom:1px solid var(--line);flex-wrap:wrap}
  .cfg-subhd .cfg-subtitle{font-size:11px;color:var(--fg);font-weight:600;text-transform:uppercase;letter-spacing:.6px}
  .cfg-subhd .cfg-subdesc{font-size:11px;color:var(--muted);flex:1 1 200px;min-width:0}
  .cfg-subhd .cfg-subactions{display:flex;align-items:center;gap:8px;margin-left:auto}
  .cfg-test-btn{font-size:10px;text-transform:uppercase;letter-spacing:.6px;
    background:var(--bg);border:1px solid var(--accent);color:var(--accent);
    padding:5px 12px;border-radius:4px;cursor:pointer;font-family:inherit}
  .cfg-test-btn:hover:not([disabled]){background:var(--accent);color:var(--bg)}
  .cfg-test-btn[disabled]{opacity:.5;cursor:not-allowed}
  .cfg-test-result{font-size:11px;padding:3px 8px;border-radius:3px;font-family:var(--mono,monospace);
    max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .cfg-test-result.pending{color:var(--muted);background:transparent;border:1px dashed var(--line)}
  .cfg-test-result.ok{color:#0a3;background:rgba(0,170,80,.10);border:1px solid rgba(0,170,80,.35)}
  .cfg-test-result.err{color:var(--crit);background:rgba(220,60,60,.10);border:1px solid rgba(220,60,60,.40)}
  .cfg-subbody{padding:0}

  /* ---- TwelveData API keys (nested inside Data Providers) ---- */
  #tdk-group .ghd{gap:10px}
  #tdk-group .ghd .gcount{flex:0 0 auto}
  #tdk-group .ghd .meta{flex:1 1 auto;min-width:0;text-align:right;padding-right:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  /* When relocated into Data Providers, blend in instead of double-bordering. */
  .cfggroup.nested{background:transparent;border:0;border-radius:0;border-bottom:1px solid var(--line)}
  .cfggroup.nested > .ghd{background:transparent;border-bottom:1px solid var(--line);padding:10px 14px}
  .cfggroup.nested > .gbody{background:var(--bg)}
  .tdk-btn{font-size:10px;text-transform:uppercase;letter-spacing:.6px;
        background:var(--bg);border:1px solid var(--line);color:var(--fg);
        padding:5px 10px;border-radius:4px;cursor:pointer;font-family:inherit}
  .tdk-btn:hover:not([disabled]){border-color:var(--accent);color:var(--accent)}
  .tdk-btn[disabled]{opacity:.4;cursor:not-allowed}
  .tdk-btn.save{border-color:var(--accent);color:var(--accent)}
  .tdk-btn.danger:hover:not([disabled]){border-color:var(--crit);color:var(--crit)}
  .tdk-form{padding:14px;border-bottom:1px solid var(--line);background:var(--bg)}
  .tdk-form-grid{display:grid;grid-template-columns:1fr 2fr 110px auto;gap:12px;align-items:end}
  @media (max-width:900px){.tdk-form-grid{grid-template-columns:1fr}}
  .tdk-form label{display:flex;flex-direction:column;gap:4px;min-width:0}
  .tdk-form label .ll{font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.4px}
  .tdk-form input{background:var(--panel);border:1px solid var(--line);color:var(--fg);
        border-radius:4px;padding:7px 9px;font:12px ui-monospace,Consolas,monospace;
        width:100%;box-sizing:border-box;outline:none}
  .tdk-form input:focus{border-color:var(--accent)}
  .tdk-form-actions{display:flex;gap:6px;align-items:center}
  .tdk-form-msg{margin-top:8px;font-size:11px;color:var(--muted);font-family:ui-monospace,Consolas,monospace;min-height:14px}
  .tdk-form-msg.ok{color:var(--ok)}
  .tdk-form-msg.err{color:var(--crit)}
  .tdk-table{width:100%;border-collapse:collapse;font-size:12px}
  .tdk-table thead th{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);
        color:var(--muted);font-weight:600;font-size:10px;text-transform:uppercase;letter-spacing:.6px;background:var(--bg)}
  .tdk-table thead th.num{text-align:right}
  .tdk-table tbody td{padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:middle}
  .tdk-table tbody tr:last-child td{border-bottom:0}
  .tdk-table tbody tr:hover{background:var(--bg)}
  .tdk-table .lbl{color:var(--fg);font-weight:600}
  .tdk-table .mono{font-family:ui-monospace,Consolas,monospace;color:var(--muted)}
  .tdk-table td.num{text-align:right;font-family:ui-monospace,Consolas,monospace}
  .tdk-bar{display:flex;align-items:center;gap:8px;min-width:140px}
  .tdk-bar .track{flex:1;height:6px;background:var(--bg);border:1px solid var(--line);border-radius:3px;overflow:hidden}
  .tdk-bar .fill{height:100%}
  .tdk-bar .fill.ok{background:var(--ok)}
  .tdk-bar .fill.med{background:var(--med)}
  .tdk-bar .fill.crit{background:var(--crit)}
  .tdk-bar .nv{font-family:ui-monospace,Consolas,monospace;color:var(--muted);font-size:11px;min-width:62px;text-align:right}
  .tdk-actions{display:flex;gap:6px;justify-content:flex-end;flex-wrap:nowrap}
  .tdk-empty{padding:28px 18px;text-align:center;color:var(--muted);font-size:12px}
  .tdk-empty b{color:var(--fg-dim)}
  .tdk-toggle{display:inline-flex;align-items:center;gap:6px;cursor:pointer;user-select:none;
        font-size:10px;text-transform:uppercase;letter-spacing:.6px;color:var(--muted);
        background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:3px 8px}
  .tdk-toggle .pip{width:8px;height:8px;border-radius:50%;background:var(--muted)}
  .tdk-toggle.on{color:var(--ok);border-color:rgba(126,215,165,.32)}
  .tdk-toggle.on .pip{background:var(--ok)}

  /* ---- Symbol Profiles (nested in Trading Profile & Symbols) ---- */
  #spc-group .ghd{gap:10px}
  #spc-group .ghd .gcount{flex:0 0 auto}
  .spc-row{display:grid;grid-template-columns:1fr 2fr 110px 220px;gap:12px;
        padding:10px 14px;border-bottom:1px solid var(--line);align-items:center;font-size:12px}
  .spc-row:last-child{border-bottom:0}
  .spc-row:hover{background:var(--bg)}
  @media (max-width:900px){.spc-row{grid-template-columns:1fr;gap:6px}}
  .spc-row .spc-name{color:var(--fg);font-weight:600;font-family:ui-monospace,Consolas,monospace;
        white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .spc-row .spc-syms{color:var(--fg-dim);font-family:ui-monospace,Consolas,monospace;font-size:11px;
        white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .spc-row .spc-status{display:flex;align-items:center;gap:6px}
  .spc-row .spc-actions{display:flex;gap:6px;justify-content:flex-end;flex-wrap:nowrap}
  .spc-active-badge{display:inline-flex;align-items:center;gap:5px;font-size:9px;
        padding:2px 8px;border-radius:3px;letter-spacing:.6px;text-transform:uppercase;
        font-weight:700;font-family:ui-monospace,Consolas,monospace;
        background:rgba(126,215,165,.14);color:var(--ok);border:1px solid rgba(126,215,165,.32)}
  .spc-active-badge i{width:6px;height:6px;border-radius:50%;background:var(--ok);display:inline-block}
  .spc-inactive-badge{display:inline-block;font-size:9px;padding:2px 8px;border-radius:3px;
        letter-spacing:.6px;text-transform:uppercase;font-weight:700;
        font-family:ui-monospace,Consolas,monospace;background:var(--bg);color:var(--muted);
        border:1px solid var(--line)}
  .spc-edit-row{padding:10px 14px;background:var(--panel);border-bottom:1px solid var(--line)}
  .spc-edit-row .grid{display:grid;grid-template-columns:1fr 3fr auto;gap:10px;align-items:end}
  @media (max-width:900px){.spc-edit-row .grid{grid-template-columns:1fr}}
  .spc-edit-row label{display:flex;flex-direction:column;gap:4px;min-width:0}
  .spc-edit-row label .ll{font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.4px}
  .spc-edit-row input{background:var(--bg);border:1px solid var(--line);color:var(--fg);
        border-radius:4px;padding:7px 9px;font:12px ui-monospace,Consolas,monospace;
        width:100%;box-sizing:border-box;outline:none}
  .spc-edit-row input:focus{border-color:var(--accent)}
  .spc-edit-row .acts{display:flex;gap:6px}
  .spc-edit-row .msg{margin-top:6px;font-size:11px;color:var(--muted);font-family:ui-monospace,Consolas,monospace;min-height:14px}
  .spc-edit-row .msg.err{color:var(--crit)}
  .spc-edit-row .msg.ok{color:var(--ok)}

  /* ---- Process supervisor ---- */
  .pst{display:inline-flex;align-items:center;gap:5px;font-size:9px;padding:1px 6px;border-radius:8px;
        font-weight:700;letter-spacing:.5px;text-transform:uppercase;font-family:ui-monospace,Consolas,monospace;
        border:1px solid var(--line);background:var(--bg);color:var(--muted)}
  .pst i{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--muted)}
  .pst.running{color:var(--ok);border-color:rgba(126,215,165,.3)}.pst.running i{background:var(--ok)}
  .pst.starting{color:var(--med);border-color:rgba(255,209,102,.3)}.pst.starting i{background:var(--med);animation:psblink 1s infinite}
  .pst.stopping{color:var(--high);border-color:rgba(255,159,67,.3)}.pst.stopping i{background:var(--high);animation:psblink 1s infinite}
  .pst.crashed{color:var(--crit);border-color:rgba(255,93,108,.3)}.pst.crashed i{background:var(--crit)}
  .pst.stopped{color:var(--muted)}
  @keyframes psblink{0%,100%{opacity:1}50%{opacity:.35}}
  .proc-card{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:14px 16px;margin-bottom:18px}
  .proc-card .h{display:flex;align-items:center;gap:10px;margin-bottom:10px}
  .proc-card .h .ico{width:26px;height:26px;border-radius:5px;background:var(--bg);display:inline-flex;
        align-items:center;justify-content:center;border:1px solid var(--line);color:var(--accent);font-size:14px}
  .proc-card .h .ti{font-size:14px;font-weight:600;color:var(--fg);flex:1 1 auto}
  .proc-card .h .meta{font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.6px;
        font-family:ui-monospace,Consolas,monospace}
  .proc-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
  @media (max-width:900px){.proc-grid{grid-template-columns:1fr}}
  .proc{background:var(--bg);border:1px solid var(--line);border-radius:5px;padding:11px 12px;
        display:flex;flex-direction:column;gap:7px}
  .proc.crashed{border-color:rgba(255,93,108,.35)}
  .proc.running{border-color:rgba(126,215,165,.32)}
  .proc .pr-h{display:flex;align-items:center;gap:8px}
  .proc .pr-h .pn{font-size:13px;font-weight:600;color:var(--fg);flex:1 1 auto}
  .proc .pr-meta{display:flex;flex-wrap:wrap;gap:6px;font-size:10px;color:var(--muted);
        font-family:ui-monospace,Consolas,monospace}
  .proc .pr-meta b{color:var(--fg-dim);font-weight:600}
  .proc .pr-actions{display:flex;gap:6px;flex-wrap:wrap}
  .proc .pr-actions button{font-size:10px;text-transform:uppercase;letter-spacing:.6px;
        background:var(--panel);border:1px solid var(--line);color:var(--fg);
        padding:5px 10px;border-radius:4px;cursor:pointer}
  .proc .pr-actions button:hover:not([disabled]){border-color:var(--accent);color:var(--accent)}
  .proc .pr-actions button[disabled]{opacity:.4;cursor:not-allowed}
  .proc .pr-actions button.danger:hover:not([disabled]){border-color:var(--crit);color:var(--crit)}
  .proc .pr-logs{display:none;background:var(--panel);border:1px solid var(--line);border-radius:4px;
        padding:8px 10px;font:11px ui-monospace,Consolas,monospace;color:var(--muted);
        max-height:180px;overflow:auto;white-space:pre;line-height:1.5}
  .proc .pr-logs.on{display:block}
  .proc .pr-logs.expanded{max-height:70vh;font-size:12px}
  .proc .pr-logs .lo-out{color:var(--fg-dim)}
  .proc .pr-logs .lo-err{color:var(--high)}
  .proc .pr-logs .lo-sup{color:var(--info)}

  /* Phase 2.5 dashboard pages — Atlas panels (watchlist/timeline/reviews/backlog).
     Parent .view has overflow:hidden + min-height:0 (so iframe pages can pin),
     so this wrapper must own the scroll for non-iframe content. flex:1 1 auto +
     overflow:auto makes the panel take all available height inside the view and
     scroll its own content vertically when it exceeds the viewport. */
  .view > .atwrap{flex:1 1 auto;overflow:auto;min-height:0;width:100%}
  .atwrap{padding:18px 24px;max-width:1200px;margin:0 auto}
  .atbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;
        background:var(--panel);border:1px solid var(--line);border-radius:6px;
        padding:10px 14px;margin-bottom:14px}
  .atbar .ti{font-size:14px;font-weight:600;color:var(--fg);margin-right:6px}
  .atbar .meta{font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.6px;
        font-family:ui-monospace,Consolas,monospace;margin-left:auto}
  .atbar input,.atbar select{font:11px ui-monospace,Consolas,monospace;color:var(--fg);
        background:var(--bg);border:1px solid var(--line);border-radius:4px;
        padding:5px 8px}
  .atbar input:focus,.atbar select:focus{outline:none;border-color:var(--accent)}
  .atbtn{font-size:10px;text-transform:uppercase;letter-spacing:.6px;
        background:var(--panel);border:1px solid var(--line);color:var(--fg);
        padding:5px 10px;border-radius:4px;cursor:pointer}
  .atbtn:hover{border-color:var(--accent);color:var(--accent)}
  .atrow{display:grid;grid-template-columns:60px minmax(280px,1fr) 110px 70px 160px 200px;gap:10px;
        padding:8px 12px;border:1px solid var(--line);border-radius:4px;background:var(--panel);
        margin-bottom:6px;font:11px ui-monospace,Consolas,monospace;color:var(--fg-dim);
        align-items:center;overflow:hidden}
  .atrow > *{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  /* History rows have an extra column (entry/stop/tgt + hold) */
  .atrow.hi-row{grid-template-columns:60px 130px 160px minmax(220px,1fr) 130px 80px 200px}
  .atrow b{color:var(--fg);font-weight:600}
  .atrow .at-tag{display:inline-block;padding:1px 6px;border-radius:3px;font-size:10px;
        background:var(--bg);border:1px solid var(--line);color:var(--muted);text-transform:uppercase;letter-spacing:.4px}
  .atrow .at-tag.ok{color:var(--ok);border-color:rgba(126,215,165,.4)}
  .atrow .at-tag.crit{color:var(--crit);border-color:rgba(255,93,108,.4)}
  .atrow .at-tag.warn{color:var(--warn);border-color:rgba(255,209,102,.4)}
  .atrow .at-tag.off{color:var(--muted);border-color:var(--line);opacity:.7}
  .atrow .at-tag.muted{color:var(--muted);border-color:var(--line)}
  .atrow .at-tag.info{color:var(--accent);border-color:rgba(120,180,255,.4)}
  /* Setup Timeline cards */
  .tlcard{border:1px solid var(--line);border-radius:6px;background:var(--panel);
        padding:10px 14px;margin-bottom:10px;font:11px ui-monospace,Consolas,monospace;color:var(--fg-dim)}
  .tlcard-h{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:6px}
  .tlcard-h .at-tag{display:inline-block;padding:1px 6px;border-radius:3px;font-size:10px;
        background:var(--bg);border:1px solid var(--line);color:var(--muted);text-transform:uppercase;letter-spacing:.4px}
  .tlcard-h .at-tag.ok{color:var(--ok);border-color:rgba(126,215,165,.4)}
  .tlcard-h .at-tag.warn{color:var(--warn);border-color:rgba(255,209,102,.4)}
  .tlcard-h .at-tag.off{color:var(--muted);opacity:.7}
  .tlcard-h .at-tag.muted{color:var(--muted)}
  .tlcard-h .at-tag.info{color:var(--accent);border-color:rgba(120,180,255,.4)}
  .tlcard-v{font-weight:600;color:var(--fg)}
  .tlcard-at{color:var(--muted)}
  .tlcard-src{color:var(--muted);margin-left:auto;font-size:10px}
  .tl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:6px;margin:6px 0}
  .tl-kv{display:flex;justify-content:space-between;background:var(--bg);
        border:1px solid var(--line);border-radius:3px;padding:3px 6px}
  .tl-kv .tl-k{color:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.4px}
  .tl-kv .tl-v{color:var(--fg);font-weight:600}
  .tl-reason{margin-top:8px;border-left:2px solid var(--accent);padding:4px 10px;background:var(--bg)}
  .tl-reason-h{color:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.6px;margin-bottom:2px}
  .tl-reason-b{color:var(--fg);white-space:pre-wrap}
  .tl-raw{margin-top:6px;color:var(--muted)}
  .tl-raw summary{cursor:pointer;font-size:10px;text-transform:uppercase;letter-spacing:.4px}
  .tl-raw pre{font-size:10px;background:var(--bg);border:1px solid var(--line);
        border-radius:3px;padding:6px 8px;max-height:240px;overflow:auto;white-space:pre-wrap;margin:4px 0 0}
  /* Setup History KPI tiles */
  .hi-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px;margin-bottom:12px}
  .hi-tile{background:var(--panel);border:1px solid var(--line);border-radius:6px;
        padding:10px 12px;text-align:center}
  .hi-tile-v{font-size:18px;font-weight:600;color:var(--fg);font-family:ui-monospace,Consolas,monospace}
  .hi-tile-l{font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.6px;margin-top:2px}
  .hi-tile.ok .hi-tile-v{color:var(--ok)}
  .hi-tile.off .hi-tile-v{color:var(--crit)}
  .hi-tile.warn .hi-tile-v{color:var(--warn)}
  .hi-tile.info .hi-tile-v{color:var(--accent)}
  .tlrow{display:grid;grid-template-columns:50px 130px 140px 1fr;gap:10px;
        padding:8px 12px;border:1px solid var(--line);border-radius:4px;background:var(--panel);
        margin-bottom:6px;font:11px ui-monospace,Consolas,monospace;color:var(--fg-dim)}
  .tlrow .tl-payload{color:var(--muted);font-size:10px;white-space:pre-wrap;
        max-height:140px;overflow:auto;background:var(--bg);padding:6px 8px;border-radius:3px;
        border:1px solid var(--line);grid-column:1 / -1;margin-top:6px}
  .blrow{display:grid;grid-template-columns:120px 1fr 70px 70px 130px 110px;gap:10px;
        padding:8px 12px;border:1px solid var(--line);border-radius:4px;background:var(--panel);
        margin-bottom:6px;font:11px ui-monospace,Consolas,monospace;color:var(--fg-dim);
        align-items:center}
  .blrow b{color:var(--fg);font-weight:600}
  .blrow select{font:11px ui-monospace,Consolas,monospace;background:var(--bg);
        border:1px solid var(--line);color:var(--fg);padding:3px 6px;border-radius:3px}
  .blrow .bl-notes{grid-column:1 / -1;display:flex;gap:6px;margin-top:6px}
  .blrow .bl-notes input{flex:1 1 auto;font:11px ui-monospace,Consolas,monospace;
        background:var(--bg);border:1px solid var(--line);color:var(--fg);
        padding:5px 8px;border-radius:3px}
`;

const _htmlHead = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Trading Agent — Command Center</title>
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>${_themeCss}${_shellCss}</style>
</head>`;

const _htmlBody = `
<header>
  <div class="brand">
    <span class="logo">◈</span>
    <span class="name">Trading Agent</span>
    <span class="sub">Command Center</span>
  </div>
  <div class="crumb">
    <span>Workspace</span><span class="sep">/</span><b id="crumb-sub">Overview</b>
  </div>
  <div class="live" id="live"><span class="dot"></span><span id="live-label">connecting…</span></div>
</header>
<div class="shell">
  <aside class="rail">
    <div class="ghdr">Workspace</div>
    <nav>
      <a href="#overview" class="navitem on" data-view="overview">
        <span class="nico">◎</span><span class="nlbl">Overview</span>
      </a>
      <div class="ghdr">Subsystems</div>
      <a href="#operator" class="navitem" data-view="operator">
        <span class="nico">▶</span><span class="nlbl">Trading Worker</span>
        <span class="pst stopped" id="op-pst" data-proc-pst="worker"><i></i><span>Idle</span></span>
      </a>
      <a href="#critic" class="navitem" data-view="critic">
        <span class="nico">⚡</span><span class="nlbl">Critic Triage</span>
        <span class="pst stopped" id="cr-pst" data-proc-pst="critic"><i></i><span>Idle</span></span>
      </a>
      <div class="ghdr">Atlas</div>
      <a href="#watchlist" class="navitem" data-view="watchlist">
        <span class="nico">◉</span><span class="nlbl">Active Watchlist</span>
        <span class="nbadge" id="wl-badge">·</span>
      </a>
      <a href="#timeline" class="navitem" data-view="timeline">
        <span class="nico">↳</span><span class="nlbl">Setup Timeline</span>
      </a>
      <a href="#reviews" class="navitem" data-view="reviews">
        <span class="nico">◐</span><span class="nlbl">Setup Reviews</span>
      </a>
      <a href="#history" class="navitem" data-view="history">
        <span class="nico">≡</span><span class="nlbl">Setup History</span>
      </a>
      <a href="#backlog" class="navitem" data-view="backlog">
        <span class="nico">★</span><span class="nlbl">Improvement Backlog</span>
        <span class="nbadge" id="bl-badge">·</span>
      </a>
      <div class="ghdr">Settings</div>
      <a href="#config" class="navitem" data-view="config">
        <span class="nico">⚙</span><span class="nlbl">Configuration</span>
        <span class="nbadge" id="cf-badge">·</span>
      </a>
    </nav>
    <div class="footer">
      <span>v1</span><span id="rail-time">—</span>
    </div>
  </aside>
  <section class="content">
    <div class="view on" data-view="overview">
      <div class="ovwrap">
        <div class="ov-hero">
          <span class="hi">◈</span>
          <div class="ht">
            <h1>Trading Agent · Command Center</h1>
            <p>Unified operations console — supervise the trading worker loop and review critic findings without leaving the page.</p>
          </div>
          <div class="ha">
            <a href="#operator">▶ Open Worker</a>
            <a href="#critic">⚡ Open Critic</a>
          </div>
        </div>
        <div class="proc-card" id="proc-card">
          <div class="h">
            <span class="ico">⚙</span>
            <span class="ti">Processes</span>
            <span class="meta" id="proc-meta">Supervisor offline</span>
          </div>
          <div class="proc-grid" id="proc-grid">
            <div class="empty"><div class="ti">Loading…</div></div>
          </div>
        </div>
        <div class="ovgrid">
          <div class="ovcard">
            <div class="h">
              <span class="ico">▶</span>
              <span class="ti">Trading Worker</span>
              <a href="#operator">Open →</a>
            </div>
            <div class="kpis" id="op-kpis">
              <div class="kpi"><div class="kt">loading…</div><div class="kv">—</div><div class="ks">&nbsp;</div></div>
            </div>
            <div class="ghdr" style="padding:6px 0 6px;font-size:10px;letter-spacing:1.2px;text-transform:uppercase;color:var(--muted)">Top symbols</div>
            <div class="lst" id="op-symbols">
              <div class="empty"><div class="ti">Loading…</div></div>
            </div>
            <div class="ghdr" style="padding:8px 0 6px;font-size:10px;letter-spacing:1.2px;text-transform:uppercase;color:var(--muted)">Recent rejections</div>
            <div class="lst" id="op-rejections">
              <div class="empty"><div class="ti">Loading…</div></div>
            </div>
          </div>
          <div class="ovcard">
            <div class="h">
              <span class="ico">⚡</span>
              <span class="ti">Critic Triage</span>
              <a href="#critic">Open →</a>
            </div>
            <div class="kpis" id="cr-kpis">
              <div class="kpi"><div class="kt">loading…</div><div class="kv">—</div><div class="ks">&nbsp;</div></div>
            </div>
            <div class="ghdr" style="padding:6px 0 6px;font-size:10px;letter-spacing:1.2px;text-transform:uppercase;color:var(--muted)">Recent open findings</div>
            <div class="lst" id="cr-recent">
              <div class="empty"><div class="ti">Loading…</div></div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div class="view" data-view="operator">
      <iframe data-view="operator" title="Trading Worker Operator" loading="lazy"></iframe>
    </div>
    <div class="view" data-view="critic">
      <iframe data-view="critic" title="Critic Triage" loading="lazy"></iframe>
    </div>
    <div class="view" data-view="config">
      <div class="cfgwrap" id="cfg-wrap">
        <div class="cfgbar">
          <span class="ti">Configuration</span>
          <span class="meta" id="cfg-meta">Loading…</span>
          <span class="legend">
            <span><i style="background:rgba(126,215,165,.5)"></i>env</span>
            <span><i style="background:rgba(255,209,102,.5)"></i>overlay</span>
            <span><i style="background:#444"></i>default</span>
            <span><i style="background:rgba(255,93,108,.5)"></i>unset</span>
          </span>
        </div>
        <div class="cfg-warn">
          <span>⚠</span>
          <span><b>Restart required.</b> Most settings are read once at process start. Edits are persisted to the <code id="cfg-overlay-path">app_config</code> table (with a full audit trail in <code>app_config_audit</code>) and applied on the next worker / critic restart. Secrets are masked on read; clear a field to drop the override.</span>
        </div>
        <div class="cfggroup" id="tdk-group">
          <div class="ghd" data-tdk-collapse="1">
            <span class="gchev">▾</span>
            <span class="gtitle">TwelveData API Keys</span>
            <span class="gcount" id="tdk-count">— keys</span>
            <span class="meta" id="tdk-summary" style="font-size:11px;color:var(--muted);font-family:ui-monospace,Consolas,monospace">—</span>
            <button class="tdk-btn" id="tdk-add-btn" type="button">+ Add Key</button>
          </div>
          <div class="gbody">
            <div class="tdk-form" id="tdk-add-form" style="display:none">
              <div class="tdk-form-grid">
                <label><span class="ll">Label</span>
                  <input id="tdk-f-label" type="text" placeholder="primary" autocomplete="off" />
                </label>
                <label><span class="ll">API key</span>
                  <input id="tdk-f-key" type="password" placeholder="paste TwelveData API key" autocomplete="off" />
                </label>
                <label><span class="ll">Rate / min</span>
                  <input id="tdk-f-rate" type="number" min="1" value="8" />
                </label>
                <div class="tdk-form-actions">
                  <button class="tdk-btn" id="tdk-f-test" type="button">Test</button>
                  <button class="tdk-btn save" id="tdk-f-save" type="button">Save</button>
                  <button class="tdk-btn" id="tdk-f-cancel" type="button">Cancel</button>
                </div>
              </div>
              <div class="tdk-form-msg" id="tdk-f-msg">&nbsp;</div>
            </div>
            <div id="tdk-list">
              <div class="empty"><div class="ti">Loading keys…</div></div>
            </div>
          </div>
        </div>
        <div class="cfggroup" id="spc-group">
          <div class="ghd" data-spc-collapse="1">
            <span class="gchev">▾</span>
            <span class="gtitle">Symbol Profiles</span>
            <span class="gcount" id="spc-count">— profiles</span>
            <span class="meta" id="spc-active" style="font-size:11px;color:var(--muted);font-family:ui-monospace,Consolas,monospace;flex:1 1 auto;text-align:right;padding-right:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">no active profile</span>
            <button class="tdk-btn" id="spc-add-btn" type="button">+ New Profile</button>
          </div>
          <div class="gbody">
            <div class="tdk-form" id="spc-add-form" style="display:none">
              <div class="tdk-form-grid" style="grid-template-columns:1fr 3fr auto">
                <label><span class="ll">Profile name</span>
                  <input id="spc-f-name" type="text" placeholder="FX Majors" autocomplete="off" />
                </label>
                <label><span class="ll">Symbols (comma-separated)</span>
                  <input id="spc-f-symbols" type="text" placeholder="EUR/USD, GBP/USD, USD/JPY" autocomplete="off" />
                </label>
                <div class="tdk-form-actions">
                  <button class="tdk-btn save" id="spc-f-save" type="button">Save</button>
                  <button class="tdk-btn" id="spc-f-cancel" type="button">Cancel</button>
                </div>
              </div>
              <div class="tdk-form-msg" id="spc-f-msg">&nbsp;</div>
            </div>
            <div id="spc-list">
              <div class="empty"><div class="ti">Loading profiles…</div></div>
            </div>
          </div>
        </div>
        <div class="cfggroup nested" id="exec-panel-card" style="display:none">
          <div class="ghd">
            <span class="gtitle">MT5 Execution Panel</span>
            <span class="meta" id="exec-panel-status" style="font-size:11px;color:var(--muted)">—</span>
          </div>
          <div class="gbody" id="exec-panel-body">
            <div class="empty"><div class="ti">Enable live execution to view panel</div></div>
          </div>
        </div>
        <div id="cfg-groups">
          <div class="empty"><div class="ti">Loading config registry…</div></div>
        </div>
        <div class="cfggroup" id="cfg-audit-group">
          <div class="ghd" data-cfg-aud-collapse="1">
            <span class="gchev">▾</span>
            <span class="gtitle">Audit Log</span>
            <span class="gcount" id="cfg-aud-count">— entries</span>
          </div>
          <div class="gbody">
            <div class="cfg-aud-bar">
              <input id="cfg-aud-filter" type="text" placeholder="filter by key (e.g. SYMBOLS)" />
              <select id="cfg-aud-limit">
                <option value="50">last 50</option>
                <option value="100" selected>last 100</option>
                <option value="250">last 250</option>
                <option value="500">last 500</option>
              </select>
              <button id="cfg-aud-refresh" type="button">↻ Refresh</button>
              <span class="meta" id="cfg-aud-meta">—</span>
            </div>
            <div id="cfg-aud-list" class="cfg-aud-list">
              <div class="empty"><div class="ti">Loading audit log…</div></div>
            </div>
          </div>
        </div>
      </div>
      <div class="cfg-aud-modal" id="cfg-hist-modal">
        <div class="box">
          <div class="h">
            <span class="ti">History — <span class="tk" id="cfg-hist-key">—</span></span>
            <button id="cfg-hist-close" type="button">close</button>
          </div>
          <div class="body" id="cfg-hist-body">
            <div class="empty"><div class="ti">Loading…</div></div>
          </div>
        </div>
      </div>
    </div>
    <div class="view" data-view="watchlist">
      <div class="atwrap">
        <div class="atbar">
          <span class="ti">Active Watchlist</span>
          <span class="meta" id="wl-meta">Loading…</span>
          <button class="atbtn" id="wl-refresh" type="button">↻ Refresh</button>
        </div>
        <div id="wl-list">
          <div class="empty"><div class="ti">Loading watchlist…</div></div>
        </div>
      </div>
    </div>
    <div class="view" data-view="timeline">
      <div class="atwrap">
        <div class="atbar">
          <span class="ti">Setup Timeline</span>
          <input id="tl-input" type="number" min="1" placeholder="Setup ID" />
          <button class="atbtn" id="tl-load" type="button">Load</button>
          <button class="atbtn" id="tl-rootcause" type="button">Root cause</button>
          <span class="meta" id="tl-meta">Enter a setup ID</span>
        </div>
        <div id="tl-summary"></div>
        <div id="tl-list">
          <div class="empty"><div class="ti">No setup loaded</div></div>
        </div>
        <div id="tl-rootcause-result"></div>
      </div>
    </div>
    <div class="view" data-view="reviews">
      <div class="atwrap">
        <div class="atbar">
          <span class="ti">Setup Reviews</span>
          <select id="rv-outcome">
            <option value="">All outcomes</option>
            <option value="tp_hit">tp_hit</option>
            <option value="sl_hit">sl_hit</option>
            <option value="expired">expired</option>
            <option value="manual_close">manual_close</option>
            <option value="invalidated">invalidated</option>
          </select>
          <input id="rv-mistake" type="text" placeholder="mistake class" />
          <input id="rv-context-gap" type="text" placeholder="context_gap class" />
          <button class="atbtn" id="rv-apply" type="button">Apply</button>
          <span class="meta" id="rv-meta">Loading…</span>
        </div>
        <div id="rv-list">
          <div class="empty"><div class="ti">Loading reviews…</div></div>
        </div>
      </div>
    </div>
    <div class="view" data-view="history">
      <div class="atwrap">
        <div class="atbar">
          <span class="ti">Setup History</span>
          <input id="hi-symbol" type="text" placeholder="symbol" style="width:90px" />
          <select id="hi-outcome">
            <option value="">All outcomes</option>
            <option value="tp_hit">tp_hit</option>
            <option value="sl_hit">sl_hit</option>
            <option value="manual_close">manual_close</option>
            <option value="invalidated">invalidated</option>
          </select>
          <select id="hi-status">
            <option value="">All statuses</option>
            <option value="armed">armed</option>
            <option value="triggered_open">triggered_open</option>
            <option value="closed">closed</option>
            <option value="cancelled">cancelled</option>
            <option value="expired">expired</option>
          </select>
          <input id="hi-from" type="date" title="From" />
          <input id="hi-to" type="date" title="To" />
          <button class="atbtn" id="hi-apply" type="button">Apply</button>
          <button class="atbtn" id="hi-prev" type="button">‹ Prev</button>
          <button class="atbtn" id="hi-next" type="button">Next ›</button>
          <span class="meta" id="hi-meta">Loading…</span>
        </div>
        <div id="hi-summary"></div>
        <div id="hi-list">
          <div class="empty"><div class="ti">Loading history…</div></div>
        </div>
      </div>
    </div>
    <div class="view" data-view="backlog">
      <div class="atwrap">
        <div class="atbar">
          <span class="ti">Improvement Backlog</span>
          <select id="bl-kind">
            <option value="">All kinds</option>
            <option value="mistake">mistake</option>
            <option value="context_gap">context_gap</option>
            <option value="prompt_issue">prompt_issue</option>
            <option value="tool_gap">tool_gap</option>
            <option value="schema_gap">schema_gap</option>
          </select>
          <select id="bl-status">
            <option value="">All statuses</option>
            <option value="open">open</option>
            <option value="investigating">investigating</option>
            <option value="shipped">shipped</option>
            <option value="rejected">rejected</option>
            <option value="duplicate_of">duplicate_of</option>
          </select>
          <button class="atbtn" id="bl-apply" type="button">Apply</button>
          <span class="meta" id="bl-meta">Loading…</span>
        </div>
        <div id="bl-list">
          <div class="empty"><div class="ti">Loading backlog…</div></div>
        </div>
      </div>
    </div>
  </section>
</div>
<div id="toasts"></div>
<script>${_clientJs}</script>
</body>
</html>`;

/**
 * Build the main dashboard HTML. The subsystem URLs are baked into the body
 * `data-*` attributes so the client script can populate iframe `src`
 * attributes and run cross-origin fetches against the existing CORS-enabled
 * `/api/*` endpoints.
 */
export function buildMainDashboardHtml(opts: { criticUrl: string; operatorUrl: string }): string {
  const critic = ensureSlash(opts.criticUrl);
  const operator = ensureSlash(opts.operatorUrl);
  return `${_htmlHead}
<body data-critic-url="${escapeAttr(critic)}" data-operator-url="${escapeAttr(operator)}">
${_htmlBody}`;
}

function ensureSlash(u: string): string {
  if (!u) return "";
  return u.endsWith("/") ? u : u + "/";
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}
