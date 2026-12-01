import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

export function makeTempDir(prefix = "pi-plugin-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeExecutable(filePath, source) {
  fs.writeFileSync(filePath, source, { encoding: "utf8", mode: 0o755 });
}

export function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    shell: options.shell ?? (process.platform === "win32" && !path.isAbsolute(command)),
    windowsHide: true
  });
}

export function initGitRepo(cwd) {
  run("git", ["init", "-b", "main"], { cwd });
  run("git", ["config", "user.name", "Pi Plugin Tests"], { cwd });
  run("git", ["config", "user.email", "tests@example.com"], { cwd });
  run("git", ["config", "commit.gpgsign", "false"], { cwd });
  run("git", ["config", "tag.gpgsign", "false"], { cwd });
}

// Puts a fake `command` (tests/fake-pi.mjs) first on PATH: a sh script on POSIX, an npm-style .cmd shim on Windows.
export async function withFakeCli(command, extraEnv, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fake-${command}-`));
  const script = fileURLToPath(new URL("./fake-pi.mjs", import.meta.url));
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(dir, `${command}-cli.mjs`), `import ${JSON.stringify(pathToFileURL(script).href)};\n`);
    fs.writeFileSync(path.join(dir, `${command}.cmd`), `@ECHO off\r\nnode "%~dp0${command}-cli.mjs" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(dir, command), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  }
  const env = { ...process.env, ...extraEnv };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const basePath = env[pathKey];
  for (const k of Object.keys(env)) if (k.toUpperCase() === "PATH") delete env[k];
  env[pathKey] = `${dir}${path.delimiter}${basePath}`;
  try { return await fn(env); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

export const withFakePi = (extraEnv, fn) => withFakeCli("pi", extraEnv, fn);
export const withFakeOmp = (extraEnv, fn) => withFakeCli("omp", extraEnv, fn);
