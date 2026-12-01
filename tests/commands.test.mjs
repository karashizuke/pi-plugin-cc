import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { initGitRepo, makeTempDir, run, withFakePi } from "./helpers.mjs";
import { listJobs, readJobFile, resolveJobFile, resolveJobsDir, upsertJob, writeJobFile } from "../plugins/pi/scripts/lib/state.mjs";
import { createJobProgressUpdater } from "../plugins/pi/scripts/lib/tracked-jobs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "pi", "scripts", "pi-companion.mjs");

const okScript = (id = "s1", text = "ok") => [
  { type: "session", id },
  { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } },
  { type: "agent_settled", aborted: false }
];

async function waitFor(predicate, { timeoutMs = 10000, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

function setup() {
  const repo = makeTempDir();
  initGitRepo(repo);
  const dataDir = makeTempDir();
  const argvFile = path.join(makeTempDir(), "argv.json");
  return { repo, argvFile, base: { CLAUDE_PLUGIN_DATA: dataDir, PI_COMPANION_SESSION_ID: "claude-1", FAKE_PI_ARGV_FILE: argvFile } };
}

function companion(args, { cwd, env }) {
  return run(process.execPath, [SCRIPT, ...args], { cwd, env });
}

const readArgv = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test("task --write uses default tools", async () => {
  const { repo, argvFile, base } = setup();
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(okScript()) }, (env) => {
    const result = companion(["task", "--write", "fix it", "--json"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    const argv = readArgv(argvFile);
    assert.ok(argv.includes("--session-id"));
    assert.ok(!argv.includes("--tools"));
    assert.equal(argv.at(-1), "fix it");
    assert.equal(out.status, "completed");
  });
});

test("task without --write is read-only", async () => {
  const { repo, argvFile, base } = setup();
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(okScript()) }, (env) => {
    const result = companion(["task", "look", "--json"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const argv = readArgv(argvFile);
    assert.equal(argv[argv.indexOf("--tools") + 1], "read,grep,find,ls");
  });
});

test("--resume-last reuses the Pi session", async () => {
  const { repo, argvFile, base } = setup();
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(okScript("p1")) }, (env) => {
    const first = companion(["task", "--write", "a", "--json"], { cwd: repo, env });
    assert.equal(first.status, 0, first.stderr);
    const second = companion(["task", "--resume-last", "b", "--json"], { cwd: repo, env });
    assert.equal(second.status, 0, second.stderr);
    const argv = readArgv(argvFile);
    assert.equal(argv[argv.indexOf("--session-id") + 1], "p1");
  });
});

test("--resume-last is scoped to the Claude session", async () => {
  const { repo, argvFile, base } = setup();
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(okScript("p1")) }, (env) => {
    const first = companion(["task", "--write", "a", "--json"], { cwd: repo, env });
    assert.equal(first.status, 0, first.stderr);
    fs.rmSync(argvFile, { force: true });
    const second = companion(["task", "--resume-last", "b", "--json"], {
      cwd: repo,
      env: { ...env, PI_COMPANION_SESSION_ID: "claude-2" }
    });
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /No previous Pi task session/);
  });
});

test("review parses findings", async () => {
  const { repo, argvFile, base } = setup();
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  const text = '```json\n{"verdict":"approve","findings":[]}\n```';
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(okScript("r1", text)) }, (env) => {
    const result = companion(["review", "--json"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.deepEqual(out.result.findings, []);
    const argv = readArgv(argvFile);
    assert.equal(argv[argv.indexOf("--tools") + 1], "read,grep,find,ls");
  });
});

test("setup reports missing pi", () => {
  const { repo, base } = setup();
  const result = companion(["setup", "--json"], { cwd: repo, env: { ...process.env, ...base, PATH: makeTempDir() } });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.pi.available, false);
});

test("setup stores defaults", async () => {
  const { repo, argvFile, base } = setup();
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(okScript()) }, (env) => {
    const configured = companion(["setup", "--provider", "zai", "--model", "glm-5", "--json"], { cwd: repo, env });
    assert.equal(configured.status, 0, configured.stderr);
    const result = companion(["task", "x", "--json"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const argv = readArgv(argvFile);
    const i = argv.indexOf("--provider");
    assert.deepEqual(argv.slice(i, i + 4), ["--provider", "zai", "--model", "glm-5"]);
  });
});

test("background task completes", async () => {
  const { repo, base } = setup();
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(okScript()) }, (env) => {
    const launched = companion(["task", "--background", "--write", "x", "--json"], { cwd: repo, env });
    assert.equal(launched.status, 0, launched.stderr);
    const { jobId } = JSON.parse(launched.stdout);
    const status = companion(["status", jobId, "--wait", "--timeout-ms", "20000", "--poll-interval-ms", "100", "--json"], { cwd: repo, env });
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).job.status, "completed");
  });
});

