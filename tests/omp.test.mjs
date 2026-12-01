import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildPiArgs, normalizeBackend, runPiTurn } from "../plugins/pi/scripts/lib/pi.mjs";
import { initGitRepo, makeTempDir, run, withFakeOmp, withFakePi } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "pi", "scripts", "pi-companion.mjs");

// The shape omp v19 emits: a session record, message_end per message, and agent_end (no agent_settled) at the end.
const ompScript = (id = "01a2-omp", text = "ok", stopReason = "stop", extra = {}) => [
  { type: "session", version: 3, id, cwd: "/x" },
  { type: "agent_start" },
  { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "README.md" } },
  { type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: {}, isError: false },
  { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason, usage: { input: 1, output: 1, cost: { total: 0 } }, ...extra } },
  { type: "agent_end", isTerminal: true, yielded: true }
];

function setup() {
  const repo = makeTempDir();
  initGitRepo(repo);
  const dataDir = makeTempDir();
  const argvFile = path.join(makeTempDir(), "argv.json");
  return { repo, argvFile, base: { CLAUDE_PLUGIN_DATA: dataDir, PI_COMPANION_SESSION_ID: "claude-1", FAKE_PI_ARGV_FILE: argvFile } };
}

const companion = (args, { cwd, env }) => run(process.execPath, [SCRIPT, ...args], { cwd, env });
const readArgv = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const after = (argv, flag) => argv[argv.indexOf(flag) + 1];

test("normalizeBackend accepts pi and omp only", () => {
  assert.equal(normalizeBackend("OMP"), "omp");
  assert.equal(normalizeBackend(""), null);
  assert.throws(() => normalizeBackend("codex"), /Unsupported backend "codex"/);
});

test("buildPiArgs omp: read-only run with limits", () => {
  assert.deepEqual(
    buildPiArgs({ backend: "omp", prompt: "p", model: "openrouter/z-ai/glm-latest", thinking: "high", tools: "read-only", piSessionId: "job-1", maxTime: "10m", maxCost: "0.5" }),
    ["--mode", "json", "-p", "--model", "openrouter/z-ai/glm-latest", "--thinking", "high", "--no-tools", "--tools", "read,grep,glob", "--max-time", "10m", "--max-cost", "0.5", "--", "p"]
  );
});

test("buildPiArgs omp: a fresh write run passes no session flag; a resume passes --resume", () => {
  assert.deepEqual(buildPiArgs({ backend: "omp", prompt: "p", tools: "write", piSessionId: "job-1" }), ["--mode", "json", "-p", "--", "p"]);
  assert.deepEqual(buildPiArgs({ backend: "omp", prompt: "p", tools: "write", piSessionId: "01a2", resume: true }),
    ["--mode", "json", "-p", "--resume", "01a2", "--", "p"]);
});

test("buildPiArgs omp: a leading @ stays as text", () => {
  assert.deepEqual(buildPiArgs({ backend: "omp", prompt: "@README.md" }).slice(-2), ["--", "@README.md"]);
});

test("buildPiArgs pi: unchanged by omp-only options", () => {
  assert.deepEqual(buildPiArgs({ prompt: "p", tools: "read-only", piSessionId: "s1", resume: true, maxTime: "1m", maxCost: "1" }),
    ["--mode", "json", "--tools", "read,grep,find,ls", "--session-id", "s1", "--", "p"]);
});

test("runPiTurn omp: agent_end run completes with session id, tools and final text", async () => {
  const sessions = [];
  const progress = [];
  const r = await withFakeOmp({ FAKE_PI_SCRIPT: JSON.stringify(ompScript("sess-1", "done")) }, (env) =>
    runPiTurn({ backend: "omp", cwd: process.cwd(), prompt: "go", tools: "write", env, onSession: (id) => sessions.push(id), onProgress: (m) => progress.push(m) }));
  assert.equal(r.status, "completed");
  assert.equal(r.piSessionId, "sess-1");
  assert.equal(r.finalText, "done");
  assert.deepEqual(r.toolCalls, [{ name: "read", args: { path: "README.md" }, isError: false }]);
  assert.deepEqual(sessions, ["sess-1"]);
  assert.deepEqual(progress, ["omp: read"]);
});

