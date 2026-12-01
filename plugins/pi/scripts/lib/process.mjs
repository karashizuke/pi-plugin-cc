import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

export function runCommand(command, args = [], options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer,
    stdio: options.stdio ?? "pipe",
    shell: options.shell ?? (process.platform === "win32" ? (process.env.SHELL || true) : false),
    windowsHide: true
  });

  return {
    command,
    args,
    status: result.status ?? 0,
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

export function runCommandChecked(command, args = [], options = {}) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result;
}

export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  const result = runCommand(command, versionArgs, options);
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return { available: false, detail: "not found" };
  }
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

export function terminateProcessTree(pid, options = {}) {
  // pid 0/1 would turn the group kill into kill(0) (our own group) or kill(-1) (every process we may signal).
  if (!Number.isInteger(pid) || pid <= 1) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);

  if (platform === "win32") {
    // taskkill.exe needs no shell; through Git Bash (SHELL) MSYS would rewrite "/PID" into a path.
    const result = runCommandImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      cwd: options.cwd,
      env: options.env,
      shell: false
    });

    if (!result.error && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim();
    // Exit 128 is taskkill's "process not found"; the message text is localized.
    if (!result.error && (result.status === 128 || looksLikeMissingProcessMessage(combinedOutput))) {
      return { attempted: true, delivered: false, method: "taskkill", result };
    }

    if (result.error?.code === "ENOENT") {
      try {
        killImpl(pid);
        return { attempted: true, delivered: true, method: "kill" };
      } catch (error) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "kill" };
        }
        throw error;
      }
    }

    if (result.error) {
      throw result.error;
    }

    throw new Error(formatCommandFailure(result));
  }

  try {
    killImpl(-pid, "SIGTERM");
    return { attempted: true, delivered: true, method: "process-group" };
  } catch (error) {
    if (error?.code !== "ESRCH") {
      try {
        killImpl(pid, "SIGTERM");
        return { attempted: true, delivered: true, method: "process" };
      } catch (innerError) {
        if (innerError?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "process" };
        }
        throw innerError;
      }
    }

    return { attempted: true, delivered: false, method: "process-group" };
  }
}

function lookupEnv(env, name) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key ? env[key] : undefined;
}

function findOnPath(command, env) {
  const exts = (lookupEnv(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const candidates = path.extname(command) ? [""] : exts;
  const dirs = path.isAbsolute(command) ? [""] : (lookupEnv(env, "PATH") || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of candidates) {
      const full = path.join(dir, command + ext);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

// Node cannot spawn a .cmd/.bat without a shell, and cmd.exe cannot carry a multi-line prompt argument. So on Windows a
// batch shim that only forwards to a Node script (npm's cmd-shim layout, or Pi's own pi-launcher.js) is unwrapped and the
// script is run with this Node, the way npm's read-cmd-shim reads the target. Elsewhere the command is spawned as-is.
export function resolveSpawnCommand(command, args, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { command, args };
  }
  const env = options.env ?? process.env;
  const resolved = findOnPath(command, env);
  if (!resolved) {
    return { command, args };
  }
  if (!/\.(cmd|bat)$/i.test(resolved)) {
    return { command: resolved, args };
  }
  const shim = fs.readFileSync(resolved, "utf8");
  const target = shim.match(/"%(?:~dp0|dp0%)\\?([^"%]+?)"\s*%\*/)?.[1];
  if (target) {
    const targetPath = path.resolve(path.dirname(resolved), target);
    if (/\.(c|m)?js$/i.test(targetPath)) {
      return { command: process.execPath, args: [targetPath, ...args] };
    }
    if (/\.(exe|com)$/i.test(targetPath)) {
      return { command: targetPath, args };
    }
  }
  throw new Error(`Cannot launch ${resolved}: it is a batch file that does not just forward to a Node script or an .exe.`);
}

export function formatCommandFailure(result) {
  const parts = [`${result.command} ${result.args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  if (stderr) {
    parts.push(stderr);
  } else if (stdout) {
    parts.push(stdout);
  }
  return parts.join(": ");
}