test("cancel terminates", async () => {
  const { repo, base } = setup();
  const pidFile = path.join(makeTempDir(), "pid");
  await withFakePi({ ...base, FAKE_PI_SCRIPT: "[]", FAKE_PI_SLEEP: "30000", FAKE_PI_PID_FILE: pidFile }, async (env) => {
    const launched = companion(["task", "--background", "x", "--json"], { cwd: repo, env });
    assert.equal(launched.status, 0, launched.stderr);
    const { jobId } = JSON.parse(launched.stdout);
    const pid = Number(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")));
    const cancelled = companion(["cancel", jobId, "--json"], { cwd: repo, env });
    assert.equal(cancelled.status, 0, cancelled.stderr);
    assert.equal(JSON.parse(cancelled.stdout).status, "cancelled");
    const isAlive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    await waitFor(() => !isAlive());
    assert.throws(() => process.kill(pid, 0));
    const status = companion(["status", jobId, "--json"], { cwd: repo, env });
    assert.equal(JSON.parse(status.stdout).job.status, "cancelled");
  });
});

test("--effort none maps to --thinking off and unknown efforts are rejected", async () => {
  const { repo, argvFile, base } = setup();
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(okScript()) }, (env) => {
    const result = companion(["task", "--effort", "none", "x", "--json"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const argv = readArgv(argvFile);
    assert.equal(argv[argv.indexOf("--thinking") + 1], "off");
    const bad = companion(["task", "--effort", "turbo", "x", "--json"], { cwd: repo, env });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Unsupported reasoning effort "turbo"/);
  });
});

test("review returns raw text when structured output cannot be parsed", async () => {
  const { repo, base } = setup();
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(okScript("r1", "looks fine to me")) }, (env) => {
    const result = companion(["review"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Could not parse structured output/);
    assert.match(result.stdout, /looks fine to me/);
  });
});

function commitAndModify(repo) {
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
}

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("cancel terminates a foreground run and keeps it cancelled", async () => {
  const { repo, base } = setup();
  const pidFile = path.join(makeTempDir(), "pid");
  await withFakePi({ ...base, FAKE_PI_SCRIPT: "[]", FAKE_PI_SLEEP: "30000", FAKE_PI_PID_FILE: pidFile }, async (env) => {
    const child = spawn(process.execPath, [SCRIPT, "task", "x", "--json"], { cwd: repo, env, stdio: "ignore" });
    const exited = new Promise((resolve) => child.on("exit", resolve));
    const pid = Number(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")));
    const job = await waitFor(() => {
      const report = JSON.parse(companion(["status", "--json"], { cwd: repo, env }).stdout);
      return report.running.find((entry) => entry.pid === pid);
    });
    const cancelled = companion(["cancel", job.id, "--json"], { cwd: repo, env });
    assert.equal(cancelled.status, 0, cancelled.stderr);
    const out = JSON.parse(cancelled.stdout);
    assert.equal(out.status, "cancelled");
    assert.equal(out.delivered, true);
    await waitFor(() => !isAlive(pid));
    await exited;
    const status = JSON.parse(companion(["status", job.id, "--json"], { cwd: repo, env }).stdout);
    assert.equal(status.job.status, "cancelled");
  });
});

test("review rejects focus text", async () => {
  const { repo, base } = setup();
  commitAndModify(repo);
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(okScript()) }, (env) => {
    const result = companion(["review", "check auth", "--json"], { cwd: repo, env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /\/pi:adversarial-review check auth/);
  });
});

