#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import {
  backendLabel,
  DEFAULT_BACKEND,
  getPiAuthStatus,
  getPiAvailability,
  normalizeBackend,
  parseStructuredOutput,
  runPiTurn
} from "./lib/pi.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./lib/git.mjs";
import { binaryAvailable, terminateProcessTree } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  generateJobId,
  getConfig,
  listJobs,
  setConfig,
  upsertJob,
  writeJobFile
} from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  markJobTerminated,
  nowIso,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderReviewResult,
  renderStoredJobResult,
  renderCancelReport,
  renderJobStatusReport,
  renderSetupReport,
  renderStatusReport,
  renderTaskResult
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const VALID_REASONING_EFFORTS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "none"]);
const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current session state. Pick the next highest-value step and follow through until the task is resolved.";
const SESSION_RUNTIME = { mode: "direct", label: "direct", detail: "Pi runs one process per turn; there is no shared runtime." };
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/pi-companion.mjs setup [--enable-review-gate|--disable-review-gate] [--backend <pi|omp>] [--provider <provider>] [--model <model>] [--max-time <duration>] [--max-cost <usd>] [--probe] [--json]",
      "  node scripts/pi-companion.mjs review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--backend <pi|omp>] [--model <model>] [--max-time <duration>] [--max-cost <usd>]",
      "  node scripts/pi-companion.mjs adversarial-review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--backend <pi|omp>] [--model <model>] [--max-time <duration>] [--max-cost <usd>] [focus text]",
      "  node scripts/pi-companion.mjs task [--background] [--write] [--resume-last|--resume|--fresh] [--backend <pi|omp>] [--model <model>] [--effort <off|minimal|low|medium|high|xhigh|max|none>] [--max-time <duration>] [--max-cost <usd>] [prompt]",
      "  node scripts/pi-companion.mjs status [job-id] [--all] [--json]",
      "  node scripts/pi-companion.mjs result [job-id] [--json]",
      "  node scripts/pi-companion.mjs cancel [job-id] [--json]"
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  return normalized;
}

// Each CLI keeps its own default provider/model: Pi's stay under the original keys, omp's under ompProvider/ompModel,
// so configuring one never changes what the other runs.
function modelConfigKeys(backend = DEFAULT_BACKEND) {
  return backend === "omp" ? { provider: "ompProvider", model: "ompModel" } : { provider: "provider", model: "model" };
}

function storedModelSettings(config, backend) {
  const keys = modelConfigKeys(backend);
  return { provider: config[keys.provider] ?? null, model: config[keys.model] ?? null };
}

// An explicit `provider/id` model carries its own provider; otherwise use the stored default provider.
function resolveModelSelection(requestedModel, workspaceRoot, backend = DEFAULT_BACKEND) {
  const stored = storedModelSettings(getConfig(workspaceRoot), backend);
  const model = requestedModel ?? stored.model;
  const provider = model?.includes("/") ? null : stored.provider;
  return { provider, model };
}

// --max-time takes what omp 19 accepts: positive seconds (600, 0.5) or one number with a lowercase s, m or h (30s, 10m,
// 1.5h). omp rejects ms, uppercase units, compound durations (1h30m) and 0. "" or "none" clears a stored default.
const CLEAR_VALUES = new Set(["", "none", "off"]);

function normalizeMaxTime(value) {
  if (value == null) return undefined;
  const normalized = String(value).trim();
  if (CLEAR_VALUES.has(normalized.toLowerCase())) return null;
  if (!/^\d+(\.\d+)?[smh]?$/.test(normalized) || !(parseFloat(normalized) > 0)) {
    throw new Error(`Unsupported --max-time "${value}". Use positive seconds or one number with s, m or h, such as 600, 30s, 10m or 1.5h.`);
  }
  return normalized;
}

function normalizeMaxCost(value) {
  if (value == null) return undefined;
  const normalized = String(value).trim().toLowerCase();
  if (CLEAR_VALUES.has(normalized)) return null;
  if (!/^\d+(\.\d+)?$/.test(normalized) || Number(normalized) <= 0) {
    throw new Error(`Unsupported --max-cost "${value}". Use a positive USD amount such as 0.5.`);
  }
  return normalized;
}

