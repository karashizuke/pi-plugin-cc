import test from "node:test";
import assert from "node:assert/strict";
import { createJsonlSplitter, buildPiArgs, runPiTurn, parseStructuredOutput } from "../plugins/pi/scripts/lib/pi.mjs";
import { withFakePi } from "./helpers.mjs";

test("splitter splits on LF only and keeps U+2028 inside strings", () => {
  const out = [];
  const s = createJsonlSplitter((r) => out.push(r));
  s.push('{"a":"x y"}\n{"b"'); s.push(':1}\r\n'); s.end();
  assert.deepEqual(out, [{ a: "x y" }, { b: 1 }]);
});

test("buildPiArgs: read-only review with all options", () => {
  assert.deepEqual(
    buildPiArgs({ prompt: "p", provider: "zai", model: "glm-5", thinking: "high", tools: "read-only", piSessionId: "s1" }),
    ["--mode", "json", "--provider", "zai", "--model", "glm-5", "--thinking", "high", "--tools", "read,grep,find,ls", "--session-id", "s1", "--", "p"]
  );
});

test("buildPiArgs: write task uses default tools", () => {
  assert.deepEqual(buildPiArgs({ prompt: "p", tools: "write", piSessionId: "s2" }),
    ["--mode", "json", "--session-id", "s2", "--", "p"]);
});

test("runPiTurn rejects on a malformed JSONL line instead of crashing", async () => {
  await assert.rejects(
    withFakePi({ FAKE_PI_RAW: "not json\n" }, (env) => runPiTurn({ cwd: process.cwd(), prompt: "go", tools: "write", env })),
    /Malformed Pi event: not json/
  );
});

test("runPiTurn returns final assistant text and session id", async () => {
  const script = [
    { type: "session", version: 3, id: "s9", cwd: "/x" },
    { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "a.txt" } },
    { type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: {}, isError: false },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } },
    { type: "agent_settled", aborted: false }
  ];
  const r = await withFakePi({ FAKE_PI_SCRIPT: JSON.stringify(script) }, (env) => runPiTurn({ cwd: process.cwd(), prompt: "go", tools: "write", env }));
  assert.equal(r.status, "completed"); assert.equal(r.piSessionId, "s9"); assert.equal(r.finalText, "done");
  assert.deepEqual(r.toolCalls, [{ name: "read", args: { path: "a.txt" }, isError: false }]);
});

test("runPiTurn marks error stopReason as failed even with exit 0", async () => {
  const script = [
    { type: "session", id: "s1" },
    { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "quota" } },
    { type: "agent_settled", aborted: false }
  ];
  const r = await withFakePi({ FAKE_PI_SCRIPT: JSON.stringify(script) }, (env) => runPiTurn({ cwd: process.cwd(), prompt: "go", tools: "write", env }));
  assert.equal(r.status, "failed"); assert.equal(r.stopReason, "error"); assert.equal(r.errorMessage, "quota");
});

test("parseStructuredOutput takes the last JSON object, fenced or bare", () => {
  assert.deepEqual(parseStructuredOutput('x\n```json\n{"verdict":"ok"}\n```').value, { verdict: "ok" });
  assert.equal(parseStructuredOutput("no json").ok, false);
});

test("parseStructuredOutput returns the last plain JSON object", () => {
  assert.deepEqual(parseStructuredOutput('{note} text {"v":1}').value, { v: 1 });
  assert.deepEqual(parseStructuredOutput('a {"x":{"y":2}} b').value, { x: { y: 2 } });
  assert.equal(parseStructuredOutput("```json\n[1,2]\n```").ok, false);
});

test("parseStructuredOutput ignores braces inside JSON strings", () => {
  assert.deepEqual(parseStructuredOutput('x {"s":"a}b{c"} y').value, { s: "a}b{c" });
});

test("parseStructuredOutput stays fast on pathological brace input", () => {
  const t0 = performance.now();
  const r = parseStructuredOutput("{".repeat(20000) + ' {"ok":true}');
  const ms = performance.now() - t0;
  assert.deepEqual(r.value, { ok: true });
  assert.ok(ms < 500, `took ${ms}ms`);
});

