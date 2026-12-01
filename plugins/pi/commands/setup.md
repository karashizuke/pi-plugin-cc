---
description: Check whether the local Pi (or omp) CLI is ready, choose the default CLI, and optionally toggle the stop-time review gate
argument-hint: '[--backend pi|omp] [--provider <provider> --model <model>] [--max-time <duration>] [--max-cost <usd>] [--probe] [--enable-review-gate|--disable-review-gate]'
allowed-tools: Bash(node:*), Bash(npm:*), AskUserQuestion
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-companion.mjs" setup --json $ARGUMENTS
```

If the result says `backend` is `pi`, Pi is unavailable, and npm is available:
- Use `AskUserQuestion` exactly once to ask whether Claude should install Pi now.
- Put the install option first and suffix it with `(Recommended)`.
- Use these two options:
  - `Install Pi (Recommended)`
  - `Skip for now`
- If the user chooses install, run:

```bash
npm install -g @earendil-works/pi-coding-agent
```

- Then rerun:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-companion.mjs" setup --json $ARGUMENTS
```

If Pi is already installed, npm is unavailable, or `backend` is `omp`:
- Do not ask about installation. For a missing omp, tell the user to install omp (oh my pi) so `omp` is on PATH; the plugin does not install it.

Output rules:
- Present the final setup output to the user.
- If installation was skipped, present the original setup output.
- If Pi is installed but not authenticated, tell the user to run `! pi`, then `/login <provider>` inside Pi (login is interactive only). Readiness can be checked with `pi auth check --provider <p> --json`.
- `--provider <p> --model <m>` stores the default provider/model used by later reviews and tasks, for the selected backend only (`--backend` in the same call, else the stored default). Pi and omp keep separate defaults.
- `--backend pi|omp` stores which CLI later reviews and tasks run (default `pi`). Each command can override it with `--backend`.
- `--max-time <duration>` and `--max-cost <usd>` store limits passed to omp runs only (`none` clears one). They are not set unless the user asks.
- omp has no credential check. If `backend` is `omp` and the user wants to confirm the model answers, rerun with `--probe` (sends one short read-only prompt, limited to about a minute).