// An explicit flag wins over the /pi:setup default. --max-time/--max-cost exist only in omp, so stored limits apply to
// omp runs only and explicit ones are refused for Pi.
function resolveBackendSelection(options, workspaceRoot) {
  const config = getConfig(workspaceRoot);
  const backend = normalizeBackend(options.backend) ?? normalizeBackend(config.backend) ?? DEFAULT_BACKEND;
  const maxTime = normalizeMaxTime(options["max-time"]);
  const maxCost = normalizeMaxCost(options["max-cost"]);
  if (backend !== "omp") {
    if (maxTime || maxCost) {
      throw new Error("--max-time and --max-cost need the omp backend. Add --backend omp or run /pi:setup --backend omp.");
    }
    return { backend, maxTime: null, maxCost: null };
  }
  return {
    backend,
    maxTime: maxTime === undefined ? (config.maxTime ?? null) : maxTime,
    maxCost: maxCost === undefined ? (config.maxCost ?? null) : maxCost
  };
}

function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: off, minimal, low, medium, high, xhigh, max, none.`
    );
  }
  return normalized === "none" ? "off" : normalized;
}

function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

// omp has no credential check, so --probe sends one short read-only prompt with the default model. It is bounded by
// omp's own --max-time and, for either CLI, by a kill after PROBE_TIMEOUT_MS.
const PROBE_MAX_TIME = "60";
const PROBE_TIMEOUT_MS = 90_000;

async function probeBackend(cwd, workspaceRoot, backend) {
  const result = await runPiTurn({
    cwd,
    backend,
    prompt: "Reply with the single word OK.",
    ...resolveModelSelection(null, workspaceRoot, backend),
    tools: "read-only",
    maxTime: backend === "omp" ? PROBE_MAX_TIME : null,
    timeoutMs: PROBE_TIMEOUT_MS
  });
  const detail = result.status === "completed"
    ? `Test prompt answered (${result.finalText.trim().slice(0, 40) || "empty reply"}).`
    : `Test prompt ${result.status}: ${result.errorMessage || result.stderr.trim() || `exit ${result.exitCode}`}`;
  return { checked: true, ok: result.status === "completed", detail };
}

async function buildSetupReport(cwd, actionsTaken = [], { probe = false } = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const config = getConfig(workspaceRoot);
  const backend = normalizeBackend(config.backend) ?? DEFAULT_BACKEND;
  const piStatus = getPiAvailability(cwd, backend);
  const authStatus = !piStatus.available
    ? { checked: false, ok: null, detail: `Skipped: ${backend} is not available.` }
    : probe
      ? await probeBackend(cwd, workspaceRoot, backend)
      : getPiAuthStatus(cwd, config.provider, backend);
  const models = storedModelSettings(config, backend);

  const nextSteps = [];
  if (!piStatus.available) {
    nextSteps.push(
      backend === "omp"
        ? "Install omp (oh my pi) so `omp` is on PATH, then rerun `/pi:setup`."
        : "Install the Pi coding agent CLI so `pi` is on PATH, then rerun `/pi:setup`."
    );
  }
  if (authStatus.checked && !authStatus.ok) {
    nextSteps.push(
      backend === "omp"
        ? "Check the model and its credentials in omp (`omp models`, `omp login`), then rerun `/pi:setup --probe`."
        : `Run \`!pi\`, then \`/login ${config.provider}\` inside Pi.`
    );
  }
  if (backend === "omp" && !models.model) {
    nextSteps.push("Optional: run `/pi:setup --model <provider/model>` to store the default omp model.");
  } else if (backend !== "omp" && (!config.provider || !config.model)) {
    nextSteps.push("Optional: run `/pi:setup --provider <provider> --model <model>` to store default model settings.");
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/pi:setup --enable-review-gate` to require a fresh review before stop.");
  }

  return {
    ready: nodeStatus.available && piStatus.available && (authStatus.checked ? authStatus.ok : true),
    node: nodeStatus,
    npm: npmStatus,
    backend,
    pi: piStatus,
    auth: authStatus,
    provider: models.provider,
    model: models.model,
    maxTime: config.maxTime ?? null,
    maxCost: config.maxCost ?? null,
    sessionRuntime: SESSION_RUNTIME,
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "provider", "model", "backend", "max-time", "max-cost"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate", "probe"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }
  const backend = normalizeBackend(options.backend);
  if (backend) {
    setConfig(workspaceRoot, "backend", backend);
    actionsTaken.push(`Set the default backend to ${backend} for ${workspaceRoot}.`);
  }
  // --provider/--model belong to the backend this setup run selects (or the stored default).
  const modelBackend = backend ?? normalizeBackend(getConfig(workspaceRoot).backend) ?? DEFAULT_BACKEND;
  const keys = modelConfigKeys(modelBackend);
  for (const key of ["provider", "model"]) {
    const value = options[key]?.trim();
    if (value) {
      setConfig(workspaceRoot, keys[key], value);
      actionsTaken.push(`Set the default ${modelBackend} ${key} to ${value} for ${workspaceRoot}.`);
    }
  }
  for (const [flag, key, normalize] of [["max-time", "maxTime", normalizeMaxTime], ["max-cost", "maxCost", normalizeMaxCost]]) {
    const value = normalize(options[flag]);
    if (value === undefined) continue;
    setConfig(workspaceRoot, key, value);
    actionsTaken.push(
      value === null
        ? `Cleared the default --${flag} for ${workspaceRoot}.`
        : `Set the default --${flag} to ${value} for ${workspaceRoot} (applies to omp runs only).`
    );
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken, { probe: Boolean(options.probe) });
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

function buildReviewPrompt(templateName, context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, templateName);
  return interpolateTemplate(template, {
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function ensurePiAvailable(cwd, backend = DEFAULT_BACKEND) {
  const availability = getPiAvailability(cwd, backend);
  if (!availability.available) {
    throw new Error(
      backend === "omp"
        ? "omp is not installed or not on PATH. Install omp (oh my pi), then rerun `/pi:setup`."
        : "Pi CLI is not installed or not on PATH. Install the Pi coding agent CLI, then rerun `/pi:setup`."
    );
  }
}

function emitProgress(onProgress, message, phase = null, extra = {}) {
  onProgress?.({ message, phase, ...extra });
}

// Cancel kills job.pid's process group, so point it at Pi (which runs in its own group) once spawned.
// shortcut: until this write lands, job.pid is still the worker/companion. In the background the worker's signal
// handler then kills Pi; in the foreground cancel finds no process group and refuses with a retry message.
// Upgrade if foreground cancels in that window matter: have cancel signal the companion itself.
function recordJobPid(workspaceRoot, jobId, pid) {
  const stored = readStoredJob(workspaceRoot, jobId);
  if (!stored) {
    return; // job was deleted (SessionEnd cleanup); do not resurrect it
  }
  upsertJob(workspaceRoot, { id: jobId, pid });
  writeJobFile(workspaceRoot, jobId, { ...stored, pid });
}

// Wraps runPiTurn with the progress lines job-control recognizes ("starting pi", "pi error:").
async function runPiTurnWithProgress({ jobWorkspaceRoot, jobId, ...request }) {
  if (jobId) {
    request.onSpawn = (pid) => recordJobPid(jobWorkspaceRoot, jobId, pid);
    request.onSignal = (signal) => markJobTerminated(jobWorkspaceRoot, jobId, `Terminated by ${signal}.`);
  }
  const label = backendLabel(request.backend);
  if (request.backend === "omp" && !request.resume) {
    // omp picks the session id itself; record it once the "session" event reports it.
    emitProgress(request.onProgress, "Starting omp session.", "starting");
    request.onSession = (piSessionId) =>
      emitProgress(request.onProgress, `omp session ${piSessionId}.`, "starting", { piSessionId });
  } else {
    emitProgress(request.onProgress, `Starting ${label} session ${request.piSessionId}.`, "starting", {
      piSessionId: request.piSessionId
    });
  }
  const result = await runPiTurn(request);
  if (result.status === "completed") {
    emitProgress(request.onProgress, "Turn completed.", "finalizing");
  } else {
    emitProgress(request.onProgress, `${label} error: ${result.errorMessage || result.stderr.trim() || result.status}`, "failed");
  }
  return result;
}

function toExitStatus(result) {
  return result.status === "completed" ? 0 : 1;
}

function validateReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`/pi:review\` does not support custom focus text. Retry with \`/pi:adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function getCurrentClaudeSessionId() {
  return process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentClaudeSession(jobs) {
  const sessionId = getCurrentClaudeSessionId();
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

// A session can only be continued by the CLI that created it.
function findLatestResumableTaskJob(jobs, backend = DEFAULT_BACKEND) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.piSessionId &&
        (job.backend ?? DEFAULT_BACKEND) === backend &&
        job.status !== "queued" &&
        job.status !== "running"
    ) ?? null
  );
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

async function resolveLatestTrackedTaskSession(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentClaudeSession(jobs);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running"));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /pi:status before continuing it.`);
  }

  return findLatestResumableTaskJob(visibleJobs, options.backend)?.piSessionId ?? null;
}

