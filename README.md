English | [中文](README.zh.md)

# Prompt booster

A DeepSeek Harness plugin that enhances **every** user input before it reaches
the model, following the prompt-booster pipeline: parse intent → fill missing
context (optional) → produce three refined versions → let you pick one via the
`ask_user_question` selection box → execute the chosen version, with a clean
output that contains only the result.

Unlike the `prompt-booster` skill (which requires an explicit `/` or `@`
trigger), this plugin installs the gate as an **always-on** system-prompt
  section, so it applies to every round automatically.

## Installation

Install directly from the GitHub repository in one of two ways:

- **Plugin Manager → Add plugin** and enter the repository URL
  `https://github.com/seekertian/dsh-prompt-booster`; or
- ask a DSH agent to run
  `plugin_manager install_bundle https://github.com/seekertian/dsh-prompt-booster`.

To browse and install it from the Plugin Manager's Discover catalog, enable the
experimental "Custom plugin indexes" bundle, then add this index source:

```text
https://seekertian.github.io/dsh-prompt-booster/index.json
```

A local checkout installs with its absolute path:

```text
plugin_manager install_bundle /absolute/path/to/prompt-booster-bundle
```

## How it works

- **`mode: all` (default)** — an always-on gate section is injected into the
  system prompt. On each new user input the model runs the enhancement
  pipeline and calls its built-in `ask_user_question` tool to present the three
  versions and wait for your choice before executing.
- **`mode: explicit`** — the always-on gate is removed; only `/prompt-booster
  <prompt>` triggers the pipeline by steering a one-shot directive into the
  agent.
- Both modes respect the `enabled` switch.

## Configuration

| key        | type                 | default | meaning |
|------------|----------------------|---------|---------|
| `enabled`  | boolean              | `true`  | Master switch. `false` removes the gate and disables the command. |
| `mode`     | `explicit` \| `all`  | `all`   | `all` boosts every input; `explicit` only boosts via `/prompt-booster`. |

## Commands

- `/prompt-booster <prompt>` — explicitly run the enhancement pipeline on the
  given prompt (works in both modes; respects `enabled`).
- `/prompt-booster status` — report the current `enabled` / `mode`.

## Escape hatches

- Say "不要增强" / "直接做" / "跳过增强" in your message to skip the gate and
  run the request directly.
- Turn `enabled` off, or set `mode: explicit`, in Settings to stop the always-on
  gate.

## Failure policy

An empty or malformed config degrades to defaults, and the plugin stays
inactive when an optional service is unavailable — it never blocks your input.
