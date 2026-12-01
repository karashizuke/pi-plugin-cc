import { spawn } from "node:child_process";
import { binaryAvailable, resolveSpawnCommand, runCommand, terminateProcessTree } from "./process.mjs";

// The CLIs this plugin can drive. omp (oh my pi) is a fork of Pi with the same JSONL event stream, but its own flags:
// - It has no "ls", and its "find" is a semantic search that refuses to start without a judge model, so read-only
//   uses read,grep,glob. --no-tools also keeps MCP, LSP, extension and custom tools out of a read-only run.
// - It has no --session-id; a fresh run gets an id (reported by the "session" event) and --resume <id> continues it.
// - It has no "auth check"; setup can only check `omp --version` (and send a test prompt on request).
// - It ends a run with agent_end, which carries no abort flag, so an abort shows up only as stopReason "aborted".
// - --max-time and --max-cost bound a run.
export const BACKENDS = {
  pi: { command: "pi", label: "Pi", readOnlyArgs: ["--tools", "read,grep,find,ls"] },
  omp: { command: "omp", label: "omp", readOnlyArgs: ["--no-tools", "--tools", "read,grep,glob"] }
};
export const DEFAULT_BACKEND = "pi";

export function normalizeBackend(value) {
  if (value == null || String(value).trim() === "") return null;
  const name = String(value).trim().toLowerCase();
  if (!Object.hasOwn(BACKENDS, name)) {
    throw new Error(`Unsupported backend "${value}". Use one of: ${Object.keys(BACKENDS).join(", ")}.`);
  }
  return name;
}

export function backendLabel(backend) {
  return BACKENDS[backend ?? DEFAULT_BACKEND].label;
}

export function formatResumeCommand(backend, sessionId) {
  if (!sessionId) return null;
  return (backend ?? DEFAULT_BACKEND) === "omp" ? `omp --resume ${sessionId}` : `pi --session-id ${sessionId}`;
}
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

export function getPiAvailability(cwd, backend = DEFAULT_BACKEND) {
  const probe = binaryAvailable(BACKENDS[backend].command, ["--version"], { cwd });
  return { available: probe.available, version: probe.available ? probe.detail.trim() : null, detail: probe.detail };
}

export function getPiAuthStatus(cwd, provider, backend = DEFAULT_BACKEND) {
  if (backend === "omp") {
    return { checked: false, ok: null, detail: "omp has no credential check; rerun /pi:setup with --probe to send a one-line test prompt." };
  }
  if (!provider) return { checked: false, ok: null, detail: "No default provider configured; Pi resolves credentials per model." };
  const result = runCommand("pi", ["auth", "check", "--provider", provider, "--json"], { cwd });
  return { checked: true, ok: result.status === 0, detail: (result.stdout || result.stderr).trim() };
}

// piSessionId: for Pi, the exact session id to create or continue. For omp, only used with resume (omp picks new ids).
// maxTime/maxCost are omp-only; callers reject them for Pi.
export function buildPiArgs({ backend = DEFAULT_BACKEND, prompt, provider, model, thinking, tools, piSessionId, resume, appendSystemPrompt, maxTime, maxCost }) {
  const omp = backend === "omp";
  const args = omp ? ["--mode", "json", "-p"] : ["--mode", "json"];
  if (provider) args.push("--provider", provider);
  if (model) args.push("--model", model);
  if (thinking) args.push("--thinking", thinking);
  if (tools === "read-only") args.push(...BACKENDS[backend].readOnlyArgs);
  if (!omp && piSessionId) args.push("--session-id", piSessionId);
  if (omp && resume && piSessionId) args.push("--resume", piSessionId);
  if (omp && maxTime) args.push("--max-time", String(maxTime));
  if (omp && maxCost) args.push("--max-cost", String(maxCost));
  if (appendSystemPrompt) args.push("--append-system-prompt", appendSystemPrompt);
  // After "--" Pi reads the prompt as a message, but a leading "@" is still a file include, so break it with a newline.
  // omp keeps a leading "@" after "--" as text.
  args.push("--", !omp && String(prompt).startsWith("@") ? `\n${prompt}` : prompt);
  return args;
}

function assistantText(message) {
  return (message?.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
}

// timeoutMs: kill the run (and its tool subprocesses) after this long and report it as failed.
export function runPiTurn({ cwd, onProgress, onSpawn, onSignal, onSession, timeoutMs, env = process.env, ...request }) {
  return new Promise((resolve, reject) => {
    let launch;
    try {
      launch = resolveSpawnCommand(BACKENDS[request.backend ?? DEFAULT_BACKEND].command, buildPiArgs(request), { env });
    } catch (error) {
      reject(error);
      return;
    }
    // Own process group, so terminateProcessTree(pid) also kills Pi's tool subprocesses.
    const child = spawn(launch.command, launch.args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const releaseSignals = child.pid ? forwardTerminationSignals(child.pid, onSignal) : () => {};
    if (child.pid) onSpawn?.(child.pid);
    let timedOut = false;
    const timer = timeoutMs > 0 && child.pid
      ? setTimeout(() => { timedOut = true; try { terminateProcessTree(child.pid); } catch {} }, timeoutMs)
      : null;
    // A fresh omp run has no id until its "session" event (it ignores ours), so do not report the job id as its session.
    const knownId = request.backend === "omp" && !request.resume ? null : request.piSessionId ?? null;
    const state = { piSessionId: knownId, last: null, toolCalls: [], toolArgs: new Map(), aborted: false, stderr: "", parseError: null };
    const splitter = createJsonlSplitter((r) => {
      if (r.type === "session") { state.piSessionId = r.id; onSession?.(r.id); }
      else if (r.type === "message_end" && r.message?.role === "assistant") state.last = r.message;
      else if (r.type === "tool_execution_start") { state.toolArgs.set(r.toolCallId, r.args); onProgress?.(`${request.backend === "omp" ? "omp" : "pi"}: ${r.toolName}`); }
      else if (r.type === "tool_execution_end") state.toolCalls.push({ name: r.toolName, args: state.toolArgs.get(r.toolCallId), isError: r.isError });
      else if (r.type === "agent_settled") state.aborted = Boolean(r.aborted);
    });
    const push = (fn) => { if (state.parseError) return; try { fn(); } catch (e) { state.parseError = e; terminateProcessTree(child.pid); } };
    child.stdout.on("data", (c) => push(() => splitter.push(c)));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => { state.stderr += c; });
    child.on("error", (error) => { clearTimeout(timer); releaseSignals(); reject(error); });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      releaseSignals();
      push(() => splitter.end());
      if (state.parseError) return reject(state.parseError);
      const stopReason = state.last?.stopReason ?? null;
      // omp stopped by --max-time exits 0 with a tool call as its last assistant message (deadline during a tool) or with
      // no assistant message at all (deadline before the first reply).
      const noFinalReply = request.backend === "omp" && (!state.last || stopReason === "toolUse");
      const failed = timedOut || exitCode !== 0 || ["error", "length"].includes(stopReason) || noFinalReply;
      const errorMessage = timedOut ? `Timed out after ${Math.round(timeoutMs / 1000)}s.` : state.last?.errorMessage ??
        (noFinalReply ? `omp ended without a final reply (last stopReason: ${stopReason ?? "none"}); a --max-time or --max-cost limit stops a run this way.` : null);
      resolve({
        status: timedOut ? "failed" : state.aborted || stopReason === "aborted" ? "aborted" : failed ? "failed" : "completed",
        piSessionId: state.piSessionId, finalText: assistantText(state.last), stopReason, errorMessage,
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