async function executeReviewRun(request) {
  const backend = request.backend ?? DEFAULT_BACKEND;
  ensurePiAvailable(request.cwd, backend);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  const context = collectReviewContext(request.cwd, target);
  const prompt = buildReviewPrompt(reviewName === "Review" ? "review" : "adversarial-review", context, focusText);
  const result = await runPiTurnWithProgress({
    cwd: context.repoRoot,
    prompt,
    ...resolveModelSelection(request.model, context.repoRoot, backend),
    tools: "read-only",
    backend,
    maxTime: request.maxTime,
    maxCost: request.maxCost,
    piSessionId: request.jobId,
    jobWorkspaceRoot: resolveWorkspaceRoot(request.cwd),
    jobId: request.jobId,
    onProgress: request.onProgress
  });
  const structured = parseStructuredOutput(result.finalText);
  const parsed = {
    parsed: result.status === "completed" && structured.ok ? structured.value : null,
    parseError:
      result.status !== "completed"
        ? result.errorMessage || result.stderr.trim() || `Pi turn ${result.status}.`
        : structured.ok
          ? null
          : `Could not parse structured output: ${structured.error}`,
    rawOutput: result.finalText
  };
  const payload = {
    review: reviewName,
    target,
    piSessionId: result.piSessionId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    pi: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalText
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError
  };

  return {
    exitStatus: toExitStatus(result),
    piSessionId: result.piSessionId,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label
    }),
    summary: parsed.parsed?.summary ?? parsed.parseError ?? firstMeaningfulLine(result.finalText, `${reviewName} finished.`),
    jobTitle: `${backendLabel(backend)} ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}

async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  const backend = request.backend ?? DEFAULT_BACKEND;
  ensurePiAvailable(request.cwd, backend);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: request.resumeLast,
    backend
  });

  let resumeId = null;
  if (request.resumeLast) {
    resumeId = await resolveLatestTrackedTaskSession(workspaceRoot, {
      excludeJobId: request.jobId,
      backend
    });
    if (!resumeId) {
      throw new Error(`No previous ${backendLabel(backend)} task session was found for this repository.`);
    }
  }

  if (!request.prompt && !resumeId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const result = await runPiTurnWithProgress({
    cwd: workspaceRoot,
    prompt: request.prompt || DEFAULT_CONTINUE_PROMPT,
    ...resolveModelSelection(request.model, workspaceRoot, backend),
    thinking: request.effort,
    tools: request.write ? "write" : "read-only",
    backend,
    maxTime: request.maxTime,
    maxCost: request.maxCost,
    piSessionId: resumeId ?? request.jobId,
    resume: Boolean(resumeId),
    jobWorkspaceRoot: workspaceRoot,
    jobId: request.jobId,
    onProgress: request.onProgress
  });

  const rawOutput = typeof result.finalText === "string" ? result.finalText : "";
  const failureMessage = result.errorMessage ?? result.stderr ?? "";
  const rendered = renderTaskResult(
    {
      rawOutput,
      failureMessage
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write: Boolean(request.write)
    }
  );
  const payload = {
    status: result.status,
    piSessionId: result.piSessionId,
    rawOutput,
    stopReason: result.stopReason,
    errorMessage: result.errorMessage,
    toolCalls: result.toolCalls
  };

  return {
    exitStatus: toExitStatus(result),
    piSessionId: result.piSessionId,
    payload,
    rendered,
    summary: firstMeaningfulLine(rawOutput, firstMeaningfulLine(failureMessage, `${taskMetadata.title} finished.`)),
    jobTitle: taskMetadata.title,
    jobClass: "task",
    write: Boolean(request.write)
  };
}

function buildReviewJobMetadata(reviewName, target, backend = DEFAULT_BACKEND) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: `${backendLabel(backend)} ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false, backend = DEFAULT_BACKEND }) {
  const label = backendLabel(backend);
  if (!resumeLast && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return {
      title: `${label} Stop Gate Review`,
      summary: "Stop-gate review of previous Claude turn"
    };
  }

  const title = resumeLast ? `${label} Resume` : `${label} Task`;
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function renderQueuedTaskLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /pi:status ${payload.jobId} for progress.\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false, backend = DEFAULT_BACKEND }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write,
    backend
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, write, backend) {
  return createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write,
    backend
  });
}