test("runPiTurn omp: --max-time deadline (stopReason aborted, exit 1) is reported as aborted", async () => {
  const script = ompScript("sess-2", "", "aborted", { errorMessage: "Deadline exceeded" });
  const r = await withFakeOmp({ FAKE_PI_SCRIPT: JSON.stringify(script), FAKE_PI_EXIT: "1" }, (env) =>
    runPiTurn({ backend: "omp", cwd: process.cwd(), prompt: "go", tools: "write", env }));
  assert.equal(r.status, "aborted");
  assert.equal(r.errorMessage, "Deadline exceeded");
});

test("runPiTurn omp: a run that ends on a tool call (deadline during a tool, exit 0) is failed", async () => {
  const script = [
    { type: "session", id: "sess-3" },
    { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "eval", arguments: {} }], stopReason: "toolUse" } },
    { type: "message_end", message: { role: "toolResult", toolCallId: "c1", toolName: "eval", content: [{ type: "text", text: "[eval cell timed out]" }] } },
    { type: "agent_end", isTerminal: true, yielded: true }
  ];
  const r = await withFakeOmp({ FAKE_PI_SCRIPT: JSON.stringify(script) }, (env) =>
    runPiTurn({ backend: "omp", cwd: process.cwd(), prompt: "go", tools: "write", env }));
  assert.equal(r.status, "failed");
  assert.equal(r.exitCode, 0);
  assert.match(r.errorMessage, /without a final reply/);
  const empty = await withFakeOmp({ FAKE_PI_SCRIPT: JSON.stringify([{ type: "session", id: "s4" }, { type: "agent_end", isTerminal: true }]) }, (env) =>
    runPiTurn({ backend: "omp", cwd: process.cwd(), prompt: "go", tools: "write", env }));
  assert.equal(empty.status, "failed");
  const silent = await withFakeOmp({ FAKE_PI_SCRIPT: "[]", FAKE_PI_EXIT: "2" }, (env) =>
    runPiTurn({ backend: "omp", cwd: process.cwd(), prompt: "go", tools: "write", piSessionId: "job-1", env }));
  assert.equal(silent.piSessionId, null);
  assert.match(empty.errorMessage, /last stopReason: none/);
});

test("runPiTurn timeoutMs kills a run that does not finish and reports it failed", async () => {
  const t0 = Date.now();
  const r = await withFakeOmp({ FAKE_PI_SCRIPT: "[]", FAKE_PI_SLEEP: "30000" }, (env) =>
    runPiTurn({ backend: "omp", cwd: process.cwd(), prompt: "go", tools: "read-only", timeoutMs: 1500, env }));
  assert.equal(r.status, "failed");
  assert.match(r.errorMessage, /Timed out after 2s/);
  assert.ok(Date.now() - t0 < 20000);
});

