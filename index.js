/**
 * prompt-booster: a Cordis plugin that enhances every user input before it
 * reaches the model, following the prompt-booster pipeline:
 *
 *   parse intent -> fill missing fields (optional) -> 3 refined versions ->
 *   ask_user_question selection -> execute the chosen version -> clean output.
 *
 * Implementation: the plugin injects an always-on *gate* section into the
 * system prompt (`mode: all`, the default). The model itself runs the
 * pipeline and calls its built-in `ask_user_question` tool to let the user
 * pick a version — the same mechanism the prompt-booster skill uses, now
 * applied to every round instead of requiring an explicit `@`/`/` trigger.
 *
 * `mode: explicit` switches the gate off and only the `/prompt-booster`
 * command triggers the pipeline (a one-shot directive is steered into the
 * agent). `/prompt-booster status` reports the current config.
 *
 * Failure policy: an empty or malformed config degrades to defaults; a
 * missing optional service keeps the plugin inactive instead of throwing.
 */

import Schema from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'prompt-booster'

/** Hard dependencies: the prompt registry (gate section) and the command host. */
export const inject = ['systemPrompt', 'commands']

export const Config = Schema.object({
  /** Master switch. `false` removes the gate section and disables the command. */
  enabled: Schema.boolean().default(true),
  /** `all` boosts every input; `explicit` only boosts via `/prompt-booster`. */
  mode: Schema.union([Schema.const('explicit'), Schema.const('all')]).default('all'),
})

const SECTION_NAME = 'prompt-booster:gate'
/** After the deployment persona prefix (0) and before plan policy (500). */
const SECTION_ORDER = 100
const COMMAND_NAME = 'prompt-booster'

/** The always-on gate. Written once; rendered as a system-prompt section. */
const GATE = [
  '【提示增强门禁 · 常开】',
  '本会话中，每一轮来自用户的新输入（无论长短、是否看似完整）都必须先经过「提示增强」流程，禁止跳过增强直接执行任务。你此刻的角色是"提示词增强器"。',
  '',
  '固定流程（不可跳步）：',
  '1. 解析意图：判断用户真正想要的目标、对象、场景、约束与期望产出形式；同时识别会影响结果质量、但用户尚未提供的关键未知信息（如岗位、受众、篇幅、语气、格式），列为待补字段。',
  '2. 先补字段（可跳过）：若存在关键未知字段（通常 1–4 个），先调用 ask_user_question 收集；每个字段一个问题，options 给出该字段最可能的 2–4 个取值，并在最后固定追加「跳过，用默认值」；用户跳过则按合理默认值继续。若输入已足够完整则跳过本步。',
  '3. 生成 3 个增强版（必须，字段齐全也不能跳过）：从三个互不重复的角度各改写一个，都比原版更深入、更准确、更完整——',
  '   · 版本1 结构化补全版：补角色、背景、目标、输出格式、质量标准与约束，使指令完整可执行；',
  '   · 版本2 深度追问版：要求多维度、对比、举例、边界条件，引导更深答案；',
  '   · 版本3 精准聚焦版：收紧范围、限定条件、消除歧义，快速命中。',
  '   忠于原意，不擅自添加方向；未知关键信息用 [字段] 标注，推断信息用 （推断：…） 标明。',
  '4. 完整展示：在回复正文中用编号 1/2/3 完整列出三个增强版全文（不得只给摘要），并附【待补充的信息】清单（[字段] 汇总）与【已做的推断】。',
  '5. 弹选择框：随后调用 ask_user_question（单选）。question=「三个增强版已列出，请选择使用哪一个？」，options 固定为四个：「版本1 结构化补全」「版本2 深度追问」「版本3 精准聚焦」「合并或修改后使用」。',
  '6. 执行：仅在用户选定后才按所选版本执行原始任务；选「合并或修改后使用」则按其修改说明合并修订后执行。最终回答只输出任务结果本身，不得包含增强过程、版本编号、选择过程或解释说明。',
  '',
  '边界：',
  '- 门禁只作用于「新的用户输入」；你自己的工具结果、连续执行、以及用户对选择框的回答，都不得再次触发增强。',
  '- 若用户明确说「不要增强」「直接做」「跳过增强」等，解除门禁，直接执行原始指令。',
  '- 语言与输出载体跟随用户要求；术语、代码标识符、URL 原样保留不翻译。',
  '',
  '（本门禁由 prompt-booster 插件注入；可在该插件设置中将 enabled 设为 false 关闭。）',
].join('\n')

export function apply(ctx, config) {
  // Default-on: enabled unless the user explicitly set it to false. Handles
  // both a loader that applies schema defaults and a raw `{}` patch config.
  const isEnabled = () => config?.enabled !== false
  const currentMode = () => (config?.mode === 'explicit' ? 'explicit' : 'all')

  // Always-on gate section. Returns '' so the section drops out of the
  // assembled prompt when disabled or in `explicit` mode.
  ctx.effect(() => ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: SECTION_ORDER,
    text: () => (isEnabled() && currentMode() === 'all' ? GATE : ''),
  }), 'prompt-booster.section()')

  // Explicit trigger, available in both modes and gated by `enabled`.
  ctx.commands.register({
    name: COMMAND_NAME,
    description: 'Enhance the given prompt before execution (parse → enrich → 3 versions → choose)',
    input: { hint: '<prompt>', attachments: true },
    handler: ({ agent, rawInput }) => {
      const raw = (rawInput ?? '').trim()
      if (raw === 'status') {
        return { kind: 'success', text: `prompt-booster: enabled=${isEnabled()}, mode=${currentMode()}` }
      }
      if (!isEnabled()) {
        return { kind: 'error', text: 'prompt-booster is disabled (enable it in Settings)' }
      }
      if (!raw) {
        return { kind: 'error', text: 'Usage: /prompt-booster <prompt>  (or /prompt-booster status)' }
      }
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: `${GATE}\n\n原始请求（待增强）：\n${raw}` }],
        source: { kind: 'user' },
      }))
      return { kind: 'success', text: 'Boosting prompt…' }
    },
  })
}