function buildTaskRequest({ cwd, model, effort, prompt, write, resumeLast, jobId, backend, maxTime, maxCost }) {
  return {
    cwd,
    model,
    effort,
    prompt,
    write,
    resumeLast,
    jobId,
    backend,
    maxTime,
    maxCost
  };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, resumeLast) {
  if (!prompt && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  const execution = await runTrackedJob(job, () => runner(progress), { logFile });
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function spawnDetachedTaskWorker(cwd, jobId) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "pi-companion.mjs");
  const child = spawn(process.execPath, [scriptPath, "task-worker", "--cwd", cwd, "--job-id", jobId], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
  return child;
}

function enqueueBackgroundTask(cwd, job, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const child = spawnDetachedTaskWorker(cwd, job.id);
  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: child.pid ?? null,
    logFile,
    request
  };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile
    },
    logFile
  };
}

async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "cwd", "backend", "max-time", "max-cost"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const runtime = resolveBackendSelection(options, workspaceRoot);
  const focusText = positionals.join(" ").trim();
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  config.validateRequest?.(target, focusText);
  const metadata = buildReviewJobMetadata(config.reviewName, target, runtime.backend);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary,
    backend: runtime.backend
  });
  await runForegroundCommand(
    job,
    (progress) =>
      executeReviewRun({
        cwd,
        base: options.base,
        scope: options.scope,
        model: options.model,
        ...runtime,
        focusText,
        reviewName: config.reviewName,
        jobId: job.id,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review",
    validateRequest: validateReviewRequest
  });
}