test("setup stores the omp backend and limits; tasks then run omp with them", async () => {
  const { repo, argvFile, base } = setup();
  await withFakeOmp({ ...base, FAKE_PI_SCRIPT: JSON.stringify(ompScript()) }, (env) => {
    const configured = companion(["setup", "--backend", "omp", "--model", "openrouter/z-ai/glm-latest", "--max-time", "10m", "--max-cost", "0.5", "--json"], { cwd: repo, env });
    assert.equal(configured.status, 0, configured.stderr);
    const report = JSON.parse(configured.stdout);
    assert.equal(report.backend, "omp");
    assert.equal(report.pi.available, true);
    assert.equal(report.auth.checked, false);
    assert.equal(report.ready, true);
    assert.equal(report.maxTime, "10m");
    assert.equal(report.maxCost, "0.5");

    const result = companion(["task", "--write", "x", "--json"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const argv = readArgv(argvFile);
    assert.deepEqual(argv.slice(0, 3), ["--mode", "json", "-p"]);
    assert.equal(after(argv, "--model"), "openrouter/z-ai/glm-latest");
    assert.equal(after(argv, "--max-time"), "10m");
    assert.equal(after(argv, "--max-cost"), "0.5");
    assert.ok(!argv.includes("--session-id"));
    assert.ok(!argv.includes("--resume"));

    const override = companion(["task", "--write", "--max-time", "1h", "y", "--json"], { cwd: repo, env });
    assert.equal(override.status, 0, override.stderr);
    assert.equal(after(readArgv(argvFile), "--max-time"), "1h");

    const cleared = companion(["setup", "--max-time", "none", "--json"], { cwd: repo, env });
    assert.equal(JSON.parse(cleared.stdout).maxTime, null);
    companion(["task", "--write", "z", "--json"], { cwd: repo, env });
    assert.ok(!readArgv(argvFile).includes("--max-time"));
  });
});

test("setup --probe sends a read-only test prompt to omp", async () => {
  const { repo, argvFile, base } = setup();
  await withFakeOmp({ ...base, FAKE_PI_SCRIPT: JSON.stringify(ompScript("p", "OK")) }, (env) => {
    const result = companion(["setup", "--backend", "omp", "--probe", "--json"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.auth.checked, true);
    assert.equal(report.auth.ok, true);
    const argv = readArgv(argvFile);
    assert.ok(argv.includes("--no-tools"));
    assert.equal(after(argv, "--max-time"), "60");
  });
  await withFakeOmp({ ...base, FAKE_PI_SCRIPT: "[]", FAKE_PI_EXIT: "1" }, (env) => {
    const report = JSON.parse(companion(["setup", "--probe", "--json"], { cwd: repo, env }).stdout);
    assert.equal(report.auth.ok, false);
    assert.equal(report.ready, false);
  });
});

test("setup rejects an unknown backend and bad limits", () => {
  const { repo, base } = setup();
  const env = { ...process.env, ...base };
  assert.match(companion(["setup", "--backend", "codex"], { cwd: repo, env }).stderr, /Unsupported backend/);
  assert.match(companion(["setup", "--max-cost", "-1"], { cwd: repo, env }).stderr, /Unsupported --max-cost/);
  assert.match(companion(["setup", "--max-time", "soon"], { cwd: repo, env }).stderr, /Unsupported --max-time/);
  // The forms omp 19.2.1 rejected when tried: ms, uppercase units, compound durations, zero.
  for (const bad of ["500ms", "10M", "1h30m", "0", "0s"]) {
    assert.match(companion(["setup", "--max-time", bad], { cwd: repo, env }).stderr, /Unsupported --max-time/, bad);
  }
  // The forms it accepted.
  for (const good of ["600", "0.5", "30s", "2.5m", "1.5h"]) {
    const result = companion(["setup", "--max-time", good, "--json"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).maxTime, good);
  }
});

test("provider and model are stored per backend", async () => {
  const { repo, argvFile, base } = setup();
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(ompScript()) }, (env) => {
    assert.equal(companion(["setup", "--provider", "zai", "--model", "glm-5", "--json"], { cwd: repo, env }).status, 0);
    // Default pi with --backend omp: Pi's provider/model must not reach omp.
    return withFakeOmp({ ...base, FAKE_PI_SCRIPT: JSON.stringify(ompScript()) }, (ompEnv) => {
      assert.equal(companion(["task", "--backend", "omp", "x", "--json"], { cwd: repo, env: ompEnv }).status, 0);
      const ompArgv = readArgv(argvFile);
      assert.ok(!ompArgv.includes("--model") && !ompArgv.includes("--provider"), JSON.stringify(ompArgv));

      const configured = JSON.parse(companion(["setup", "--backend", "omp", "--model", "openrouter/z-ai/glm-latest", "--json"], { cwd: repo, env: ompEnv }).stdout);
      assert.equal(configured.model, "openrouter/z-ai/glm-latest");
      assert.equal(configured.provider, null);
      assert.equal(companion(["task", "y", "--json"], { cwd: repo, env: ompEnv }).status, 0);
      assert.equal(after(readArgv(argvFile), "--model"), "openrouter/z-ai/glm-latest");
    });
  });
  // Pi's settings survive configuring omp.
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(ompScript()) }, (env) => {
    assert.equal(companion(["task", "--backend", "pi", "z", "--json"], { cwd: repo, env }).status, 0);
    const argv = readArgv(argvFile);
    const i = argv.indexOf("--provider");
    assert.deepEqual(argv.slice(i, i + 4), ["--provider", "zai", "--model", "glm-5"]);
    const piReport = JSON.parse(companion(["setup", "--backend", "pi", "--json"], { cwd: repo, env }).stdout);
    assert.equal(piReport.model, "glm-5");
  });
});

