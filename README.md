# pi-plugin-cc

A Claude Code plugin that lets you run code reviews and delegate tasks to the [Pi coding agent](https://github.com/earendil-works/pi) CLI from inside Claude Code. It can also drive omp (oh my pi), a fork of Pi; see [Using omp](#using-omp).

This is a port of [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) (Apache-2.0) that drives Pi instead of Codex. See [LICENSE](LICENSE) and [NOTICE](NOTICE); the ported files were modified to work with Pi.

## Requirements

- Node.js >= 22.19
- Pi installed (`pi --version` works) and logged in (run `pi`, then `/login <provider>`)
- Or, for the omp backend: omp installed (`omp --version` works) with credentials for the model you use

## Install

```
/plugin marketplace add karashizuke/pi-plugin-cc
/plugin install pi@pi-plugin-cc
/reload-plugins
/pi:setup
```

A local checkout works too: `/plugin marketplace add /path/to/pi-plugin-cc`.

## Commands

- `/pi:setup` - check that Pi is installed and authenticated, choose the default CLI (`--backend pi|omp`), store default provider/model, toggle the stop-time review gate.
  `/pi:setup --provider anthropic --model claude-haiku-5-5`
  GLM via OpenRouter: `/pi:setup --provider openrouter --model z-ai/glm-latest`
- `/pi:review` - review your uncommitted changes (or a branch diff) with Pi. Takes no focus text; use `adversarial-review` for that.
  `/pi:review --base main`
- `/pi:adversarial-review` - a skeptical review that challenges design choices; accepts focus text.
  `/pi:adversarial-review look for race conditions in the cache`
- `/pi:rescue` - hand an investigation or fix to Pi through the `pi:pi-rescue` subagent. Supports `--background|--wait`, `--resume|--fresh`, `--model`, `--effort`.
  `/pi:rescue --background fix the failing auth test`
- `/pi:status` - list active and recent Pi jobs.
  `/pi:status task-abc123 --wait`
- `/pi:result` - show the stored output of a finished job.
  `/pi:result task-abc123`
- `/pi:cancel` - cancel an active background job.
  `/pi:cancel task-abc123`

Not supported: `transfer` (Pi has no importer for Claude Code sessions).

## Using omp

[omp](https://github.com/can1357/oh-my-pi) (oh my pi) is a fork of Pi. The commands keep their `/pi:` names; only the CLI they run changes. Pi stays the default.

```
/pi:setup --backend omp --model openrouter/z-ai/glm-latest --probe
```

- `--backend pi|omp` on `/pi:setup` stores the default for this repository. `/pi:review`, `/pi:adversarial-review` and `/pi:rescue` also take `--backend` to override it for one run.
- Each CLI keeps its own default `--provider`/`--model`. `/pi:setup --backend omp --model ...` sets omp's model and leaves Pi's alone, and a `--backend omp` run never gets Pi's model.
- omp has no credential check like `pi auth check`. `/pi:setup` checks `omp --version`; add `--probe` to send one short read-only prompt with the default model and report whether it answered. The probe runs with `--max-time 60` and is killed after 90 seconds (Pi: killed after 90 seconds).
- `--max-time <duration>` (seconds such as `600` or `0.5`, or one number with `s`, `m` or `h` such as `30s`, `10m`, `1.5h`; omp rejects `500ms`, `1h30m` and uppercase units) and `--max-cost <usd>` are passed to omp to stop a run, for example one left running overnight. Store defaults with `/pi:setup --max-time 2h --max-cost 5` (`none` clears one), or pass them to a single command. Nothing is set unless you set it, and Pi does not accept them.
- Reviews and read-only tasks run omp with `--no-tools --tools read,grep,glob`, which also leaves out MCP, LSP and extension tools. `--write` tasks run omp's default tools.
- `--resume` continues the latest omp task session with `omp --resume <id>`. A session started by one CLI is never continued by the other.
- A run that omp stops at `--max-time` or `--max-cost` is reported as aborted or failed, not completed.

Example:

```
/pi:rescue --backend omp --max-time 30m investigate why the cache test is flaky
```

## Safety

`/pi:rescue` defaults to `--write`, which runs Pi with its `bash`, `edit` and `write` tools. Those run outside Claude Code's permission system, so Pi can modify files and run commands without prompting. Reviews run Pi read-only. omp's `read` tool also fetches URLs, and `--no-tools` does not stop that (tested with omp 19.2.1: a read-only run read https://example.com), so a read-only omp run can still send requests out. With omp, `--write` also enables omp's `eval`, `task` (subagents) and web tools. Pi still loads AGENTS.md/CLAUDE.md, and in a repo you have already trusted in Pi (or with `defaultProjectTrust: "always"`), its `.pi/extensions` run at startup.

## State

Job state lives in `CLAUDE_PLUGIN_DATA`. When it is unset, a private (0700) directory under the OS temp dir is used. An existing state directory that is group- or other-writable is refused.