async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "prompt-file", "backend", "max-time", "max-cost"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort);
  const runtime = resolveBackendSelection(options, workspaceRoot);
  const prompt = readTaskPrompt(cwd, options, positionals);

  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  const write = Boolean(options.write);
  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast,
    backend: runtime.backend
  });

  if (options.background) {
    ensurePiAvailable(cwd, runtime.backend);
    requireTaskRequest(prompt, resumeLast);

    const job = buildTaskJob(workspaceRoot, taskMetadata, write, runtime.backend);
    const request = buildTaskRequest({
      cwd,
      model,
      effort,
      prompt,
      write,
      resumeLast,
      jobId: job.id,
      ...runtime
    });
    const { payload } = enqueueBackgroundTask(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  const job = buildTaskJob(workspaceRoot, taskMetadata, write, runtime.backend);
  await runForegroundCommand(
    job,
    (progress) =>
      executeTaskRun({
        cwd,
        model,
        effort,
        prompt,
        write,
        resumeLast,
        jobId: job.id,
        ...runtime,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });

  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  if (storedJob.workspaceRoot !== workspaceRoot) {
    throw new Error(`Stored job ${options["job-id"]} belongs to workspace ${storedJob.workspaceRoot}, not ${workspaceRoot}; refusing to run it.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its task request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );
  await runTrackedJob(
    {
      ...storedJob,
      workspaceRoot,
      logFile
    },
    () =>
      executeTaskRun({
        ...request,
        onProgress: progress
      }),
    { logFile }
  );
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, {
          timeoutMs: options["timeout-ms"],
          pollIntervalMs: options["poll-interval-ms"]
        })
      : buildSingleJobSnapshot(cwd, reference);
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
    return;
  }

  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(renderStatusPayload(report, options.json), options.json);
}

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = {
    job,
    storedJob
  };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "backend"],
    booleanOptions: ["json"]
  });

  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentClaudeSessionId();
  const { backend } = resolveBackendSelection({ backend: options.backend }, workspaceRoot);
  const jobs = filterJobsForCurrentClaudeSession(sortJobsNewestFirst(listJobs(workspaceRoot)));
  const candidate = findLatestResumableTaskJob(jobs, backend);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            piSessionId: candidate.piSessionId,
            backend,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

// "gone": no such process; "group": a process group we can signal (Pi, or a background worker); "alone": alive but
// not a group leader (a foreground companion before Pi has spawned).
function probeJobProcess(pid) {
  const exists = (target) => {
    try {
      process.kill(target, 0);
      return true;
    } catch (error) {
      return error?.code === "EPERM";
    }
  };
  if (!Number.isInteger(pid) || pid <= 1 || !exists(pid)) {
    return "gone";
  }
  return process.platform === "win32" || exists(-pid) ? "group" : "alone";
}

// No stored job file means only the index tracks this job; do not create a partial file (keeps rollback symmetric).
function writeJobStatus(workspaceRoot, job, existing, patch) {
  if (Object.keys(existing).length > 0) {
    writeJobFile(workspaceRoot, job.id, { ...existing, ...patch });
  }
  upsertJob(workspaceRoot, { id: job.id, ...patch });
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const pid = job.pid ?? Number.NaN;
  const state = probeJobProcess(pid);

  if (state === "alone") {
    const payload = { jobId: job.id, status: job.status, title: job.title, delivered: false };
    outputCommandResult(
      payload,
      `Could not cancel ${job.id} yet: Pi has not started. Retry /pi:cancel ${job.id} in a moment.\n`,
      options.json
    );
    process.exitCode = 1;
    return;
  }

  const completedAt = nowIso();
  const note = state === "gone" ? "Cancelled by user (process already gone)." : "Cancelled by user.";
  const cancelPatch = { status: "cancelled", phase: "cancelled", pid: null, completedAt, errorMessage: note };
  const nextJob = { ...job, ...cancelPatch };

  // Mark the job cancelled before signalling so the runner, which re-reads the record when Pi exits, cannot overwrite it.
  writeJobStatus(workspaceRoot, job, existing, { ...cancelPatch, cancelledAt: completedAt });

  let delivered = false;
  if (state === "group") {
    try {
      delivered = terminateProcessTree(pid).delivered;
    } catch (error) {
      if (Object.keys(existing).length > 0) {
        writeJobFile(workspaceRoot, job.id, existing);
      }
      upsertJob(workspaceRoot, {
        id: job.id,
        status: job.status,
        phase: job.phase ?? null,
        pid: job.pid ?? null,
        completedAt: job.completedAt ?? null,
        errorMessage: job.errorMessage ?? null
      });
      const message = error instanceof Error ? error.message : String(error);
      const payload = { jobId: job.id, status: job.status, title: job.title, delivered: false, error: message };
      outputCommandResult(payload, `Could not cancel ${job.id}: ${message}\n`, options.json);
      process.exitCode = 1;
      return;
    }
  }
  appendLogLine(job.logFile, note);

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    delivered
  };

  outputCommandResult(payload, renderCancelReport(nextJob), options.json);
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        reviewName: "Adversarial Review"
      });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
