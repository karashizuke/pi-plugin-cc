import { spawn } from "node:child_process";
import { binaryAvailable, resolveSpawnCommand, runCommand, terminateProcessTree } from "./process.mjs";

const READ_ONLY_TOOLS = "read,grep,find,ls";
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

// Pi runs in its own process group, so a killed companion must take Pi down itself or Pi is orphaned.
// onSignal lets the caller record the termination before the process exits.
function forwardTerminationSignals(pid, onSignal) {
  const handlers = Object.entries(SIGNAL_EXIT_CODES).map(([signal, code]) => {
    const handler = () => {
      try {
        try { terminateProcessTree(pid); } finally { onSignal?.(signal); }
      } finally {
        process.exit(code);
      }
    };
    process.on(signal, handler);
    return [signal, handler];
  });
  return () => handlers.forEach(([signal, handler]) => process.off(signal, handler));
}

export function createJsonlSplitter(onRecord) {
  const decoder = new TextDecoder();
  let buffer = "";
  const flush = (line) => {
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!trimmed) return;
    let record;
    try { record = JSON.parse(trimmed); } catch { throw new Error(`Malformed Pi event: ${trimmed.slice(0, 200)}`); }
    onRecord(record);
  };
  return {
    push(chunk) {
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buffer.indexOf("\n")) !== -1) { flush(buffer.slice(0, i)); buffer = buffer.slice(i + 1); }
    },
    end() { buffer += decoder.decode(); flush(buffer); buffer = ""; }
  };
}

export function getPiAvailability(cwd) {
  const probe = binaryAvailable("pi", ["--version"], { cwd });
  return { available: probe.available, version: probe.available ? probe.detail.trim() : null, detail: probe.detail };
}

export function getPiAuthStatus(cwd, provider) {
  if (!provider) return { checked: false, ok: null, detail: "No default provider configured; Pi resolves credentials per model." };
  const result = runCommand("pi", ["auth", "check", "--provider", provider, "--json"], { cwd });
  return { checked: true, ok: result.status === 0, detail: (result.stdout || result.stderr).trim() };
}

export function buildPiArgs({ prompt, provider, model, thinking, tools, piSessionId, appendSystemPrompt }) {
  const args = ["--mode", "json"];
  if (provider) args.push("--provider", provider);
  if (model) args.push("--model", model);
  if (thinking) args.push("--thinking", thinking);
  if (tools === "read-only") args.push("--tools", READ_ONLY_TOOLS);
  if (piSessionId) args.push("--session-id", piSessionId);
  if (appendSystemPrompt) args.push("--append-system-prompt", appendSystemPrompt);
  // After "--" Pi reads the prompt as a message, but a leading "@" is still a file include, so break it with a newline.
  args.push("--", String(prompt).startsWith("@") ? `\n${prompt}` : prompt);
  return args;
}

function assistantText(message) {
  return (message?.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
}

export function runPiTurn({ cwd, onProgress, onSpawn, onSignal, env = process.env, ...request }) {
  return new Promise((resolve, reject) => {
    let launch;
    try {
      launch = resolveSpawnCommand("pi", buildPiArgs(request), { env });
    } catch (error) {
      reject(error);
      return;
    }
    // Own process group, so terminateProcessTree(pid) also kills Pi's tool subprocesses.
    const child = spawn(launch.command, launch.args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const releaseSignals = child.pid ? forwardTerminationSignals(child.pid, onSignal) : () => {};
    if (child.pid) onSpawn?.(child.pid);
    const state = { piSessionId: request.piSessionId ?? null, last: null, toolCalls: [], toolArgs: new Map(), aborted: false, stderr: "", parseError: null };
    const splitter = createJsonlSplitter((r) => {
      if (r.type === "session") state.piSessionId = r.id;
      else if (r.type === "message_end" && r.message?.role === "assistant") state.last = r.message;
      else if (r.type === "tool_execution_start") { state.toolArgs.set(r.toolCallId, r.args); onProgress?.(`pi: ${r.toolName}`); }
      else if (r.type === "tool_execution_end") state.toolCalls.push({ name: r.toolName, args: state.toolArgs.get(r.toolCallId), isError: r.isError });
      else if (r.type === "agent_settled") state.aborted = Boolean(r.aborted);
    });
    const push = (fn) => { if (state.parseError) return; try { fn(); } catch (e) { state.parseError = e; terminateProcessTree(child.pid); } };
    child.stdout.on("data", (c) => push(() => splitter.push(c)));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => { state.stderr += c; });
    child.on("error", (error) => { releaseSignals(); reject(error); });
    child.on("close", (exitCode) => {
      releaseSignals();
      push(() => splitter.end());
      if (state.parseError) return reject(state.parseError);
      const stopReason = state.last?.stopReason ?? null;
      const failed = exitCode !== 0 || ["error", "length"].includes(stopReason);
      resolve({
        status: state.aborted || stopReason === "aborted" ? "aborted" : failed ? "failed" : "completed",
        piSessionId: state.piSessionId, finalText: assistantText(state.last), stopReason, errorMessage: state.last?.errorMessage ?? null,
        toolCalls: state.toolCalls, usage: state.last?.usage ?? null, stderr: state.stderr, exitCode, pid: child.pid
      });
    });
  });
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function tryObject(str) {
  try { const v = JSON.parse(str); return isPlainObject(v) ? v : undefined; } catch { return undefined; }
}

const MAX_SCAN = 256 * 1024;
const MAX_PARSES = 50;

export function parseStructuredOutput(text) {
  text = String(text);
  const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]).reverse();
  for (const c of fenced) { const v = tryObject(c); if (v) return { ok: true, value: v, error: null }; }
  // A 256 KiB cut landing mid-object can lose that object.
  // One linear pass over the tail: collect balanced {...} spans (braces in JSON strings ignored),
  // then try the last-closed spans first, with a hard cap on parses.
  const tail = text.slice(-MAX_SCAN);
  const open = [], spans = [];
  let inStr = false, esc = false;
  for (let i = 0; i < tail.length; i++) {
    const c = tail[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; }
    else if (c === "{") open.push(i);
    else if (c === "}") { if (open.length) spans.push([open.pop(), i]); inStr = esc = false; } // stray "}" ignored
    else if (c === '"' && open.length) inStr = true; // quotes outside any object are prose
  }
  for (let k = spans.length - 1, tries = 0; k >= 0 && tries < MAX_PARSES; k--, tries++) {
    const v = tryObject(tail.slice(spans[k][0], spans[k][1] + 1));
    if (v) return { ok: true, value: v, error: null };
  }
  return { ok: false, value: null, error: "No JSON object found in Pi output." };
}
