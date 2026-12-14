/**
 * prompt-booster: a Cordis plugin that enhances user input before it reaches
 * the model, following the prompt-booster pipeline:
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
 * command triggers the pipeline. The command enhances the prompt itself —
 * injecting the live session context, parsing intent, and generating the
 * three versions through a direct `llm.stream` call — then steers the result
 * into the agent to present and let the user choose. `status` reports config.
 *
 * Failure policy: an empty or malformed config degrades to defaults; a
 * missing optional service keeps the plugin inactive instead of throwing; a
 * failed or missing `llm` service falls back to the model-driven gate flow.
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

/**
 * Intent parser (the "prepare" stage). Runs on the model, returns one JSON
 * object: needClarification / questions[] / assumptions[].
 */
const PREPARE_SYSTEM = [
  '你是"提示词增强器"的意图解析器。读入用户的一条原始请求与可选的会话上下文，判断其真实意图，并识别会影响结果质量、但用户尚未提供的关键未知信息。',
  '',
  '只输出一个 JSON 对象，不要输出任何其他文字、代码块或解释。JSON 结构：',
  '{',
  '  "needClarification": false,',
  '  "questions": [',
  '    { "id": "k1", "question": "岗位是什么？", "options": ["产品经理", "工程师", "运营"], "multiSelect": false }',
  '  ],',
  '  "assumptions": ["受众为团队内部成员"]',
  '}',
  '',
  '规则：忠于原意，不擅自添加方向；能合理默认的字段不要问，写进 assumptions；每个问题给 2–4 个最可能的取值。',
].join('\n')

/**
 * Three-version generator (the "complete" stage). Returns one JSON object:
 * { enhanced: { version1, version2, version3 } }.
 */
const COMPLETE_SYSTEM = [
  '你是"提示词增强器"。把用户的原始请求改写成 3 个更清楚、更完整、更深刻的版本。',
  '',
  '忠于原意，不擅自添加方向；未知关键信息用 [字段] 标注，推断信息用 （推断：…） 标明。',
  '',
  '只输出一个 JSON 对象，不要输出任何其他文字、代码块或解释。JSON 结构：',
  '{',
  '  "enhanced": {',
  '    "version1": "结构化补全版：补角色、背景、目标、输出格式、质量标准与约束，使指令完整可执行。",',
  '    "version2": "深度追问版：要求多维度、对比、举例、边界条件，引导更深答案。",',
  '    "version3": "精准聚焦版：收紧范围、限定条件、消除歧义，快速命中。"',
  '  }',
  '}',
].join('\n')

