# pi-plugin-cc

A Claude Code plugin that lets you run code reviews and delegate tasks to the [Pi coding agent](https://github.com/earendil-works/pi) CLI from inside Claude Code.

This is a port of [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) (Apache-2.0) that drives Pi instead of Codex. See [LICENSE](LICENSE) and [NOTICE](NOTICE); the ported files were modified to work with Pi.

## Requirements

- Node.js >= 22.19
- Pi installed (`pi --version` works) and logged in (run `pi`, then `/login <provider>`)

## Install

```
/plugin marketplace add karashizuke/pi-plugin-cc
/plugin install pi@pi-plugin-cc
/reload-plugins
/pi:setup
```

A local checkout works too: `/plugin marketplace add /path/to/pi-plugin-cc`.

## Commands

- `/pi:setup` - check that Pi is installed and authenticated, store default provider/model, toggle the stop-time review gate.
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

## Safety

`/pi:rescue` defaults to `--write`, which runs Pi with its `bash`, `edit` and `write` tools. Those run outside Claude Code's permission system, so Pi can modify files and run commands without prompting. Reviews run Pi read-only. Pi still loads AGENTS.md/CLAUDE.md, and in a repo you have already trusted in Pi (or with `defaultProjectTrust: "always"`), its `.pi/extensions` run at startup.

## State

Job state lives in `CLAUDE_PLUGIN_DATA`. When it is unset, a private (0700) directory under the OS temp dir is used. An existing state directory that is group- or other-writable is refused.