test("--max-time is refused for the pi backend", async () => {
  const { repo, base } = setup();
  await withFakePi({ ...base, FAKE_PI_SCRIPT: "[]" }, (env) => {
    const result = companion(["task", "--max-time", "10m", "x", "--json"], { cwd: repo, env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /need the omp backend/);
  });
});

test("review --backend omp runs omp read-only without touching the pi default", async () => {
  const { repo, argvFile, base } = setup();
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  const text = '```json\n{"verdict":"approve","summary":"fine","findings":[],"next_steps":[]}\n```';
  await withFakeOmp({ ...base, FAKE_PI_SCRIPT: JSON.stringify(ompScript("r1", text)) }, (env) => {
    const result = companion(["review", "--backend", "omp", "--json"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.piSessionId, "r1");
    assert.deepEqual(out.result.findings, []);
    const argv = readArgv(argvFile);
    assert.equal(after(argv, "--tools"), "read,grep,glob");
    assert.ok(argv.includes("--no-tools"));
    assert.ok(!argv.includes("--session-id"));
    const status = JSON.parse(companion(["status", "--json"], { cwd: repo, env }).stdout);
    assert.equal(status.latestFinished.backend, "omp");
    assert.equal(status.latestFinished.title, "omp Review");
    const report = JSON.parse(companion(["setup", "--json"], { cwd: repo, env }).stdout);
    assert.equal(report.backend, "pi");
  });
});

test("--resume-last with omp continues the omp session and never a pi one", async () => {
  const { repo, argvFile, base } = setup();
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify([{ type: "session", id: "pi-sess" }, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } }]) }, (env) => {
    assert.equal(companion(["task", "--write", "a", "--json"], { cwd: repo, env }).status, 0);
  });
  await withFakeOmp({ ...base, FAKE_PI_SCRIPT: JSON.stringify(ompScript("omp-sess")) }, (env) => {
    const none = companion(["task", "--backend", "omp", "--resume-last", "b", "--json"], { cwd: repo, env });
    assert.notEqual(none.status, 0);
    assert.match(none.stderr, /No previous omp task session/);
    const candidate = JSON.parse(companion(["task-resume-candidate", "--backend", "omp", "--json"], { cwd: repo, env }).stdout);
    assert.equal(candidate.available, false);

    assert.equal(companion(["task", "--backend", "omp", "--write", "c", "--json"], { cwd: repo, env }).status, 0);
    const second = companion(["task", "--backend", "omp", "--resume-last", "d", "--json"], { cwd: repo, env });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(after(readArgv(argvFile), "--resume"), "omp-sess");
    const result = companion(["result"], { cwd: repo, env });
    assert.match(result.stdout, /Resume in omp: omp --resume omp-sess/);
  });
  await withFakePi({ ...base, FAKE_PI_SCRIPT: "[]" }, (env) => {
    const candidate = JSON.parse(companion(["task-resume-candidate", "--json"], { cwd: repo, env }).stdout);
    assert.equal(candidate.candidate.piSessionId, "pi-sess");
  });
});

async function waitFor(predicate, { timeoutMs = 20000, intervalMs = 100 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

// The worker rewrites state.json non-atomically, so a status read can race it and fail; poll instead of trusting one read.
function statusJob(repo, env, jobId) {
  try { return JSON.parse(companion(["status", jobId, "--json"], { cwd: repo, env }).stdout).job; } catch { return null; }
}

test("background omp task records its session id and can be cancelled", async () => {
  const { repo, base } = setup();
  const pidFile = path.join(makeTempDir(), "pid");
  await withFakeOmp({ ...base, FAKE_PI_SCRIPT: JSON.stringify(ompScript("bg-sess")) }, async (env) => {
    const launched = companion(["task", "--backend", "omp", "--background", "--write", "x", "--json"], { cwd: repo, env });
    assert.equal(launched.status, 0, launched.stderr);
    const { jobId } = JSON.parse(launched.stdout);
    const job = await waitFor(() => { const j = statusJob(repo, env, jobId); return j?.status === "completed" && j; }, { timeoutMs: 30000 });
    assert.equal(job.piSessionId, "bg-sess");
  });
  await withFakeOmp({ ...base, FAKE_PI_SCRIPT: JSON.stringify([{ type: "session", id: "slow" }]), FAKE_PI_SLEEP: "30000", FAKE_PI_PID_FILE: pidFile }, async (env) => {
    const launched = companion(["task", "--backend", "omp", "--background", "x", "--json"], { cwd: repo, env });
    const { jobId } = JSON.parse(launched.stdout);
    await waitFor(() => fs.existsSync(pidFile));
    await waitFor(() => statusJob(repo, env, jobId)?.piSessionId === "slow");
    const cancelled = companion(["cancel", jobId, "--json"], { cwd: repo, env });
    assert.equal(cancelled.status, 0, cancelled.stderr);
    assert.equal(JSON.parse(cancelled.stdout).status, "cancelled");
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  });
});
