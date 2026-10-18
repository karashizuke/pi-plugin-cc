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
    ["--mode", "json", "--provider", "zai", "--model", "glm-5", "--thinking", "high", "--tools", "read,grep,find,ls", "--session-id", "s1", "p"]
  );
});

test("buildPiArgs: write task uses default tools", () => {
  assert.deepEqual(buildPiArgs({ prompt: "p", tools: "write", piSessionId: "s2" }),
    ["--mode", "json", "--session-id", "s2", "p"]);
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
    { type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: {}, isError: false },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } },
    { type: "agent_settled", aborted: false }
  ];
  const r = await withFakePi({ FAKE_PI_SCRIPT: JSON.stringify(script) }, (env) => runPiTurn({ cwd: process.cwd(), prompt: "go", tools: "write", env }));
  assert.equal(r.status, "completed"); assert.equal(r.piSessionId, "s9"); assert.equal(r.finalText, "done");
  assert.deepEqual(r.toolCalls, [{ name: "read", args: undefined, isError: false }]);
});

test("runPiTurn marks error stopReason as failed even with exit 0", async () => {
  const script = [
    { type: "session", id: "s1" },
    { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "quota" } },
    { type: "agent_settled", aborted: false }
  ];
  const r = await withFakePi({ FAKE_PI_SCRIPT: JSON.stringify(script) }, (env) => runPiTurn({ cwd: process.cwd(), prompt: "go", tools: "write", env }));
  assert.equal(r.status, "failed"); assert.equal(r.stopReason, "error");
});

test("parseStructuredOutput takes the last JSON object, fenced or bare", () => {
  assert.deepEqual(parseStructuredOutput('x\n```json\n{"verdict":"ok"}\n```').value, { verdict: "ok" });
  assert.equal(parseStructuredOutput("no json").ok, false);
});
