[English](README.md) | 中文

# 提示词增强器（Prompt booster）

一个 DeepSeek Harness 插件：在用户输入到达模型之前，对**每一条**输入进行增强，
遵循 prompt-booster 流程：解析意图 → 补齐缺失上下文（可选）→ 生成三个精炼版本 →
通过 `ask_user_question` 选择框让你挑选其一 → 执行所选版本，并只输出干净的结果。

与 `prompt-booster` skill（需要显式 `/` 或 `@` 触发）不同，本插件把增强门禁作为
**始终开启**的系统提示词段落注入，因此每一轮对话都会自动生效。

## 安装

以下两种方式任选其一，直接从 GitHub 仓库安装：

- 在 **Plugin Manager → Add plugin** 填入仓库地址
  `https://github.com/seekertian/dsh-prompt-booster`；或
- 让 DSH agent 执行
  `plugin_manager install_bundle https://github.com/seekertian/dsh-prompt-booster`。

想在 Plugin Manager 的 Discover 目录里浏览并安装，请先开启实验性的
「Custom plugin indexes」插件，再添加下面的索引源：

```text
https://seekertian.github.io/dsh-prompt-booster/index.json
```

本地目录用绝对路径安装：

```text
plugin_manager install_bundle /absolute/path/to/prompt-booster-bundle
```

## 工作原理

- **`mode: all`（默认）**——向系统提示词注入始终开启的门禁段落。每次有新的用户输入时，
  模型执行增强流程，并调用内置的 `ask_user_question` 工具展示三个版本，等你选择后再执行。
- **`mode: explicit`**——移除始终开启的门禁；只有 `/prompt-booster <prompt>` 会触发
  增强流程（通过把一次性指令转向 agent）。
- 两种模式都受 `enabled` 开关控制。

## 配置

| 键         | 类型                 | 默认值 | 含义 |
|------------|----------------------|--------|------|
| `enabled`  | boolean              | `true` | 总开关。设为 `false` 时移除门禁并禁用命令。 |
| `mode`     | `explicit` \| `all`  | `all`  | `all` 增强每一条输入；`explicit` 仅通过 `/prompt-booster` 增强。 |

## 命令

- `/prompt-booster <prompt>` —— 对给定提示词显式执行增强流程（两种模式下均可用，受 `enabled` 控制）。
- `/prompt-booster status` —— 报告当前的 `enabled` / `mode` 状态。

## 逃生口

- 在消息里说「不要增强」/「直接做」/「跳过增强」即可跳过门禁，直接执行请求。
- 在设置里关闭 `enabled`，或把 `mode` 设为 `explicit`，即可停止始终开启的门禁。

## 失败策略

配置为空或格式错误时会回退到默认值；当某个可选服务不可用时插件保持不启用——
它绝不会阻塞你的输入。
