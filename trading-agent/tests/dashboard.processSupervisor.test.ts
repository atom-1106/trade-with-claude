/**
 * ProcessSupervisor unit tests. Uses an injected fake `spawn` returning a
 * mock ChildProcess (EventEmitter + stdout/stderr) so no real processes are
 * launched.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";

import { ProcessSupervisor, defaultProcessDefs, type ProcessDef } from "../src/dashboard/processSupervisor.js";

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: EventEmitter;
  stderr: EventEmitter;
  killed: boolean;
  killSignal: string | null;
  kill(signal?: string): boolean;
  emitData(stream: "stdout" | "stderr", text: string): void;
  emitExit(code: number | null, signal: NodeJS.Signals | null): void;
}

function makeFakeChild(pid = 4242): FakeChild {
  const ee = new EventEmitter() as unknown as FakeChild;
  ee.pid = pid;
  ee.stdout = new EventEmitter();
  ee.stderr = new EventEmitter();
  ee.killed = false;
  ee.killSignal = null;
  ee.kill = (signal?: string) => {
    ee.killed = true;
    ee.killSignal = signal ?? "SIGTERM";
    return true;
  };
  ee.emitData = (stream, text) => {
    (ee[stream] as EventEmitter).emit("data", Buffer.from(text, "utf8"));
  };
  ee.emitExit = (code, signal) => {
    ee.emit("exit", code, signal);
  };
  return ee;
}

function defs(): ProcessDef[] {
  return [
    { name: "worker", label: "Trading Worker", cmd: "npm", args: ["run", "worker:dev"], cwd: "/tmp", servesPort: 9102 },
    { name: "critic", label: "Critic",         cmd: "npm", args: ["run", "critic:dev"], cwd: "/tmp", servesPort: 9101 },
  ];
}

describe("ProcessSupervisor", () => {
  let spawned: FakeChild[];
  let nowMs: number;
  let sup: ProcessSupervisor;
  let fakeSpawn: (cmd: string, args: readonly string[]) => ChildProcess;

  beforeEach(() => {
    spawned = [];
    nowMs = 1_700_000_000_000;
    fakeSpawn = ((_cmd: string, _args: readonly string[]) => {
      const c = makeFakeChild(1000 + spawned.length);
      spawned.push(c);
      return c as unknown as ChildProcess;
    }) as unknown as (cmd: string, args: readonly string[]) => ChildProcess;
    sup = new ProcessSupervisor({
      defs: defs(),
      hooks: {
        spawn: fakeSpawn as never,
        now: () => nowMs,
      },
      killGraceMs: 50,
    });
  });

  it("starts in 'stopped' state for every process", () => {
    const all = sup.list();
    expect(all).toHaveLength(2);
    for (const p of all) {
      expect(p.status).toBe("stopped");
      expect(p.pid).toBeNull();
      expect(p.uptimeMs).toBeNull();
      expect(p.restartCount).toBe(0);
    }
  });

  it("start() flips status to 'starting' and to 'running' on first output", () => {
    const snap1 = sup.start("worker");
    expect(snap1.status).toBe("starting");
    expect(snap1.pid).toBe(1000);
    expect(spawned).toHaveLength(1);

    spawned[0].emitData("stdout", "ready\n");
    nowMs += 1234;
    const snap2 = sup.snapshot("worker");
    expect(snap2.status).toBe("running");
    expect(snap2.uptimeMs).toBe(1234);
    expect(snap2.logTail.some((l) => l.indexOf("[out] ready") === 0)).toBe(true);
  });

  it("start() is idempotent while running", () => {
    sup.start("worker");
    spawned[0].emitData("stdout", "x\n");
    expect(sup.snapshot("worker").status).toBe("running");
    sup.start("worker");
    expect(spawned).toHaveLength(1);
  });

  it("captures stderr and supervisor lines into the log buffer", () => {
    sup.start("critic");
    spawned[0].emitData("stderr", "boom\n");
    const snap = sup.snapshot("critic");
    expect(snap.logTail.some((l) => l.indexOf("[supervisor] spawned") === 0)).toBe(true);
    expect(snap.logTail.some((l) => l.indexOf("[err] boom") === 0)).toBe(true);
  });

  it("stop() sends SIGTERM and resolves on exit (status='stopped')", async () => {
    sup.start("worker");
    spawned[0].emitData("stdout", "ok\n");
    const stopP = sup.stop("worker");
    expect(spawned[0].killed).toBe(true);
    expect(spawned[0].killSignal).toBe("SIGTERM");
    expect(sup.snapshot("worker").status).toBe("stopping");
    spawned[0].emitExit(0, null);
    const snap = await stopP;
    expect(snap.status).toBe("stopped");
    expect(snap.lastExitCode).toBe(0);
  });

  it("non-zero exit while running marks the process 'crashed'", () => {
    sup.start("worker");
    spawned[0].emitData("stdout", "ok\n");
    spawned[0].emitExit(7, null);
    const snap = sup.snapshot("worker");
    expect(snap.status).toBe("crashed");
    expect(snap.lastExitCode).toBe(7);
  });

  it("stop() escalates to SIGKILL after the grace period", async () => {
    sup.start("worker");
    spawned[0].emitData("stdout", "ok\n");
    const stopP = sup.stop("worker");
    // grace is 50ms; child never exits → SIGKILL is sent.
    await new Promise((r) => setTimeout(r, 80));
    expect(spawned[0].killSignal).toBe("SIGKILL");
    spawned[0].emitExit(null, "SIGKILL");
    await stopP;
  });

  it("restart() bumps restartCount and re-spawns", async () => {
    sup.start("worker");
    spawned[0].emitData("stdout", "v1\n");
    const p = sup.restart("worker");
    spawned[0].emitExit(0, null);
    await p;
    expect(spawned).toHaveLength(2);
    const snap = sup.snapshot("worker");
    expect(snap.restartCount).toBe(1);
    expect(snap.status).toBe("starting");
    expect(snap.pid).toBe(1001);
  });

  it("stopAll() stops every running child", async () => {
    sup.start("worker");
    sup.start("critic");
    spawned[0].emitData("stdout", "w\n");
    spawned[1].emitData("stdout", "c\n");
    const all = sup.stopAll();
    spawned[0].emitExit(0, null);
    spawned[1].emitExit(0, null);
    await all;
    expect(sup.snapshot("worker").status).toBe("stopped");
    expect(sup.snapshot("critic").status).toBe("stopped");
  });

  it("logTail honours the configured ring size", () => {
    const small = new ProcessSupervisor({
      defs: defs(),
      hooks: { spawn: fakeSpawn as never, now: () => nowMs },
      logLines: 3,
    });
    small.start("worker");
    const child = spawned[0];
    for (let i = 0; i < 10; i += 1) child.emitData("stdout", "line" + i + "\n");
    const snap = small.snapshot("worker");
    expect(snap.logTail).toHaveLength(3);
    expect(snap.logTail[2]).toBe("[out] line9");
  });

  it("logs(name, tail) clamps to the configured ring", () => {
    sup.start("worker");
    for (let i = 0; i < 5; i += 1) spawned[0].emitData("stdout", "x" + i + "\n");
    expect(sup.logs("worker", 2)).toHaveLength(2);
    expect(sup.logs("worker", 9999).length).toBeLessThanOrEqual(200);
  });

  it("snapshot() / logs() throw on unknown process names", () => {
    expect(() => sup.snapshot("nope" as never)).toThrow(/unknown_process/);
  });
});

describe("defaultProcessDefs", () => {
  it("emits a worker + critic def with sane env wiring", () => {
    const list = defaultProcessDefs({ cwd: "/r", workerPort: 9202, criticTriagePort: 9201, criticHealthPort: 9200 });
    expect(list.map((d) => d.name)).toEqual(["worker", "critic"]);
    const w = list[0];
    expect(w.args[0]).toBe("run");
    expect(w.args[1]).toBe("worker:dev");
    expect(w.env?.WORKER_OPERATOR_ENABLED).toBe("1");
    expect(w.env?.WORKER_OPERATOR_PORT).toBe("9202");
    expect(w.servesPort).toBe(9202);
    const c = list[1];
    expect(c.args[1]).toBe("critic:dev");
    expect(c.env?.CRITIC_TRIAGE_PORT).toBe("9201");
    expect(c.env?.CRITIC_HEALTH_PORT).toBe("9200");
    expect(c.servesPort).toBe(9201);
  });

  it("switches to compiled scripts in production mode", () => {
    const list = defaultProcessDefs({ cwd: "/r", production: true });
    expect(list[0].args[1]).toBe("worker:start");
    expect(list[1].args[1]).toBe("critic:start");
  });
});
