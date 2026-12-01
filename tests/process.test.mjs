import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { resolveSpawnCommand, terminateProcessTree } from "../plugins/pi/scripts/lib/process.mjs";
import { makeTempDir } from "./helpers.mjs";

test("terminateProcessTree uses taskkill on Windows", () => {
  let captured = null;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args, options) {
      captured = { command, args, shell: options.shell };
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });

  assert.deepEqual(captured, {
    command: "taskkill",
    args: ["/PID", "1234", "/T", "/F"],
    shell: false
  });
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree treats missing Windows processes as already stopped", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      return {
        command,
        args,
        status: 128,
        signal: null,
        stdout: "ERROR: The process \"1234\" not found.",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.method, "taskkill");
  assert.equal(outcome.result.status, 128);
  assert.match(outcome.result.stdout, /not found/i);
});

test("terminateProcessTree refuses pid 0 and 1 instead of signalling every process", () => {
  const killImpl = () => assert.fail("must not signal");
  assert.equal(terminateProcessTree(0, { platform: "darwin", killImpl }).attempted, false);
  assert.equal(terminateProcessTree(1, { platform: "darwin", killImpl }).attempted, false);
});

test("terminateProcessTree treats taskkill exit 128 as gone whatever the message language", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl: (command, args) => ({ command, args, status: 128, signal: null, stdout: "", stderr: "(localized error text)", error: null })
  });
  assert.equal(outcome.delivered, false);
  assert.equal(outcome.method, "taskkill");
});

test("resolveSpawnCommand leaves non-Windows commands alone", () => {
  assert.deepEqual(resolveSpawnCommand("pi", ["-x"], { platform: "linux" }), { command: "pi", args: ["-x"] });
});

test("resolveSpawnCommand unwraps Windows shims and keeps .exe", { skip: process.platform !== "win32" && "Windows path semantics" }, () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, "pi.cmd"), '@ECHO off\r\nnode "%~dp0pi-launcher.js" %*\r\n');
  fs.mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(dir, "npmcli.cmd"),
    '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\x\\cli.js" %*\r\n');
  fs.writeFileSync(path.join(dir, "tool.exe"), "");
  fs.writeFileSync(path.join(dir, "weird.cmd"), "@echo off\r\nsomething-else %*\r\n");
  const env = { Path: dir, PATHEXT: ".com;.exe;.bat;.cmd" };
  const opts = { platform: "win32", env };
  assert.deepEqual(resolveSpawnCommand("pi", ["a b", "c\nd"], opts), { command: process.execPath, args: [path.join(dir, "pi-launcher.js"), "a b", "c\nd"] });
  assert.deepEqual(resolveSpawnCommand("npmcli", ["x"], opts), { command: process.execPath, args: [path.join(dir, "node_modules", "x", "cli.js"), "x"] });
  assert.deepEqual(resolveSpawnCommand("tool", ["x"], opts), { command: path.join(dir, "tool.exe"), args: ["x"] });
  assert.throws(() => resolveSpawnCommand("weird", [], opts), /does not just forward/);
  assert.deepEqual(resolveSpawnCommand("missing", ["x"], opts), { command: "missing", args: ["x"] });
});