test("task-worker refuses a stored job from another workspace", async () => {
  const { repo, argvFile, base } = setup();
  const previous = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = base.CLAUDE_PLUGIN_DATA;
  try {
    writeJobFile(repo, "task-planted", {
      id: "task-planted",
      workspaceRoot: makeTempDir(),
      request: { cwd: repo, prompt: "planted", write: true, jobId: "task-planted" }
    });
  } finally {
    if (previous == null) delete process.env.CLAUDE_PLUGIN_DATA; else process.env.CLAUDE_PLUGIN_DATA = previous;
  }
  await withFakePi({ ...base, FAKE_PI_SCRIPT: JSON.stringify(okScript()) }, (env) => {
    const result = companion(["task-worker", "--cwd", repo, "--job-id", "task-planted"], { cwd: repo, env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /workspace/i);
    assert.equal(fs.existsSync(argvFile), false);
  });
});

test("SIGTERM to a foreground companion also kills Pi", { skip: process.platform === "win32" && "Windows has no catchable SIGTERM" }, async () => {
  const { repo, base } = setup();
  const pidFile = path.join(makeTempDir(), "pid");
  await withFakePi({ ...base, FAKE_PI_SCRIPT: "[]", FAKE_PI_SLEEP: "30000", FAKE_PI_PID_FILE: pidFile }, async (env) => {
    const child = spawn(process.execPath, [SCRIPT, "task", "x", "--json"], { cwd: repo, env, stdio: "ignore" });
    const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
    const pid = Number(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")));
    await waitFor(() => {
      const report = JSON.parse(companion(["status", "--json"], { cwd: repo, env }).stdout);
      return report.running.some((entry) => entry.pid === pid);
    });
    child.kill("SIGTERM");
    await waitFor(() => !isAlive(pid), { timeoutMs: 2000 });
    assert.equal((await exited).code, 143);
    const report = JSON.parse(companion(["status", "--json"], { cwd: repo, env }).stdout);
    assert.equal(report.running.length, 0);
    assert.equal(report.latestFinished.status, "failed");
    assert.match(report.latestFinished.errorMessage, /SIGTERM/);
    const resumed = companion(["task", "--resume-last", "go on", "--json"], { cwd: repo, env: { ...env, FAKE_PI_SLEEP: "" } });
    assert.doesNotMatch(resumed.stderr, /still running/);
  });
});

function withPluginData(dir, fn) {
  const previous = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = dir;
  try { return fn(); } finally {
    if (previous == null) delete process.env.CLAUDE_PLUGIN_DATA; else process.env.CLAUDE_PLUGIN_DATA = previous;
  }
}

test("cancel of a running job whose process is gone marks it cancelled", async () => {
  const { repo, base } = setup();
  const deadPid = run(process.execPath, ["-e", ""]).pid;
  withPluginData(base.CLAUDE_PLUGIN_DATA, () => {
    const record = { id: "task-stale", status: "running", phase: "running", pid: deadPid, jobClass: "task", workspaceRoot: repo, sessionId: "claude-1" };
    writeJobFile(repo, "task-stale", record);
    upsertJob(repo, record);
  });
  await withFakePi(base, (env) => {
    const result = companion(["cancel", "task-stale", "--json"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.status, "cancelled");
    assert.equal(out.delivered, false);
    const status = JSON.parse(companion(["status", "task-stale", "--json"], { cwd: repo, env }).stdout);
    assert.equal(status.job.status, "cancelled");
  });
});

test("progress after cancel does not overwrite the cancelled phase", () => {
  const { repo, base } = setup();
  withPluginData(base.CLAUDE_PLUGIN_DATA, () => {
    const record = { id: "task-c", status: "cancelled", phase: "cancelled", workspaceRoot: repo };
    writeJobFile(repo, "task-c", record);
    upsertJob(repo, record);
    createJobProgressUpdater(repo, "task-c")({ message: "Pi error: killed", phase: "failed" });
    assert.equal(readJobFile(resolveJobFile(repo, "task-c")).phase, "cancelled");
  });
});

// Windows runs of the full suite can take well over 10s to start the background worker and fake pi.
test("SessionEnd cleanup is not undone when the killed run finishes", async () => {
  const { repo, base } = setup();
  const pidFile = path.join(makeTempDir(), "pid");
  const hook = path.join(ROOT, "plugins", "pi", "scripts", "session-lifecycle-hook.mjs");
  await withFakePi({ ...base, FAKE_PI_SCRIPT: "[]", FAKE_PI_SLEEP: "30000", FAKE_PI_PID_FILE: pidFile }, async (env) => {
    const launched = companion(["task", "--background", "x", "--json"], { cwd: repo, env });
    assert.equal(launched.status, 0, launched.stderr);
    const pid = Number(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8"), { timeoutMs: 30000 }));
    // Wait until the job points at Pi, so the hook kills Pi rather than racing the worker's own state writes.
    await waitFor(() => listJobsEnv(base.CLAUDE_PLUGIN_DATA, repo).some((j) => j[2] === pid), { timeoutMs: 30000 });
    const ended = run(process.execPath, [hook, "SessionEnd"], { cwd: repo, env, input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "claude-1", cwd: repo }) });
    assert.equal(ended.status, 0, ended.stderr);
    const isAlive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    await waitFor(() => !isAlive(), { timeoutMs: 30000 });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const previous = process.env.CLAUDE_PLUGIN_DATA;
    process.env.CLAUDE_PLUGIN_DATA = base.CLAUDE_PLUGIN_DATA;
    try {
      assert.deepEqual(listJobs(repo), []);
      assert.deepEqual(fs.readdirSync(resolveJobsDir(repo)), []);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_PLUGIN_DATA; else process.env.CLAUDE_PLUGIN_DATA = previous;
    }
  });
});
function listJobsEnv(d, repo) { const p = process.env.CLAUDE_PLUGIN_DATA; process.env.CLAUDE_PLUGIN_DATA = d; try { return listJobs(repo).map((j) => [j.id, j.status, j.pid, j.sessionId, j.workspaceRoot]); } finally { process.env.CLAUDE_PLUGIN_DATA = p; } }

