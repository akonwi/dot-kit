import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { KitError, ErrorCode } from "./kit-plugin.ts";
import { startTestPlugin, type TestKit } from "./kit-plugin-testing.ts";
import { setup } from "./plugin.ts";

// Experiments run with a system PATH so nothing optional, such as a glimpse
// dashboard, starts; every file goes to a temporary working directory.
process.env.PATH = "/usr/bin:/bin";
let cwd = "";
let kit: TestKit;
let busy = false;
let stopped = false;
let waitForAdmission: (() => Promise<void>) | undefined;

beforeEach(async () => {
  cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "autoresearch-test-")));
  busy = false;
  stopped = false;
  waitForAdmission = undefined;
  kit = await startTestPlugin(setup, {
    pluginId: "autoresearch",
    project: { cwd, git: null },
    respond: async (method) => {
      if (method === "kit/session/submit-message" && busy) {
        throw new KitError(ErrorCode.TryLater, "Session is busy", { reason: "session_busy" });
      }
      if (method === "kit/session/submit-message") await waitForAdmission?.();
      return undefined;
    },
  });
});

afterEach(async () => {
  if (!stopped) await kit.shutdown();
  rmSync(cwd, { recursive: true, force: true });
});

const text = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((part) => part.text ?? "").join("");

test("registers its command and tools", () => {
  expect(kit.commands.get("autoresearch")).toEqual({
    id: "autoresearch",
    description: "Start, stop, clear, or resume autoresearch mode",
    argName: "off|clear|goal",
  });
  expect([...kit.tools.keys()]).toEqual(["init_experiment", "run_experiment", "log_experiment"]);
  expect(kit.footer.size).toBe(0);
});