test("parseStructuredOutput stays fast on deeply nested unparseable braces", () => {
  const t0 = performance.now();
  const r = parseStructuredOutput("{".repeat(2000) + "}".repeat(2000));
  const ms = performance.now() - t0;
  assert.equal(r.ok, false);
  assert.ok(ms < 500, `took ${ms}ms`);
});

test("parseStructuredOutput ignores quotes in prose outside objects", () => {
  assert.deepEqual(parseStructuredOutput('the 5" pipe {"v":1}').value, { v: 1 });
  assert.deepEqual(parseStructuredOutput('a stray " then {"v":2}').value, { v: 2 });
  assert.deepEqual(parseStructuredOutput('x {"s":"a\\"}b"} y').value, { s: 'a"}b' });
});

test("runPiTurn surfaces onProgress errors rather than reporting a parse error", async () => {
  const script = [{ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {} }];
  await assert.rejects(
    withFakePi({ FAKE_PI_SCRIPT: JSON.stringify(script) }, (env) =>
      runPiTurn({ cwd: process.cwd(), prompt: "go", tools: "write", env, onProgress() { throw new Error("cb boom"); } })),
    /cb boom/
  );
});

const stopMsg = (stopReason) => ({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "t" }], stopReason } });
const turn = (extra, script) => withFakePi({ FAKE_PI_SCRIPT: JSON.stringify(script), ...extra }, (env) => runPiTurn({ cwd: process.cwd(), prompt: "go", tools: "write", env }));

test("runPiTurn: agent_settled aborted -> aborted", async () => {
  assert.equal((await turn({}, [stopMsg("stop"), { type: "agent_settled", aborted: true }])).status, "aborted");
});

test("runPiTurn: stopReason length -> failed", async () => {
  assert.equal((await turn({}, [stopMsg("length"), { type: "agent_settled", aborted: false }])).status, "failed");
});

test("runPiTurn: nonzero exit with normal stop -> failed", async () => {
  const r = await turn({ FAKE_PI_EXIT: "3" }, [stopMsg("stop")]);
  assert.equal(r.status, "failed"); assert.equal(r.exitCode, 3);
});

test("runPiTurn parses a final record without trailing newline", async () => {
  const raw = JSON.stringify({ type: "session", id: "nl" }) + "\n" + JSON.stringify(stopMsg("stop"));
  const r = await withFakePi({ FAKE_PI_RAW: raw }, (env) => runPiTurn({ cwd: process.cwd(), prompt: "go", tools: "write", env }));
  assert.equal(r.piSessionId, "nl"); assert.equal(r.finalText, "t");
});

test("buildPiArgs: appendSystemPrompt goes right before the prompt", () => {
  assert.deepEqual(buildPiArgs({ prompt: "p", appendSystemPrompt: "x.md" }),
    ["--mode", "json", "--append-system-prompt", "x.md", "--", "p"]);
});

test("buildPiArgs: the prompt follows -- so a leading - cannot be read as a flag", () => {
  const args = buildPiArgs({ prompt: "--tools bash", tools: "read-only" });
  assert.deepEqual(args.slice(-2), ["--", "--tools bash"]);
  assert.equal(args.filter((a) => a === "--tools").length, 1);
  assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls");
});

test("runPiTurn reports the Pi pid through onSpawn", async () => {
  let spawned = null;
  const result = await withFakePi({ FAKE_PI_SCRIPT: "[]" }, (env) =>
    runPiTurn({ cwd: process.cwd(), prompt: "go", tools: "write", env, onSpawn: (pid) => { spawned = pid; } }));
  assert.equal(spawned, result.pid);
});

test("buildPiArgs: a prompt starting with @ is not a file include", () => {
  assert.deepEqual(buildPiArgs({ prompt: "@/etc/passwd" }).slice(-2), ["--", "\n@/etc/passwd"]);
});
