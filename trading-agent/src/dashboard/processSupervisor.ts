/**
 * Process supervisor — spawns the trading worker and the critic as managed
 * child processes so the main dashboard can start/stop/restart them with a
 * button click.
 *
 * Design constraints:
 *   - **No coupling to worker/critic source.** The supervisor only knows how
 *     to invoke `npm run worker:dev` (or `:start`) and the equivalent for
 *     critic. It treats them as opaque processes that obey SIGTERM (which
 *     they already do — see worker/index.ts and critic/index.ts).
 *   - **Stateless across restart of the dashboard.** The supervisor lives
 *     in-memory; if you restart the dashboard, you must start the children
 *     again. (The dashboard itself never gets supervised — by design, you'd
 *     bootstrap-loop yourself.)
 *   - **Bounded log buffer.** Stderr/stdout tail is kept in a ring so the UI
 *     can show recent output without leaking memory.
 *   - **Test-friendly.** All side effects (spawn, kill, hrtime) are
 *     injectable via `SupervisorOptions`.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";

export type ProcessName = "worker" | "critic";
export type ProcessStatus =
  | "stopped"
  | "starting"
  | "running"
  | "stopping"
  | "crashed";

export interface ProcessDef {
  name: ProcessName;
  /** Human label for the UI. */
  label: string;
  /** Command to execute (e.g. "npm" or "npx"). */
  cmd: string;
  /** Arguments. */
  args: string[];
  /** Working directory — usually the trading-agent root. */
  cwd: string;
  /** Extra env vars to inject. Merged on top of process.env. */
  env?: Record<string, string>;
  /** Environment variable name + value the dashboard should advertise so the
   *  iframes know where this process listens. Pure metadata — informational. */
  servesPort?: number;
}

export interface ProcessSnapshot {
  name: ProcessName;
  label: string;
  status: ProcessStatus;
  pid: number | null;
  startedAt: number | null;
  stoppedAt: number | null;
  uptimeMs: number | null;
  lastExitCode: number | null;
  lastSignal: string | null;
  restartCount: number;
  servesPort: number | null;
  /** Most recent N lines of stderr+stdout combined. */
  logTail: string[];
  /** Set true by the dashboard API when the process was detected via a port
   *  probe rather than spawned by the supervisor (e.g. started in another
   *  terminal via `npm run worker:dev`). The supervisor itself never sets
   *  this — it's purely for the API/UI layer. */
  external?: boolean;
}

export interface SpawnHooks {
  spawn?: typeof nodeSpawn;
  now?: () => number;
}

export interface SupervisorOptions {
  defs: ProcessDef[];
  hooks?: SpawnHooks;
  /** Max log lines retained per process. Default 200. */
  logLines?: number;
  /** SIGTERM grace period before SIGKILL. Default 5000ms. */
  killGraceMs?: number;
  /** Optional callback invoked on each `start()` to produce additional env
   *  vars to merge into the child process. Used by the dashboard to inject
   *  the latest `.config-overlay.json` values so UI edits propagate to
   *  spawned children without requiring a dashboard bounce. Merged with
   *  precedence: process.env < envProvider() < def.env. */
  envProvider?: () => Record<string, string>;
}

interface RunState {
  def: ProcessDef;
  child: ChildProcess | null;
  status: ProcessStatus;
  startedAt: number | null;
  stoppedAt: number | null;
  lastExitCode: number | null;
  lastSignal: string | null;
  restartCount: number;
  log: string[];
}

export class ProcessSupervisor {
  private readonly defs: Map<ProcessName, ProcessDef>;
  private readonly state: Map<ProcessName, RunState>;
  private readonly spawn: typeof nodeSpawn;
  private readonly now: () => number;
  private readonly logLines: number;
  private readonly killGraceMs: number;
  private readonly envProvider: (() => Record<string, string>) | null;

  constructor(opts: SupervisorOptions) {
    this.defs = new Map(opts.defs.map((d) => [d.name, d]));
    this.state = new Map();
    for (const d of opts.defs) {
      this.state.set(d.name, {
        def: d,
        child: null,
        status: "stopped",
        startedAt: null,
        stoppedAt: null,
        lastExitCode: null,
        lastSignal: null,
        restartCount: 0,
        log: [],
      });
    }
    this.spawn = opts.hooks?.spawn ?? nodeSpawn;
    this.now = opts.hooks?.now ?? Date.now;
    this.logLines = opts.logLines ?? 200;
    this.envProvider = opts.envProvider ?? null;
    this.killGraceMs = opts.killGraceMs ?? 5000;
  }

  list(): ProcessSnapshot[] {
    return Array.from(this.state.keys()).map((n) => this.snapshot(n));
  }

  snapshot(name: ProcessName): ProcessSnapshot {
    const s = this.req(name);
    const d = s.def;
    const uptime =
      s.status === "running" && s.startedAt != null
        ? this.now() - s.startedAt
        : null;
    return {
      name: d.name,
      label: d.label,
      status: s.status,
      pid: s.child?.pid ?? null,
      startedAt: s.startedAt,
      stoppedAt: s.stoppedAt,
      uptimeMs: uptime,
      lastExitCode: s.lastExitCode,
      lastSignal: s.lastSignal,
      restartCount: s.restartCount,
      servesPort: d.servesPort ?? null,
      logTail: s.log.slice(-this.logLines),
    };
  }