/** Fold a message (UserMessage / AssistantMessage / RequestUserInput) to text. */
function messageText(message) {
  if (!message) return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

/** Pull the first JSON object/array out of model output (tolerates fences). */
function extractJson(text) {
  if (!text) return undefined
  const trimmed = String(text).trim()
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fence ? fence[1].trim() : trimmed
  try {
    return JSON.parse(candidate)
  } catch {}
  const start = candidate.search(/[[{]/)
  if (start < 0) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < candidate.length; i += 1) {
    const ch = candidate[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\') { escaped = true; continue }
    if (ch === '"') { inString = !inString; continue }
    if (inString) continue
    if (ch === '{' || ch === '[') depth += 1
    else if (ch === '}' || ch === ']') {
      depth -= 1
      if (depth === 0) {
        try { return JSON.parse(candidate.slice(start, i + 1)) } catch { return undefined }
      }
    }
  }
  return undefined
}

export function apply(ctx, config) {
  // Default-on: enabled unless the user explicitly set it to false. Handles
  // both a loader that applies schema defaults and a raw `{}` patch config.
  const isEnabled = () => config?.enabled !== false
  const currentMode = () => (config?.mode === 'explicit' ? 'explicit' : 'all')

  // Optional services. `ctx.get` returns undefined for an unprovided service
  // (per the service directory), but guard anyway so a throw can't kill apply.
  const getService = (key) => {
    try { return ctx.get(key) } catch { return undefined }
  }
  const llm = getService('llm')
  const agentDefaultModel = getService('agentDefaultModel')
  const sessionQuery = getService('sessionQuery')
  const timer = getService('timer')

  // Always-on gate section. Returns '' so the section drops out of the
  // assembled prompt when disabled or in `explicit` mode.
  ctx.effect(() => ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: SECTION_ORDER,
    text: () => (isEnabled() && currentMode() === 'all' ? GATE : ''),
  }), 'prompt-booster.section()')

  // Resolve the current model route (falls back to the default selection).
  const modelRoute = () => {
    if (agentDefaultModel) {
      try {
        const sel = agentDefaultModel.currentSelection()
        if (sel && sel.provider && sel.model) return { provider: sel.provider, model: sel.model }
      } catch {}
    }
    return undefined
  }

  // Bound a promise with a timer-backed timeout (no-op without the service).
  const withTimeout = (promise, ms) => {
    if (!timer || !ms) return promise
    return new Promise((resolve, reject) => {
      let cancel
      try {
        cancel = timer.timeout(() => reject(new Error(`prompt-booster: llm call timed out after ${ms}ms`)), ms)
      } catch {
        cancel = undefined
      }
      promise.then(
        (v) => { if (cancel) { try { cancel() } catch {} } resolve(v) },
        (e) => { if (cancel) { try { cancel() } catch {} } reject(e) },
      )
    })
  }

  // One direct model call, collecting text deltas into a single string.
  const runLlm = ({ provider, model, system, user, maxTokens, timeoutMs, temperature }) => {
    const messages = [{ role: 'user', content: [{ type: 'text', text: user }] }]
    const options = { provider, model, system, messages }
    if (typeof temperature === 'number') options.temperature = temperature
    if (typeof maxTokens === 'number') options.maxTokens = maxTokens
    const collect = (async () => {
      let text = ''
      for await (const chunk of llm.stream(options)) {
        if (!chunk) continue
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
        } else if (chunk.type === 'finish' && chunk.reason && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
          const msg = chunk.reason.failure ? chunk.reason.failure.message : chunk.reason.kind
          throw new Error(`prompt-booster: llm call failed: ${msg}`)
        }
      }
      return text
    })()
    return withTimeout(collect, timeoutMs)
  }

  // Read the live session surface and fold the recent user/assistant turns
  // into a bounded context string (empty on any failure — context is a bonus).
  const collectContext = async (sessionId) => {
    if (!sessionQuery || !sessionId) return ''
    try {
      const snap = await sessionQuery.readSurface(sessionId)
      const events = snap && snap.events
      if (!Array.isArray(events) || events.length === 0) return ''
      const lines = []
      for (const ev of events) {
        if (!ev || typeof ev !== 'object') continue
        if (ev.type === 'user/message') {
          const t = messageText(ev.data)
          if (t) lines.push(`用户：${t}`)
        } else if (ev.type === 'assistant/message') {
          const t = messageText(ev.data && ev.data.message)
          if (t) lines.push(`助手：${t}`)
        }
      }
      return lines.slice(-24).join('\n')
    } catch {
      return ''
    }
  }

  // Stage 1: parse intent + identify missing fields (and record assumptions).
  const prepare = async (text, context, model) => {
    const user = ['原始请求：', text, '', '会话上下文（供参考，可能为空）：', context || '（无）'].join('\n')
    const out = await runLlm({
      provider: model.provider, model: model.model,
      system: PREPARE_SYSTEM, user,
      maxTokens: 600, timeoutMs: 60000, temperature: 0.2,
    })
    const parsed = extractJson(out)
    if (!parsed || typeof parsed !== 'object') {
      return { needClarification: false, questions: [], assumptions: [] }
    }
    return {
      needClarification: !!parsed.needClarification,
      questions: Array.isArray(parsed.questions) ? parsed.questions : [],
      assumptions: Array.isArray(parsed.assumptions) ? parsed.assumptions.map(String) : [],
    }
  }

  // Stage 2: generate the three versions.
  const complete = async (text, context, model) => {
    const user = ['原始请求：', text, '', '会话上下文（供参考，可能为空）：', context || '（无）'].join('\n')
    const out = await runLlm({
      provider: model.provider, model: model.model,
      system: COMPLETE_SYSTEM, user,
      maxTokens: 3000, timeoutMs: 120000, temperature: 0.3,
    })
    const parsed = extractJson(out)
    const enhanced = parsed && parsed.enhanced
    if (!enhanced || typeof enhanced !== 'object') return undefined
    const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '')
    return {
      version1: pick(enhanced.version1),
      version2: pick(enhanced.version2),
      version3: pick(enhanced.version3),
    }
  }

  // Explicit trigger, available in both modes and gated by `enabled`.
  ctx.commands.register({
    name: COMMAND_NAME,
    description: 'Enhance the given prompt before execution (parse → enrich → 3 versions → choose)',
    input: { hint: '<prompt>', attachments: true },
    handler: async ({ agent, rawInput }) => {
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

      // Fallback: steer the model to run the gate flow itself (0.2.0 behavior).
      const steerGate = () => {
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: `${GATE}\n\n原始请求（待增强）：\n${raw}` }],
          source: { kind: 'user' },
        }))
        return { kind: 'success', text: 'Boosting prompt…' }
      }

      const model = modelRoute()
      if (!llm || !model) return steerGate()

      try {
        const context = await collectContext(agent && agent.id)
        const prep = await prepare(raw, context, model)

        if (prep.needClarification && Array.isArray(prep.questions) && prep.questions.length > 0) {
          // Steer the agent to ask the identified questions, then finish the
          // gate flow itself (the clarify round stays model-driven, as in 0.2.0).
          const qs = prep.questions
            .map((q, i) => {
              const question = q && q.question ? String(q.question) : ''
              const opts = q && Array.isArray(q.options) ? q.options.map((o) => String(o)) : []
              return `${i + 1}. ${question}${opts.length ? `（候选：${opts.join(' / ')}）` : ''}`
            })
            .join('\n')
          const steer = [
            '[prompt-booster 增强预检] 已结合会话上下文解析意图，检测到以下关键未知信息，请先用 ask_user_question 收集（每个字段一个问题，options 给出 2–4 个最可能取值，并固定追加「跳过，用默认值」）：',
            qs,
            '',
            '收集完成后，按下列门禁流程生成 3 个增强版本、弹选择框，用户选定后执行：',
            GATE,
            '',
            `原始请求（待增强）：`,
            raw,
          ].join('\n')
          agent.steer(createUserMessage({ content: [{ type: 'text', text: steer }], source: { kind: 'user' } }))
          return { kind: 'success', text: 'Boosting prompt (clarification needed)…' }
        }

        const done = await complete(raw, context, model)
        if (!done || !done.version1 || !done.version2 || !done.version3) return steerGate()

        const assumptions = (prep.assumptions || [])
          .map((a, i) => `- ${a}`)
          .join('\n')
        const steer = [
          '[prompt-booster 增强结果] 已结合会话上下文生成以下 3 个增强版本，请勿再次增强本消息，直接按步骤执行：',
          '1. 在回复正文中用编号 1/2/3 完整列出三个版本全文（不得只给摘要），并附【已做的推断】清单（见下）。',
          '2. 随后调用 ask_user_question（单选）：question=「三个增强版已列出，请选择使用哪一个？」，options=「版本1 结构化补全」「版本2 深度追问」「版本3 精准聚焦」「合并或修改后使用」。',
          '3. 用户选定后按所选版本执行原始请求；最终回答只输出任务结果本身，不得包含增强过程、版本编号、选择过程或解释说明。',
          '',
          `原始请求：${raw}`,
          '',
          '版本1 结构化补全版：',
          done.version1,
          '',
          '版本2 深度追问版：',
          done.version2,
          '',
          '版本3 精准聚焦版：',
          done.version3,
          '',
          '【已做的推断】',
          assumptions || '（无）',
        ].join('\n')
        agent.steer(createUserMessage({ content: [{ type: 'text', text: steer }], source: { kind: 'user' } }))
        return { kind: 'success', text: 'Boosting prompt…' }
      } catch {
        return steerGate()
      }
    },
  })
}