test("a goal starts the loop, experiments are logged, and completed turns resume it", async () => {
  await kit.runCommand("autoresearch", "make it faster");
  expect(kit.messages[0]?.text).toStartWith("Start autoresearch: make it faster");
  expect(kit.toasts.map((toast) => toast.title)).toContain("Autoresearch mode ON");
  expect(kit.footer.get("status")?.[0]).toEqual({ text: "🔬 autoresearch", style: { fg: "toolText", bold: true } });

  expect(text(await kit.callTool("init_experiment", { name: "Speed", metric_name: "total_ms" }))).toStartWith(
    '✅ Experiment initialized: "Speed"',
  );
  expect(text(await kit.callTool("run_experiment", { command: "echo METRIC total_ms=12" }))).toContain("total_ms");
  expect(
    text(await kit.callTool("log_experiment", { commit: "abc123", metric: 12, status: "keep", description: "Baseline" })),
  ).toContain("Baseline");

  const lines = readFileSync(path.join(cwd, "autoresearch.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(lines[0]).toEqual({ type: "config", name: "Speed", metricName: "total_ms", metricUnit: "", bestDirection: "lower" });
  expect(lines[1]).toMatchObject({ commit: "abc123", metric: 12, status: "keep", description: "Baseline" });
  expect(kit.footer.get("status")?.map((segment) => segment.text).join("")).toContain("1 runs 1 kept");

  await kit.emit("turn.completed", { sessionId: "session-test", turn: { id: "turn-1", messages: [] } });
  expect(kit.messages.at(-1)).toMatchObject({
    text: expect.stringContaining("Run the next autoresearch iteration now."),
    idempotencyKey: "autoresearch-resume-turn-1",
  });
});

test("a busy session queues the kickoff until the running turn completes", async () => {
  busy = true;
  await kit.runCommand("autoresearch", "make it faster");
  expect(kit.messages).toEqual([]);
  expect(kit.toasts.map((toast) => toast.title)).toContain("Autoresearch queued");

  busy = false;
  await kit.emit("turn.completed", { sessionId: "session-test", turn: { id: "turn_9", messages: [] } });
  expect(kit.messages).toEqual([
    { text: expect.stringMatching(/^Start autoresearch: make it faster/), idempotencyKey: "autoresearch-kickoff-turn_9" },
  ]);
});

test("clear deletes the log and the footer item", async () => {
  await kit.runCommand("autoresearch", "make it faster");
  await kit.callTool("init_experiment", { name: "Speed", metric_name: "total_ms" });
  expect(existsSync(path.join(cwd, "autoresearch.jsonl"))).toBe(true);
  await kit.runCommand("autoresearch", "clear");
  await kit.settle();
  expect(existsSync(path.join(cwd, "autoresearch.jsonl"))).toBe(false);
  expect(kit.footer.size).toBe(0);
});

const completeTurn = (id: string) => kit.emit("turn.completed", { sessionId: "session-test", turn: { id, messages: [] } });
const resumes = () => kit.messages.filter((message) => message.text.includes("Run the next autoresearch iteration now.")).length;

async function startThenStop() {
  await kit.runCommand("autoresearch", "make it faster");
  await kit.callTool("init_experiment", { name: "Speed", metric_name: "total_ms" });
  await kit.callTool("log_experiment", { commit: "a", metric: 12, status: "keep", description: "Baseline" });
  await kit.runCommand("autoresearch", "off");
}

test("after off, a rename or cwd change does not restart the loop", async () => {
  await startThenStop();
  // The turn that was running when the user stopped it logs one more experiment.
  await kit.callTool("log_experiment", { commit: "b", metric: 11, status: "keep", description: "In flight" });
  await completeTurn("turn-1");
  await kit.emit("session.changed", { id: "session-test", name: "Renamed" });
  await kit.emit("project.changed", { cwd, git: null });
  await completeTurn("turn-2");
  expect(resumes()).toBe(0);
});

test("after off, init_experiment does not restart the loop and says so", async () => {
  await startThenStop();
  const result = text(await kit.callTool("init_experiment", { name: "Speed", metric_name: "total_ms" }));
  expect(result).toContain("Autoresearch is off: the user stopped it.");
  await kit.callTool("log_experiment", { commit: "b", metric: 11, status: "keep", description: "Again" });
  await completeTurn("turn-1");
  expect(resumes()).toBe(0);
});

test("the goal command restarts the loop after off", async () => {
  await startThenStop();
  await kit.runCommand("autoresearch", "make it faster still");
  await kit.callTool("log_experiment", { commit: "b", metric: 11, status: "keep", description: "Resumed" });
  await completeTurn("turn-2");
  expect(resumes()).toBe(1);
});

test("a before/after measurement with init, run and log does not arm a loop", async () => {
  await kit.callTool("init_experiment", { name: "Speed", metric_name: "total_ms" });
  for (const metric of [12, 11]) {
    await kit.callTool("run_experiment", { command: `echo METRIC total_ms=${metric}` });
    await kit.callTool("log_experiment", { commit: "a", metric, status: "keep", description: "Measurement" });
  }
  await completeTurn("turn-1");
  expect(resumes()).toBe(0);
});

test("off while the goal command waits for its before hook cancels the kickoff", async () => {
  // A before hook that runs until the test removes its gate file.
  const gate = path.join(cwd, "hook-gate");
  writeFileSync(gate, "");
  mkdirSync(path.join(cwd, "autoresearch.hooks"));
  const hook = path.join(cwd, "autoresearch.hooks", "before.sh");
  writeFileSync(hook, `#!/bin/bash\nwhile [ -e ${JSON.stringify(gate)} ]; do sleep 0.02; done\n`);
  chmodSync(hook, 0o755);

  const starting = kit.runCommand("autoresearch", "make it faster");
  await new Promise((resolve) => setTimeout(resolve, 100));
  await kit.runCommand("autoresearch", "off");
  rmSync(gate);
  await starting;
  await completeTurn("turn-1");
  expect(kit.messages).toEqual([]);
  expect(kit.toasts.map((toast) => toast.title)).not.toContain("Autoresearch mode ON");
});


const logResult = () => kit.callTool("log_experiment", {
  commit: "a", metric: 12, status: "discard", description: "No improvement",
});
const init = () => kit.callTool("init_experiment", { name: "Speed", metric_name: "total_ms" });
const footerText = () => kit.footer.get("status")?.map((segment) => segment.text).join("");

test("a goal and a log call without init cannot cause a resume without a JSONL", async () => {
  await kit.runCommand("autoresearch", "make it faster");
  const result = await logResult();
  // Old versions wrote a result-only file. Remove it to exercise the missing-file
  // case at turn completion even with the old in-memory counter still set.
  const log = path.join(cwd, "autoresearch.jsonl");
  const wroteLog = existsSync(log);
  rmSync(log, { force: true });
  await kit.emit("session.changed", { id: "session-test", name: "Renamed" });
  await completeTurn("turn-1");
  await completeTurn("turn-2");
  expect(resumes()).toBe(0);
  expect(wroteLog).toBe(false);
  expect(text(result)).toContain("Initialize an experiment");
});

test("an initialized loop does not resume after moving to a directory with no state", async () => {
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  await logResult();
  const other = path.join(cwd, "other");
  mkdirSync(other);
  await kit.emit("project.changed", { cwd: other, git: null });
  await completeTurn("turn-1");
  expect(resumes()).toBe(0);
});

test("a turn with no new result does not keep receiving resumes", async () => {
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  await logResult();
  await completeTurn("turn-1");
  await completeTurn("turn-2");
  expect(resumes()).toBe(1);
});

test("by default, ten logged experiments exhaust the loop budget", async () => {
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  await logResult();
  await completeTurn("turn-1");
  const resume = kit.messages.at(-1)?.text;
  for (let i = 2; i < 10; i++) await logResult();
  const last = await logResult();
  await completeTurn("turn-2");
  expect(resumes()).toBe(1);
  expect(resume).toContain("1/10 experiments");
  expect(footerText()).toContain("10/10 experiments");
  expect(text(last)).toContain("Maximum experiments reached (10)");
  expect(text(await kit.callTool("run_experiment", { command: "echo not-run" }))).not.toContain("not-run");
});

test("maxIterations overrides the bound and unlogged executions count", async () => {
  writeFileSync(path.join(cwd, "autoresearch.config.json"), '{"maxIterations": 1}');
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  const run = (command: string) => kit.callTool("run_experiment", { command });
  expect(text(await run("echo first"))).toContain("first");
  expect(text(await run("echo second"))).toContain("Maximum experiments reached (1)");
  await logResult();
  await completeTurn("turn-1");
  expect(resumes()).toBe(0);
});

test.each(["active", "off", "queued"])("a fresh plugin generation never restores an %s loop", async (mode) => {
  if (mode === "queued") busy = true;
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  await logResult();
  if (mode === "off") await kit.runCommand("autoresearch", "off");
  await kit.shutdown();
  stopped = true;
  kit = await startTestPlugin(setup, { pluginId: "autoresearch", project: { cwd, git: null } });
  stopped = false;
  // A new measurement segment is still allowed; init must not re-arm the loop.
  await init();
  await logResult();
  await completeTurn("turn-1");
  expect(kit.messages).toEqual([]);
});

test.each(["off", "shutdown"])("%s cancels a running kickoff hook", async (action) => {
  const started = path.join(cwd, "started");
  const finished = path.join(cwd, "finished");
  mkdirSync(path.join(cwd, "autoresearch.hooks"));
  const hook = path.join(cwd, "autoresearch.hooks", "before.sh");
  writeFileSync(hook, `#!/bin/bash
touch ${JSON.stringify(started)}
sleep 0.5
touch ${JSON.stringify(finished)}
`, { mode: 0o755 });
  const kickingOff = kit.runCommand("autoresearch", "make it faster").catch(() => {});
  for (let i = 0; i < 40 && !existsSync(started); i++) await Bun.sleep(10);
  expect(existsSync(started)).toBe(true);
  if (action === "off") await kit.runCommand("autoresearch", "off");
  else { await kit.shutdown(); stopped = true; }
  await Bun.sleep(550);
  expect(existsSync(finished)).toBe(false);
  expect(kit.messages).toEqual([]);
  if (!stopped) await kickingOff;
});

test("a deleted config cannot earn a resume, even without a context change", async () => {
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  await logResult();
  writeFileSync(path.join(cwd, "autoresearch.jsonl"), '{"run":1,"metric":12}\n');
  await completeTurn("turn-1");
  expect(resumes()).toBe(0);
});

test("a completed turn from another session cannot spend this session's progress", async () => {
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  await logResult();
  await kit.emit("turn.completed", { sessionId: "another-session", turn: { id: "foreign_turn", messages: [] } });
  expect(resumes()).toBe(0);
  await completeTurn("turn-1");
  expect(resumes()).toBe(1);
});

test("a different session can see a worktree's saved results but cannot inherit its loop", async () => {
  const worktree = path.join(cwd, "worktree");
  mkdirSync(worktree);
  await kit.emit("project.changed", { cwd: worktree, git: null });
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  await logResult();
  const other = await startTestPlugin(setup, {
    pluginId: "autoresearch", project: { cwd, git: null }, session: { id: "other", name: null },
  });
  const completeOther = (id: string) => other.emit("turn.completed", { sessionId: "other", turn: { id, messages: [] } });
  try {
    expect(text(await other.callTool("run_experiment", { command: "echo METRIC total_ms=12" }))).toContain("Parsed metrics:");
    expect(existsSync(path.join(cwd, "autoresearch.jsonl"))).toBe(false);
    await completeOther("turn-1");
    await other.emit("project.changed", { cwd: worktree, git: null });
    await other.emit("session.changed", { id: "other", name: "Renamed" });
    expect(other.footer.get("status")?.map(({ text }) => text).join("")).toContain("1 runs");
    await other.callTool("log_experiment", { commit: "a", metric: 12, status: "discard", description: "Manual log" });
    await completeOther("turn-2");
    expect(other.messages).toEqual([]);
    await completeTurn("turn-1");
    expect(resumes()).toBe(1);
  } finally {
    await other.shutdown();
  }
});

test("a user taking over a turn does not get a delayed resume", async () => {
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  await logResult();
  busy = true;
  await completeTurn("turn-1");
  busy = false;
  await completeTurn("turn-2");
  expect(resumes()).toBe(0);
});

test("a new segment cannot refill an active loop's budget", async () => {
  writeFileSync(path.join(cwd, "autoresearch.config.json"), '{"maxIterations": 2}');
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  await logResult();
  await init();
  expect(text(await logResult())).toContain("Maximum experiments reached (2)");
  await completeTurn("turn-1");
  expect(resumes()).toBe(0);
});

test("off cancels the benchmark process group, even if it ignores TERM", async () => {
  const started = path.join(cwd, "started");
  const finished = path.join(cwd, "finished");
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  const running = kit.callTool("run_experiment", {
    command: `trap '' TERM; touch ${JSON.stringify(started)}; sleep 0.5; touch ${JSON.stringify(finished)}`,
  }).catch(() => null);
  for (let i = 0; i < 40 && !existsSync(started); i++) await Bun.sleep(10);
  expect(existsSync(started)).toBe(true);
  await kit.runCommand("autoresearch", "off");
  expect(await running).toBeNull();
  expect(existsSync(finished)).toBe(false);
  await completeTurn("turn-1");
  expect(resumes()).toBe(0);
});

test("an unrelated completion in the same session cannot steal a resume", async () => {
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  await logResult();
  await completeTurn("unrelated-turn");
  expect(resumes()).toBe(0);
  await completeTurn("turn-1");
  expect(resumes()).toBe(1);
});

test("the turn already in progress cannot consume a queued kickoff", async () => {
  writeFileSync(path.join(cwd, "autoresearch.config.json"), '{"maxIterations": 1}');
  busy = true;
  await kit.runCommand("autoresearch", "make it faster");
  expect(text(await kit.callTool("run_experiment", { command: "echo standalone" }))).toContain("standalone");
  // A result from the existing user turn must not clear the queued kickoff.
  await init();
  await logResult();
  busy = false;
  await completeTurn("original-user-turn");
  expect(kit.messages[0]?.text).toStartWith("Start autoresearch: make it faster");
  expect(resumes()).toBe(0);
});

test("a new user turn disarms an old loop if its completion was omitted", async () => {
  await kit.runCommand("autoresearch", "make it faster");
  await init();
  await logResult();
  await kit.emit("turn.started", { sessionId: "session-test", turnId: "user-turn" });
  expect(footerText()).toContain("off");
  await completeTurn("user-turn");
  expect(resumes()).toBe(0);
});

test.each([false, true])("a saved result counts after reinit before the first resumed run (queued: %s)", async (queued) => {
  writeFileSync(path.join(cwd, "autoresearch.config.json"), '{"maxIterations": 1}');
  await init();
  if (!queued) await logResult();
  busy = queued;
  await kit.runCommand("autoresearch", "make it faster");
  if (queued) {
    await logResult();
    busy = false;
    await completeTurn("original-user-turn");
  }
  await init();
  expect(text(await kit.callTool("run_experiment", { command: "echo extra-run" }))).toContain("Maximum experiments reached (1)");
  expect(kit.messages[0]?.text).toContain("1/1 experiments");
});

test("reinit during kickoff admission preserves the budget promised in the kickoff", async () => {
  writeFileSync(path.join(cwd, "autoresearch.config.json"), '{"maxIterations": 1}');
  await init();
  await logResult();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  waitForAdmission = () => {
    entered.resolve();
    return release.promise;
  };
  const kickoff = kit.runCommand("autoresearch", "make it faster");
  try {
    await entered.promise;
    await init();
  } finally {
    release.resolve();
    await kickoff;
  }
  expect(kit.messages[0]?.text).toContain("1/1 experiments");
  expect(text(await kit.callTool("run_experiment", { command: "echo extra-run" }))).toContain("Maximum experiments reached (1)");
});