  logs(name: ProcessName, tail: number): string[] {
    const s = this.req(name);
    const n = Math.max(1, Math.min(this.logLines, tail));
    return s.log.slice(-n);
  }

  start(name: ProcessName): ProcessSnapshot {
    const s = this.req(name);
    if (s.status === "running" || s.status === "starting") {
      return this.snapshot(name);
    }
    let overlayEnv: Record<string, string> = {};
    if (this.envProvider) {
      try { overlayEnv = this.envProvider() ?? {}; }
      catch (e) { this.append(s, "[supervisor] envProvider error: " + (e instanceof Error ? e.message : String(e))); }
    }
    const d = s.def;
    const env = { ...process.env, ...overlayEnv, ...(d.env ?? {}) };
    const child = this.spawn(d.cmd, d.args, {
      cwd: d.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
    s.child = child;
    s.status = "starting";
    s.startedAt = this.now();
    s.stoppedAt = null;
    s.lastExitCode = null;
    s.lastSignal = null;
    this.append(s, "[supervisor] spawned pid=" + (child.pid ?? "?") + " cmd=" + d.cmd + " " + d.args.join(" "));

    const onData = (kind: "out" | "err") => (b: Buffer) => {
      const text = b.toString("utf8");
      for (const raw of text.split(/\r?\n/)) {
        if (!raw) continue;
        this.append(s, "[" + kind + "] " + raw);
      }
      // First chunk of output flips status to running. Cheap heuristic — the
      // child is up enough to talk; precise readiness is handled by the
      // /api/health fan-out in the dashboard.
      if (s.status === "starting") s.status = "running";
    };
    child.stdout?.on("data", onData("out"));
    child.stderr?.on("data", onData("err"));

    child.on("exit", (code, signal) => {
      const wasStopping = s.status === "stopping";
      s.lastExitCode = code;
      s.lastSignal = signal;
      s.stoppedAt = this.now();
      s.status = wasStopping || code === 0 ? "stopped" : "crashed";
      this.append(s, "[supervisor] exit code=" + code + " signal=" + signal + " status=" + s.status);
      s.child = null;
    });

    child.on("error", (err) => {
      this.append(s, "[supervisor] spawn error: " + err.message);
      s.status = "crashed";
      s.child = null;
    });

    return this.snapshot(name);
  }

  async stop(name: ProcessName): Promise<ProcessSnapshot> {
    const s = this.req(name);
    if (s.status === "stopped" || s.status === "crashed" || !s.child) {
      return this.snapshot(name);
    }
    const child = s.child;
    s.status = "stopping";
    this.append(s, "[supervisor] sending SIGTERM");
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
    // Hard kill after grace period
    const grace = this.killGraceMs;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        if (s.child) {
          this.append(s, "[supervisor] grace expired, sending SIGKILL");
          try { s.child.kill("SIGKILL"); } catch { /* ignore */ }
        }
        resolve();
      }, grace);
      child.once("exit", () => { clearTimeout(t); resolve(); });
    });
    return this.snapshot(name);
  }

  async restart(name: ProcessName): Promise<ProcessSnapshot> {
    const s = this.req(name);
    if (s.status === "running" || s.status === "starting" || s.status === "stopping") {
      await this.stop(name);
    }
    s.restartCount += 1;
    return this.start(name);
  }

  /** Stop every managed process. Used by the dashboard's own SIGTERM handler. */
  async stopAll(): Promise<void> {
    await Promise.all(Array.from(this.state.keys()).map((n) => this.stop(n)));
  }

  private req(name: ProcessName): RunState {
    const s = this.state.get(name);
    if (!s) throw new Error("unknown_process:" + name);
    return s;
  }

  private append(s: RunState, line: string): void {
    s.log.push(line);
    if (s.log.length > this.logLines) s.log.splice(0, s.log.length - this.logLines);
  }
}

/** Default process definitions wired to the trading-agent project root. */
export function defaultProcessDefs(opts: {
  cwd: string;
  workerPort?: number;
  criticTriagePort?: number;
  criticHealthPort?: number;
  /** When true, use compiled JS (`worker:start`); otherwise `worker:dev` (tsx). */
  production?: boolean;
}): ProcessDef[] {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const workerScript = opts.production ? "worker:start" : "worker:dev";
  const criticScript = opts.production ? "critic:start" : "critic:dev";
  const workerPort = opts.workerPort ?? 9102;
  const triagePort = opts.criticTriagePort ?? 9101;
  const healthPort = opts.criticHealthPort ?? 9100;
  return [
    {
      name: "worker",
      label: "Trading Worker",
      cmd: npmCmd,
      args: ["run", workerScript, "--silent"],
      cwd: opts.cwd,
      env: {
        WORKER_OPERATOR_ENABLED: "1",
        WORKER_OPERATOR_PORT: String(workerPort),
      },
      servesPort: workerPort,
    },
    {
      name: "critic",
      label: "Critic",
      cmd: npmCmd,
      args: ["run", criticScript, "--silent"],
      cwd: opts.cwd,
      env: {
        CRITIC_ENABLED: "1",
        CRITIC_TRIAGE_ENABLED: "1",
        CRITIC_TRIAGE_PORT: String(triagePort),
        CRITIC_HEALTH_PORT: String(healthPort),
      },
      servesPort: triagePort,
    },
  ];
}
