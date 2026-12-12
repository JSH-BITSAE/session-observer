/**
 * 会话观察员 — Host 半。
 *
 * 「独立于主会话的旁观者」：只读会话日志（内存里的 live Session，或落盘
 * 的 sessionPersistence），把「现在在干什么／进度到哪／后面打算干什么」投影成
 * 一份结构化状态 + 一段可读摘要，再按需用 DSH 已配置的默认模型做一次独立
 * 的 LLM 调用（播报 / 问答）。
 *
 * 三条硬边界：
 *   1. 不写任何事件、不进 inbox、不唤醒智能体 —— 所以不会打断正在跑的轮次；
 *   2. 不用 `agent.send/followup`，没有 steer / interrupt 语义；
 *   3. LLM 调用不带 sessionId、purpose，不参与主会话的请求序列（不污染 replay、
 *      不落进主会话日志），只消费 token。
 *
 * 路由（均为 owner-only 精确 Fetch 路由）：
 *   GET  /api/session-observer.ping   存活探针
 *   GET  /api/session-observer.state  结构化状态（?sessionId=&digest=1）
 *   POST /api/session-observer.brief  SSE：状态播报
 *   POST /api/session-observer.ask    SSE：问答（可带历史）
 *   GET  /api/session-observer.models 本机 DSH 已注册的 provider/模型目录 + 当前选择
 *   POST /api/session-observer.model  保存本插件使用的模型（provider+model，空=跟随默认）
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const ROUTE_PING = '/api/session-observer.ping'
const ROUTE_STATE = '/api/session-observer.state'
const ROUTE_BRIEF = '/api/session-observer.brief'
const ROUTE_ASK = '/api/session-observer.ask'
const ROUTE_MODELS = '/api/session-observer.models'
const ROUTE_MODEL = '/api/session-observer.model'

const NO_STORE = Object.freeze({ 'cache-control': 'no-store' })
const SSE_HEADERS = Object.freeze({
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-store',
  'x-accel-buffering': 'no',
})

const DEFAULTS = Object.freeze({
  maxDigestChars: 11000,
  briefMaxTokens: 1400,
  askMaxTokens: 1600,
  timeoutMs: 120000,
  timelineLimit: 40,
  timelineShown: 26,
  assistantLimit: 6,
  assistantShown: 4,
  assistantChars: 900,
  userLimit: 4,
  userChars: 1500,
  errorLimit: 8,
  retryLimit: 6,
  maxQuestionChars: 2000,
  maxHistory: 8,
  historyItemChars: 3000,
  autoBriefWindowMs: 10 * 60 * 1000,
  streamTailChars: 1200,
})

// ------------------------------------------------------- 本插件的模型选择

/**
 * 用户手动指定的模型存在本机（与 DSH profile 无关，装/卸插件不丢）：
 * `%LOCALAPPDATA%\session-observer\settings.json` → `{ provider, model }`。
 * 空文件 / 坏文件都当"未设置"，此时跟随 DSH 默认模型。
 */
const SETTINGS_DIR = join(process.env.LOCALAPPDATA ?? tmpdir(), 'session-observer')
const SETTINGS_FILE = join(SETTINGS_DIR, 'settings.json')

function loadStoredModel() {
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    const provider = typeof parsed.provider === 'string' ? parsed.provider.trim() : ''
    const model = typeof parsed.model === 'string' ? parsed.model.trim() : ''
    return provider !== '' && model !== '' ? { provider, model } : null
  } catch {
    return null
  }
}

/** tmp+rename 原子写；传 null 表示清除选择（回到跟随默认）。 */
function saveStoredModel(value) {
  try {
    mkdirSync(SETTINGS_DIR, { recursive: true })
    const body = JSON.stringify(value === null ? {} : { provider: value.provider, model: value.model }, null, 2)
    const temporary = `${SETTINGS_FILE}.tmp`
    writeFileSync(temporary, body, 'utf8')
    renameSync(temporary, SETTINGS_FILE)
    return true
  } catch {
    return false
  }
}

/** 当前进程里已注册适配器的 provider（`listProviders()` 是同步的）。 */
function registeredProviders(ctx) {
  try {
    const list = ctx.get('llm')?.listProviders?.()
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

function listModelsOf(llm, provider) {
  try {
    return typeof llm.listModels === 'function' ? Promise.resolve(llm.listModels(provider)) : Promise.resolve([])
  } catch (error) {
    return Promise.reject(error)
  }
}

/** 给目录查询加个上限：某个 provider 的网络慢，不能拖着整个下拉框。 */
function within(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), timeoutMs)
    Promise.resolve(promise).then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

// ------------------------------------------------------------------ helpers

function textOfBlocks(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function oneLine(value, limit) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const flat = text.replace(/\s+/gu, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, Math.max(0, limit - 1))}…`
}

function clip(text, limit) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (value.length <= limit) return value
  if (limit <= 16) return value.slice(0, limit)
  const head = Math.ceil(limit * 0.62)
  const tail = Math.max(0, limit - head - 1)
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const total = Math.round(ms / 1000)
  if (total < 1) return '<1s'
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes < 60) return `${minutes}m${String(seconds).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h${String(minutes % 60).padStart(2, '0')}m`
}

function fmtClock(time) {
  if (typeof time !== 'number' || Number.isFinite(time) !== true) return ''
  const date = new Date(time)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`
}

function fmtStamp(time) {
  if (typeof time !== 'number' || Number.isFinite(time) !== true) return ''
  const date = new Date(time)
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function errorText(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function parseJson(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/** 把一次工具调用的参数压成一行人类可读的要点。 */
function summarizeArgs(name, raw) {
  const args = parseJson(raw)
  if (args === undefined || args === null || typeof args !== 'object') return oneLine(raw ?? '', 150)
  const pick = keys => {
    for (const key of keys) {
      const value = args[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    return undefined
  }
  const specific = pick(ARG_KEYS[name] ?? [])
  if (specific !== undefined) return oneLine(specific, 150)
  const generic = pick(['command', 'file_path', 'path', 'pattern', 'query', 'url', 'name', 'description', 'prompt', 'question', 'action', 'job_id', 'agent'])
  if (generic !== undefined) return oneLine(generic, 150)
  if (Array.isArray(args.files)) {
    const names = args.files.map(item => (typeof item === 'string' ? item : item?.path ?? item?.name ?? '')).filter(Boolean)
    if (names.length > 0) return oneLine(names.join(', '), 150)
  }
  if (Array.isArray(args.queries)) return oneLine(args.queries.join(' | '), 150)
  try {
    return oneLine(JSON.stringify(args), 150)
  } catch {
    return oneLine(raw, 150)
  }
}

const ARG_KEYS = Object.freeze({
  pwsh: ['command', 'description', 'workdir'],
  bash: ['command', 'description'],
  win_bash: ['command', 'workdir'],
  read: ['file_path'],
  write: ['file_path'],
  edit: ['file_path'],
  read_image: ['file_path'],
  glob: ['pattern', 'path'],
  grep: ['pattern', 'path'],
  skill: ['name'],
  web_search: ['queries'],
  web_fetch: ['url'],
  web_call: ['action'],
  browser_call: ['action'],
  browser_navigate: ['url'],
  subagent: ['description', 'name'],
  subagent_fork: ['description', 'name'],
  send_message: ['agent'],
  present: ['files'],
  todo_write: ['todos'],
  ask_user_question: ['questions'],
  job_output: ['job_id'],
  job_kill: ['job_id'],
  bilibili_extract: ['url'],
  office_render: ['path'],
  workflow: ['meta'],
})

/** 失败结果只留最关键的几十个字，成功结果只留长度。 */
function resultDigest(data) {
  const error = data?.error
  if (error !== undefined || data?.message?.isError === true) {
    const name = typeof error?.name === 'string' ? error.name : ''
    const code = typeof error?.code === 'string' ? error.code : ''
    const reason = typeof error?.reason === 'string' ? error.reason : ''
    const body = textOfBlocks(data?.message?.content)
    const label = [name, code].filter(Boolean).join('/')
    const detail = oneLine(reason || body, 200)
    return oneLine([label, detail].filter(Boolean).join(' · '), 220)
  }
  const body = textOfBlocks(data?.message?.content)
  if (body.trim() === '') return ''
  return `${body.trim().length} 字结果`
}

// ------------------------------------------------------------------ entry

function newEntry(sessionId) {
  return {
    sessionId,
    live: false,
    nextSeq: 0,
    revision: undefined,
    title: '',
    cwd: '',
    provider: '',
    model: '',
    turn: 0,
    step: 0,
    turns: 0,
    turnStartAt: 0,
    stepStartAt: 0,
    lastEventAt: 0,
    lastEventType: '',
    turnEndKind: '',
    turnEndAt: 0,
    toolCalls: 0,
    toolErrors: 0,
    events: 0,
    pending: new Map(),
    timeline: [],
    files: new Map(),
    userMessages: [],
    assistantTexts: [],
    todo: null,
    goal: null,
    planMode: null,
    approvals: new Map(),
    jobs: new Map(),
    retries: [],
    toolErrorList: [],
    compactions: [],
    presented: [],
    usage: null,
    updatedAt: 0,
  }
}

function pushCapped(list, item, limit) {
  list.push(item)
  while (list.length > limit) list.shift()
}

function normalizeGoal(data) {
  const source = data && typeof data === 'object' ? (data.goal ?? data) : undefined
  if (!source || typeof source !== 'object') return null
  const objective = typeof source.objective === 'string' ? source.objective.trim() : ''
  if (objective === '' && source.kind === 'clear') return null
  const round = Number(source.round ?? source.rounds ?? 0)
  const maxRounds = Number(source.maxRounds ?? source.max_goal_rounds ?? 0)
  const status = typeof source.status === 'string' ? source.status : ''
  if (objective === '') return null
  return {
    objective: oneLine(objective, 240),
    round: Number.isFinite(round) ? round : 0,
    maxRounds: Number.isFinite(maxRounds) ? maxRounds : 0,
    status,
  }
}

/** 增量吸收一批事件（升序）到派生状态。 */
function absorbEvents(entry, events) {
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const seq = Number(event.seq)
    if (Number.isFinite(seq) && seq + 1 > entry.nextSeq) entry.nextSeq = seq + 1
    entry.events += 1
    const time = Number(event.time)
    if (Number.isFinite(time)) entry.lastEventAt = Math.max(entry.lastEventAt, time)
    entry.lastEventType = typeof event.type === 'string' ? event.type : entry.lastEventType
    const data = event.data
    const stamp = Number.isFinite(time) ? time : Date.now()

    switch (event.type) {
      case 'session/title': {
        const title = typeof data?.title === 'string' ? data.title.trim() : ''
        if (title !== '') entry.title = title
        break
      }
      case 'model/selection': {
        if (typeof data?.provider === 'string' && data.provider !== '') entry.provider = data.provider
        if (typeof data?.model === 'string' && data.model !== '') entry.model = data.model
        break
      }
      case 'turn/start': {
        const turn = Number(data?.turn)
        if (Number.isFinite(turn)) {
          entry.turn = turn
          entry.turns = Math.max(entry.turns, turn)
        }
        entry.turnStartAt = stamp
        entry.stepStartAt = 0
        entry.step = 0
        entry.turnEndKind = ''
        entry.pending.clear()
        for (const item of entry.timeline) {
          if (item.status === 'running') item.status = 'unknown'
        }
        break
      }
      case 'turn/end': {
        entry.turnEndKind = typeof data?.reason?.kind === 'string' ? data.reason.kind : ''
        entry.turnEndAt = stamp
        entry.pending.clear()
        for (const item of entry.timeline) {
          if (item.status === 'running') item.status = 'unknown'
        }
        break
      }
      case 'request/header': {
        const config = data?.header?.config
        if (config && typeof config === 'object') {
          if (typeof config.provider === 'string' && config.provider !== '') entry.provider = config.provider
          if (typeof config.model === 'string' && config.model !== '') entry.model = config.model
        }
        break
      }
      case 'step/start': {
        const step = Number(data?.step)
        if (Number.isFinite(step)) entry.step = step
        entry.stepStartAt = stamp
        break
      }
      case 'user/message': {
        const kind = data?.source?.kind
        if (kind !== 'user') break
        const text = textOfBlocks(data?.content).trim()
        if (text === '') break
        pushCapped(entry.userMessages, { t: stamp, turn: entry.turn, text: clip(text, DEFAULTS.userChars) }, DEFAULTS.userLimit)
        break
      }
      case 'assistant/message': {
        const text = textOfBlocks(data?.message?.content).trim()
        const usage = data?.usage
        if (usage && typeof usage === 'object') entry.usage = usage
        if (text === '') break
        pushCapped(entry.assistantTexts, {
          t: stamp,
          turn: entry.turn,
          step: entry.step,
          text: clip(text, DEFAULTS.assistantChars),
          interrupted: data?.interrupted === true,
        }, DEFAULTS.assistantLimit)
        break
      }
      case 'tool/call': {
        const callId = typeof data?.callId === 'string' ? data.callId : ''
        const name = typeof data?.name === 'string' ? data.name : 'tool'
        const args = typeof data?.arguments === 'string' ? data.arguments : ''
        const item = {
          callId,
          t: stamp,
          turn: entry.turn,
          step: entry.step,
          name,
          summary: summarizeArgs(name, args),
          status: 'running',
          ms: 0,
          error: '',
        }
        entry.toolCalls += 1
        entry.pending.set(callId, { name, summary: item.summary, at: stamp, turn: entry.turn, step: entry.step })
        pushCapped(entry.timeline, item, DEFAULTS.timelineLimit)
        const touched = touchedFile(name, args)
        if (touched !== '') {
          const existing = entry.files.get(touched) ?? { path: touched, writes: 0, lastAt: 0, lastTool: name }
          existing.writes += 1
          existing.lastAt = stamp
          existing.lastTool = name
          entry.files.delete(touched)
          entry.files.set(touched, existing)
          while (entry.files.size > 40) {
            const oldest = entry.files.keys().next().value
            if (oldest === undefined) break
            entry.files.delete(oldest)
          }
        }
        if (name === 'todo_write') {
          const args2 = parseJson(args)
          const todos = Array.isArray(args2?.todos) ? args2.todos : []
          if (todos.length > 0) entry.todo = { t: stamp, items: normalizeTodos(todos), from: 'call' }
        }
        break
      }
      case 'tool/result': {
        const callId = typeof data?.message?.toolCallId === 'string' ? data.message.toolCallId : ''
        const detail = resultDigest(data)
        const failed = data?.error !== undefined || data?.message?.isError === true
        let matched = false
        for (let index = entry.timeline.length - 1; index >= 0; index -= 1) {
          const item = entry.timeline[index]
          if (item.callId !== callId || item.status !== 'running') continue
          item.status = failed ? 'error' : 'ok'
          item.ms = Math.max(0, stamp - item.t)
          item.error = failed ? detail : ''
          matched = true
          break
        }
        if (!matched && entry.timeline.length > 0) {
          const last = entry.timeline[entry.timeline.length - 1]
          if (last.status === 'running' && callId === '') {
            last.status = failed ? 'error' : 'ok'
            last.ms = Math.max(0, stamp - last.t)
            last.error = failed ? detail : ''
          }
        }
        entry.pending.delete(callId)
        if (failed) {
          entry.toolErrors += 1
          const name = entry.timeline[entry.timeline.length - 1]?.name ?? 'tool'
          pushCapped(entry.toolErrorList, {
            t: stamp,
            turn: entry.turn,
            step: entry.step,
            name,
            detail,
          }, DEFAULTS.errorLimit)
        }
        break
      }
      case 'todo/write': {
        const todos = Array.isArray(data?.todos) ? data.todos : []
        if (todos.length > 0) entry.todo = { t: stamp, items: normalizeTodos(todos), from: 'event' }
        break
      }
      case 'goal/change': {
        const goal = normalizeGoal(data)
        entry.goal = goal === null ? null : { ...goal, t: stamp }
        break
      }
      case 'plan/mode': {
        entry.planMode = data?.active === true
        break
      }
      case 'approval/asked': {
        const id = typeof data?.id === 'string' ? data.id : `approval-${seq}`
        entry.approvals.set(id, {
          toolName: typeof data?.toolName === 'string' ? data.toolName : 'tool',
          reason: oneLine(data?.reason ?? '', 160),
          at: stamp,
        })
        break
      }
      case 'approval/decided': {
        const id = typeof data?.id === 'string' ? data.id : ''
        if (id !== '') entry.approvals.delete(id)
        break
      }
      case 'llm/retry': {
        pushCapped(entry.retries, {
          t: stamp,
          turn: entry.turn,
          step: entry.step,
          provider: typeof data?.provider === 'string' ? data.provider : '',
          retry: Number(data?.retry ?? 0),
        }, DEFAULTS.retryLimit)
        break
      }
      case 'job/registered': {
        const id = typeof data?.jobId === 'string' ? data.jobId : ''
        if (id === '') break
        entry.jobs.set(id, {
          id,
          label: oneLine(data?.label ?? '', 120),
          kind: oneLine(data?.kind ?? '', 40),
          startedAt: Number(data?.startedAt ?? stamp),
          settledAt: 0,
        })
        while (entry.jobs.size > 24) {
          const oldest = entry.jobs.keys().next().value
          if (oldest === undefined) break
          entry.jobs.delete(oldest)
        }
        break
      }
      case 'job/settled': {
        const id = typeof data?.jobId === 'string' ? data.jobId : ''
        if (id === '') break
        const existing = entry.jobs.get(id) ?? { id, label: oneLine(data?.label ?? '', 120), kind: oneLine(data?.kind ?? '', 40), startedAt: Number(data?.startedAt ?? stamp), settledAt: 0 }
        existing.settledAt = stamp
        entry.jobs.set(id, existing)
        break
      }
      case 'compaction/start': {
        pushCapped(entry.compactions, { t: stamp, turn: entry.turn }, 4)
        break
      }
      case 'deliverables/presented': {
        const files = Array.isArray(data?.files)
          ? data.files.map(item => (typeof item === 'string' ? item : item?.path ?? item?.name ?? '')).filter(Boolean)
          : []
        if (files.length > 0) pushCapped(entry.presented, { t: stamp, files: files.map(item => oneLine(item, 120)) }, 4)
        break
      }
      default:
        break
    }
  }
  entry.updatedAt = Date.now()
}

/** 哪些工具算「写了文件」以及它写的路径；找不到路径返回 ''。 */
const FILE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace', 'present', 'office_render', 'office_convert', 'wps_write'])

function touchedFile(name, raw) {
  if (FILE_TOOLS.has(name) !== true) return ''
  const args = parseJson(raw)
  if (args === undefined || args === null || typeof args !== 'object') return ''
  const direct = args.file_path ?? args.path ?? args.filePath
  if (typeof direct === 'string' && direct.trim() !== '') return oneLine(direct, 200)
  if (Array.isArray(args.files)) {
    const first = args.files.find(item => typeof item === 'string' && item.trim() !== '')
    if (typeof first === 'string') return oneLine(first, 200)
  }
  if (typeof args.patch === 'string') {
    const match = /\*\*\* (?:Update|Add) File: (.+)$/mu.exec(args.patch)
    if (match !== null) return oneLine(match[1], 200)
  }
  return ''
}

function normalizeTodos(items) {  const output = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const content = typeof item.content === 'string' ? item.content.trim() : ''
    if (content === '') continue
    const status = item.status === 'completed' || item.status === 'in_progress' ? item.status : 'pending'
    output.push({ content: oneLine(content, 160), status })
  }
  return output
}

// ------------------------------------------------------------------ digest

function describePending(entry, now) {
  const rows = []
  for (const item of entry.pending.values()) {
    rows.push({ name: item.name, summary: item.summary, forMs: Math.max(0, now - item.at), turn: item.turn })
  }
  return rows
}

function renderDigest(entry, context) {
  const { now, status, live, streaming } = context
  const lines = []
  const section = (title, body) => {
    if (!body) return
    lines.push('')
    lines.push(title)
    for (const line of body) lines.push(`  ${line}`)
  }

  lines.push(`【会话】${entry.title || '（未命名会话）'}`)
  if (entry.cwd) lines.push(`【目录】${entry.cwd}`)
  lines.push(`【模型】${entry.provider || '?'} / ${entry.model || '?'}`)
  lines.push(`【观察时间】${fmtStamp(now)} · 摘要覆盖第 1–${entry.nextSeq} 条事件 · 数据源：${live ? '进程内实时日志' : '落盘日志'}`)

  const statusText = status === 'running' ? '运行中（智能体正在工作）'
    : status === 'idle' ? '空闲（没有在跑的轮次）'
      : '已结束（会话不在本进程内，下面全部来自落盘日志）'
  const runtime = []
  runtime.push(`第 ${entry.turn} 轮`)
  runtime.push(`第 ${entry.step} 步`)
  if (status === 'running' && entry.turnStartAt > 0) {
    runtime.push(`本轮已运行 ${fmtDuration(Math.max(0, now - entry.turnStartAt))}`)
  } else if (entry.turnStartAt > 0 && entry.turnEndAt > entry.turnStartAt) {
    runtime.push(`上一轮用时 ${fmtDuration(entry.turnEndAt - entry.turnStartAt)}（${fmtClock(entry.turnEndAt)} 结束）`)
  }
  if (entry.lastEventAt > 0) runtime.push(`距最近一条日志 ${fmtDuration(Math.max(0, now - entry.lastEventAt))}`)
  if (entry.toolCalls > 0) runtime.push(`累计工具调用 ${entry.toolCalls} 次${entry.toolErrors > 0 ? `（失败 ${entry.toolErrors}）` : ''}`)
  lines.push(`【运行状态】${statusText} · ${runtime.join(' · ')}`)
  if (entry.turnEndKind !== '') lines.push(`【上一轮结束原因】${entry.turnEndKind}`)

  const pending = describePending(entry, now)
  if (pending.length > 0) {
    const rows = pending.slice(0, 3).map(item => `${item.name}（已 ${fmtDuration(item.forMs)}）${item.summary ? `：${item.summary}` : ''}`)
    lines.push(`【正在执行（工具已发起、还没拿到结果）】${rows.join(' ／ ')}`)
  } else if (status === 'running') {
    const silence = entry.lastEventAt > 0 ? Math.max(0, now - entry.lastEventAt) : 0
    lines.push(`【正在执行】当前没有未完成的工具调用；${silence > 20000 ? `已静默 ${fmtDuration(silence)}，可能在等待模型输出、审批或其他进程` : '应处于两次工具调用之间的模型思考/输出阶段'}`)
  }

  if (streaming && streaming.active) {
    const tail = oneLine(streaming.tail, 200)
    const produced = Number(streaming.chars ?? 0) > 0 ? `本次已产生 ${streaming.chars} 字` : '刚开始输出（还没有正文）'
    lines.push(`【模型正在输出】是 · ${produced}${tail ? ` · 尾部：「${tail}」` : ''}`)
  }

  const approvals = [...entry.approvals.values()]
  if (approvals.length > 0) {
    lines.push(`【等待用户审批】${approvals.map(item => `${item.toolName}${item.reason ? `（${item.reason}）` : ''}，已等 ${fmtDuration(Math.max(0, now - item.at))}`).join('；')}`)
  }

  if (entry.planMode === true) {
    lines.push('【计划模式】开启（此时主要在产出计划，不执行改动）')
  }

  if (entry.goal) {
    const goal = entry.goal
    lines.push(`【目标】「${goal.objective}」${goal.round > 0 ? ` · 第 ${goal.round}${goal.maxRounds > 0 ? `/${goal.maxRounds}` : ''} 轮` : ''}${goal.status ? ` · ${goal.status}` : ''}`)
  }

  if (entry.todo && entry.todo.items.length > 0) {
    const items = entry.todo.items
    const done = items.filter(item => item.status === 'completed').length
    const active = items.filter(item => item.status === 'in_progress').length
    const body = [`最新一次 todo_write（${fmtClock(entry.todo.t)}）：完成 ${done} / 进行中 ${active} / 未开始 ${items.length - done - active}`]
    for (const item of items.slice(0, 12)) {
      const mark = item.status === 'completed' ? '[完成]' : item.status === 'in_progress' ? '[进行中]' : '[未开始]'
      body.push(`${mark} ${item.content}`)
    }
    if (items.length > 12) body.push(`… 另有 ${items.length - 12} 项`)
    section('【待办清单（智能体自己写的计划）】', body)
  }

  if (entry.userMessages.length > 0) {
    const recent = entry.userMessages.slice(-1)[0]
    section('【用户最近一次的要求】', [`（第 ${recent.turn} 轮 ${fmtClock(recent.t)}）${recent.text}`])
  }

  const earlierUsers = entry.userMessages.slice(0, -1).slice(-2)
  if (earlierUsers.length > 0) {
    section('【更早的用户要求（节选）】', earlierUsers.map(item => `（第 ${item.turn} 轮）${oneLine(item.text, 320)}`))
  }

  if (entry.assistantTexts.length > 0) {
    const rows = entry.assistantTexts.slice(-DEFAULTS.assistantShown).reverse()
    section('【智能体最近说过的话（原文节选，新→旧）】', rows.map(item => `· 第 ${item.turn} 轮 ${fmtClock(item.t)}${item.interrupted ? '（被打断）' : ''}：${item.text}`))
  }

  if (entry.timeline.length > 0) {
    const rows = entry.timeline.slice(-DEFAULTS.timelineShown).reverse()
    const body = rows.map(item => {
      const mark = item.status === 'ok' ? '✓' : item.status === 'error' ? '✗' : item.status === 'running' ? '…' : '?'
      const cost = item.status === 'ok' || item.status === 'error' ? ` ${fmtDuration(item.ms)}` : ''
      const detail = item.status === 'error' ? ` ← ${oneLine(item.error, 120)}` : ''
      return `${fmtClock(item.t)} 第${item.turn}轮/第${item.step}步 ${item.name} ${mark}${cost} · ${item.summary}${detail}`
    })
    section('【工具调用时间线（新→旧）】', body)
  }

  const problems = []
  for (const item of entry.toolErrorList.slice().reverse().slice(0, 5)) {
    problems.push(`工具失败 · 第 ${item.turn} 轮 ${fmtClock(item.t)} ${item.name}：${item.detail}`)
  }
  for (const item of entry.retries.slice().reverse().slice(0, 3)) {
    problems.push(`模型请求重试 · 第 ${item.turn} 轮/第 ${item.step} 步 ${item.provider || ''} 第 ${item.retry} 次 · ${fmtClock(item.t)}`)
  }
  for (const item of entry.compactions.slice().reverse().slice(0, 2)) {
    problems.push(`上下文压缩 · ${fmtClock(item.t)}（说明此前上下文接近上限）`)
  }
  if (problems.length > 0) section('【异常与受限】', problems)

  const jobRows = [...entry.jobs.values()]
  if (jobRows.length > 0) {
    section('【后台任务】', jobRows.slice(-5).map(item => `${item.kind || 'job'}「${item.label || item.id}」${item.settledAt > 0 ? `已结束 ${fmtClock(item.settledAt)}` : `运行中（已 ${fmtDuration(Math.max(0, now - item.startedAt))}）`}`))
  }

  if (entry.files.size > 0) {
    const rows = [...entry.files.values()]
      .sort((left, right) => right.lastAt - left.lastAt)
      .slice(0, 12)
      .map(item => `${fmtClock(item.lastAt)} ${item.lastTool} ×${item.writes} · ${item.path}`)
    section('【本次会话写过/提交的文件（新→旧，最多 12 条）】', rows)
  }

  if (entry.presented.length > 0) {
    const last = entry.presented.slice(-1)[0]
    section('【已声明的交付件】', last.files.slice(0, 6))
  }

  if (entry.usage && typeof entry.usage === 'object') {
    const input = Number(entry.usage.inputTokens ?? 0)
    const output = Number(entry.usage.outputTokens ?? 0)
    if (Number.isFinite(input) && (input > 0 || output > 0)) {
      lines.push(`【上下文规模】最近一次请求：输入 ${input} tokens / 输出 ${output} tokens`)
    }
  }

  const text = lines.join('\n').trim()
  return text.length <= DEFAULTS.maxDigestChars ? text : `${text.slice(0, DEFAULTS.maxDigestChars - 20)}\n…（摘要已截断）`
}

// ------------------------------------------------------------------ store

class ObserverStore {
  constructor(ctx, options) {
    this.ctx = ctx
    this.options = options
    this.entries = new Map()
    this.pending = new Map()
    this.streams = new Map()
    this.briefs = new Map()
  }

  service(name) {
    const service = this.ctx.get(name)
    return service === undefined || service === null ? undefined : service
  }

  /** 监听进程内 assistant 流，给「模型正在输出」提供实时尾巴（只读）。 */
  attachStreamFeed() {
    const on = this.ctx.on?.bind(this.ctx)
    if (typeof on !== 'function') return () => {}
    const off = this.ctx.on('agent/assistant-stream', payload => {
      try {
        const agent = payload?.agent
        const frame = payload?.frame
        const sessionId = agent?.session?.id
        if (typeof sessionId !== 'string' || !frame) return
        const current = this.streams.get(sessionId) ?? { active: false, text: '', chars: 0, startedAt: 0, turn: 0, step: 0 }
        if (frame.type === 'start') {
          this.streams.set(sessionId, { active: true, text: '', chars: 0, startedAt: Date.now(), turn: Number(frame.turn ?? 0), step: Number(frame.step ?? 0) })
          return
        }
        if (frame.type === 'end') {
          current.active = false
          this.streams.set(sessionId, current)
          return
        }
        if (frame.type === 'chunk') {
          const chunk = frame.chunk
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
            current.active = true
            current.chars = (current.chars ?? 0) + chunk.text.length
            const next = `${current.text ?? ''}${chunk.text}`
            current.text = next.length > DEFAULTS.streamTailChars ? next.slice(next.length - DEFAULTS.streamTailChars) : next
            if (!current.startedAt) current.startedAt = Date.now()
            this.streams.set(sessionId, current)
          }
        }
      } catch {
        /* 流式旁听失败不能影响主流程 */
      }
    })
    return () => {
      try {
        off?.()
      } catch {
        /* ignore */
      }
    }
  }

  /** 取某个会话的派生状态；live 会话走内存，落盘会话走 persistence。 */
  async entry(sessionId, signal) {
    const inflight = this.pending.get(sessionId)
    if (inflight !== undefined) return await inflight
    const work = this.build(sessionId, signal).finally(() => this.pending.delete(sessionId))
    this.pending.set(sessionId, work)
    return await work
  }

  async build(sessionId, signal) {
    const sessions = this.service('sessions')
    const live = sessions?.get?.(sessionId)
    if (live) {
      const entry = this.entries.get(sessionId) ?? newEntry(sessionId)
      entry.live = true
      const header = live.header
      if (header && typeof header.cwd === 'string' && header.cwd !== '') entry.cwd = header.cwd
      const total = Number(live.seq ?? 0)
      if (entry.nextSeq > total) {
        // 日志被替换/回退：重建
        this.entries.delete(sessionId)
        return await this.build(sessionId, signal)
      }
      if (entry.nextSeq < total) {
        const events = live.snapshotEvents?.(entry.nextSeq) ?? []
        if (events.length > 0) absorbEvents(entry, events)
      }
      this.entries.set(sessionId, entry)
      return entry
    }

    const persistence = this.service('sessionPersistence')
    if (!persistence) throw new Error('session-persistence-unavailable')
    const stat = await persistence.stat(sessionId, { signal })
    if (stat === undefined || stat === null) throw new Error('session-not-found')
    const cached = this.entries.get(sessionId)
    const count = Number(stat.eventCount ?? 0)
    if (cached && cached.nextSeq > 0 && Number.isFinite(count) && count >= cached.nextSeq) {
      if (cached.revision === stat.revision && count === cached.nextSeq) {
        cached.live = false
        return cached
      }
      try {
        const events = await this.readPersisted(sessionId, cached.nextSeq, signal)
        if (events.length === 0 && count !== cached.nextSeq) throw new Error('observer-position-mismatch')
        if (events.length > 0) absorbEvents(cached, events)
        cached.live = false
        cached.revision = stat.revision
        // 同 full build：只向前对齐，绝不回缩已吸收的进度。
        if (count > cached.nextSeq) cached.nextSeq = count
        this.entries.set(sessionId, cached)
        return cached
      } catch {
        this.entries.delete(sessionId)
      }
    }
    const entry = newEntry(sessionId)
    entry.live = false
    const header = stat.header ?? {}
    if (typeof header.cwd === 'string' && header.cwd !== '') entry.cwd = header.cwd
    const events = await this.readPersisted(sessionId, 0, signal)
    absorbEvents(entry, events)
    entry.revision = stat.revision
    // eventCount 计入了所有结构事件，通常 ≥ 实际读到的最大 seq；只允许向前对齐，
    // 绝不因为元数据偏小就把已吸收的进度往回缩（否则下次会重复吸收同一批事件）。
    if (Number.isFinite(count) && count > entry.nextSeq) entry.nextSeq = count
    this.entries.set(sessionId, entry)
    return entry
  }

  async readPersisted(sessionId, offset, signal) {
    const persistence = this.service('sessionPersistence')
    if (!persistence) throw new Error('session-persistence-unavailable')
    const handle = await persistence.open(sessionId, 'read', { signal })
    try {
      const result = await handle.read(offset, undefined, { signal })
      return Array.isArray(result?.events) ? result.events : []
    } finally {
      try {
        await handle.close()
      } catch {
        /* 读句柄关不掉没有耐久性损失 */
      }
    }
  }

  /** 状态快照（给客户端轮询）。 */
  async state(sessionId, options = {}) {
    const entry = await this.entry(sessionId, options.signal)
    const now = Date.now()
    const agents = this.service('agents')
    const agent = agents?.get?.(sessionId)
    const agentStatus = agent?.status
    const status = agentStatus === 'running' ? 'running' : agentStatus === 'idle' ? 'idle' : (entry.live ? 'idle' : 'ended')
    const streaming = this.streams.get(sessionId)
    const pending = describePending(entry, now)
    const timeline = entry.timeline.slice(-DEFAULTS.timelineShown).reverse().map(item => ({
      t: item.t,
      turn: item.turn,
      step: item.step,
      name: item.name,
      summary: item.summary,
      status: item.status,
      ms: item.ms,
      error: item.error,
    }))
    const todo = entry.todo === null ? null : {
      t: entry.todo.t,
      items: entry.todo.items,
      done: entry.todo.items.filter(item => item.status === 'completed').length,
      total: entry.todo.items.length,
    }
    const payload = {
      ok: true,
      sessionId,
      live: entry.live,
      status,
      title: entry.title,
      cwd: entry.cwd,
      provider: entry.provider,
      model: entry.model,
      turn: entry.turn,
      step: entry.step,
      turns: entry.turns,
      events: entry.nextSeq,
      liveEvents: entry.events,
      turnStartAt: entry.turnStartAt,
      stepStartAt: entry.stepStartAt,
      lastEventAt: entry.lastEventAt,
      lastEventType: entry.lastEventType,
      turnEndKind: entry.turnEndKind,
      toolCalls: entry.toolCalls,
      toolErrors: entry.toolErrors,
      pending,
      streaming: streaming && streaming.active
        ? { active: true, chars: streaming.chars, forMs: Math.max(0, now - (streaming.startedAt || now)), tail: streaming.tail ?? streaming.text?.slice(-400) ?? '' }
        : null,
      todo,
      goal: entry.goal,
      planMode: entry.planMode,
      approvals: [...entry.approvals.values()].map(item => ({ ...item, forMs: Math.max(0, now - item.at) })),
      jobs: [...entry.jobs.values()],
      retries: entry.retries,
      errors: entry.toolErrorList.slice().reverse(),
      compactions: entry.compactions,
      presented: entry.presented,
      usage: entry.usage,
      userMessages: entry.userMessages.slice(-3).reverse(),
      assistantTexts: entry.assistantTexts.slice(-3).reverse(),
      timeline,
      digestChars: 0,
      serverNow: now,
    }
    if (options.digest === true) {
      const context = { now, status, live: entry.live, streaming }
      payload.digest = renderDigest(entry, context)
      payload.digestChars = payload.digest.length
    }
    return { entry, payload, status, now, streaming }
  }

  /** 供 LLM 使用的上下文（摘要 + 元信息）。 */
  async context(sessionId, signal) {
    const { entry, status, now, streaming } = await this.state(sessionId, { signal })
    const digest = renderDigest(entry, { now, status, live: entry.live, streaming })
    return { entry, status, now, streaming, digest }
  }

  rememberBrief(sessionId, seq, text) {
    this.briefs.set(sessionId, { seq, at: Date.now(), text })
    if (this.briefs.size > 50) {
      const oldest = this.briefs.keys().next().value
      if (oldest !== undefined) this.briefs.delete(oldest)
    }
  }
}

// ------------------------------------------------------------------ prompts

const SYSTEM_BRIEF = [
  '你是「会话观察员」：一个只读日志、不在主会话里的旁观者。',
  '你在看另一个正在工作的智能体的运行日志。你不能执行工具、不能修改任何东西，也不要把自己当成执行者。',
  '',
  '任务：只依据下面给出的「会话日志摘要」写一段极简状态简报，必须严格按以下四个二级标题、固定顺序输出 Markdown：',
  '',
  '## 正在做',
  '（1–2 行：此刻在做什么具体动作、为哪个目标服务）',
  '',
  '## 进度',
  '（1–3 行：已经完成了什么、正在进行什么、还剩什么；有 todo 清单时按清单说）',
  '',
  '## 接下来',
  '（1–3 条有序步骤：根据日志推断下一步最可能做什么，每条前标「推断」）',
  '',
  '## 是否顺利',
  '（先给一个判断词：顺利 / 有风险 / 疑似卡住 / 已收尾，再跟一句依据）',
  '',
  '硬性要求：',
  '- 只写摘要里有证据的事；引用具体工具名、轮次、步骤、耗时或错误信息。',
  '- 摘要没写的不要编；信息不足就写「观察不到，缺少 ××」。',
  '- 不重复用户原话，不逐条复述日志，不复述本说明。',
  '- 全文中文，总长不超过 400 字。',
].join('\n')

const SYSTEM_ASK = [
  '你是「会话观察员」：一个只读日志、不在主会话里的旁观者。',
  '你在回答用户关于另一个智能体当前工作状态的问题（在干什么 / 进度 / 计划 / 顺不顺利 / 为什么慢 / 是否卡住）。',
  '你不能执行工具，不能修改任何东西，也不能声称自己做了某事。',
  '',
  '回答要求：',
  '- 只依据「会话日志摘要」；摘要没提的，直接说观察不到，并指出需要什么信息才能判断。',
  '- 引用具体证据：工具名、第几轮/第几步、时间点、耗时、错误名，让用户能核对。',
  '- 默认简短：3–6 句、200 字以内；用户明确要细节时才展开成列表，最长 500 字。',
  '- 不要逐条复述工具时间线，也不要重复用户原话；只挑支撑结论的那两三条证据。',
  '- 估算时间只能基于摘要里的节奏与已耗时，并注明「粗略估计」。',
  '- 用用户提问的语言回答（默认中文）。',
].join('\n')

function contextBlock(context, now) {
  const clock = new Date(now)
  const minutes = String(clock.getMinutes()).padStart(2, '0')
  return [
    '=== 会话日志摘要（唯一信息来源）===',
    context.digest,
    '=== 摘要结束 ===',
    `（摘要生成于 ${fmtStamp(context.now)}；状态：${context.status}；若「距最近一条日志」很大而状态仍是运行中，说明当前处在长时间等待中）`,
  ].join('\n')
}

/**
 * 解析本次调用的 provider/model。
 * 优先级：用户在本插件里手动选的 → patch config（provider+model 成对给）→ DSH 默认模型。
 * 手动选择放最前，因为它是用户在界面上刚做的显式动作；选过的 provider 已卸载时
 * 自动跳过，`source` 如实标注来源，界面据此显示「跟随 / 钉住哪个」。
 */
function resolveRoute(ctx, options, stored) {
  if (stored !== null && stored !== undefined
    && typeof stored.provider === 'string' && stored.provider !== ''
    && typeof stored.model === 'string' && stored.model !== '') {
    if (registeredProviders(ctx).some(item => item.id === stored.provider)) {
      return { provider: stored.provider, model: stored.model, source: 'plugin' }
    }
  }
  if (typeof options.provider === 'string' && options.provider !== ''
    && typeof options.model === 'string' && options.model !== '') {
    return { provider: options.provider, model: options.model, source: 'config' }
  }
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? {}
  const provider = selection.provider
  const model = selection.model
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
    throw new Error('no-default-model')
  }
  return { provider, model, source: 'default' }
}

/**
 * 组装一次问答的 messages。
 *
 * assistant 消息**必须带 source**：`dsh-llm` 在 `forAdapter()` 里会读
 * `message.source.replayState`，缺 source 会抛
 * 「Cannot read properties of undefined (reading 'replayState')」——这正是
 * 首次提问成功、第二次带历史时必崩的原因。
 */
function buildMessages(history, userContent, route) {
  const messages = []
  const list = Array.isArray(history) ? history.slice(-DEFAULTS.maxHistory) : []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    if (text === '') continue
    const content = [{ type: 'text', text: clip(text, DEFAULTS.historyItemChars) }]
    if (item.role === 'assistant') {
      messages.push({
        role: 'assistant',
        content,
        source: { kind: 'model', provider: route.provider, model: route.model },
      })
    } else {
      messages.push({ role: 'user', content })
    }
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: userContent }] })
  return messages
}

// ------------------------------------------------------------------ llm

async function streamLlm(ctx, options, callbacks, stored) {
  const llm = ctx.get('llm')
  if (llm === undefined || llm === null) throw new Error('llm-unavailable')
  const route = resolveRoute(ctx, options, stored)
  const { provider, model } = route
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(new Error('observer-timeout')), options.timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal
  const started = Date.now()
  let text = ''
  let usage = null
  let finish = null
  try {
    callbacks.onMeta?.({ provider, model, started })
    const stream = llm.stream({
      provider,
      model,
      system: options.system,
      messages: options.messages,
      maxTokens: options.maxTokens,
      signal,
    })
    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta') {
        if (typeof chunk.text === 'string' && chunk.text !== '') {
          text += chunk.text
          callbacks.onDelta?.(chunk.text)
        }
        continue
      }
      if (chunk.type === 'usage') {
        usage = chunk.usage ?? null
        continue
      }
      if (chunk.type === 'finish') {
        finish = chunk.reason ?? null
      }
    }
  } finally {
    clearTimeout(timer)
  }
  if (finish && (finish.kind === 'error' || finish.kind === 'aborted')) {
    const failure = finish.failure ?? {}
    const code = typeof failure.code === 'string' && failure.code !== '' ? `（${failure.code}）` : ''
    throw new Error(`${failure.message ?? '模型请求失败'}${code}`)
  }
  return { text, usage, finish, provider, model, ms: Date.now() - started }
}

// ------------------------------------------------------------------ sse

function sseResponse(run) {
  const encoder = new TextEncoder()
  let closed = false
  const stream = new ReadableStream({
    async start(controller) {
      const send = payload => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
        } catch {
          closed = true
        }
      }
      try {
        await run(send)
      } catch (error) {
        if (!closed) {
          send({ t: 'error', message: errorText(error) })
        }
      } finally {
        if (!closed) {
          closed = true
          try {
            controller.close()
          } catch {
            /* already closed by the consumer */
          }
        }
      }
    },
    cancel() {
      closed = true
    },
  })
  return new Response(stream, { headers: SSE_HEADERS })
}

async function readJsonBody(request) {
  try {
    const body = await request.json()
    return body && typeof body === 'object' ? body : {}
  } catch {
    return {}
  }
}

// ------------------------------------------------------------------ apply

export function apply(ctx, rawConfig = {}) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const options = {
    provider: typeof config.provider === 'string' ? config.provider.trim() : '',
    model: typeof config.model === 'string' ? config.model.trim() : '',
    maxOutputTokens: Number.isFinite(config.maxOutputTokens) ? Math.max(64, Math.floor(config.maxOutputTokens)) : 0,
    timeoutMs: Number.isFinite(config.timeoutMs) ? Math.max(5000, Math.floor(config.timeoutMs)) : DEFAULTS.timeoutMs,
  }
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  const store = new ObserverStore(ctx, options)
  ctx.effect(() => store.attachStreamFeed(), 'session-observer: stream feed')
  // 模型选择：内存里是当前生效值，落盘的是用户的选择（null = 跟随默认）
  const modelState = { current: loadStoredModel() }

  const routeSignal = request => {
    const parts = [request.signal, lifetime.signal]
    return AbortSignal.any(parts)
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE_PING,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => Response.json({ ok: true, version: '0.2.0' }, { headers: NO_STORE }),
  }), 'session-observer: ping route')

  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE_STATE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async request => {
      const url = new URL(request.url, 'http://localhost')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      if (sessionId === '') {
        return Response.json({ ok: false, error: 'sessionId-required' }, { status: 400, headers: NO_STORE })
      }
      const started = Date.now()
      try {
        const { payload } = await store.state(sessionId, {
          signal: routeSignal(request),
          digest: url.searchParams.get('digest') === '1',
        })
        payload.ms = Date.now() - started
        return Response.json(payload, { headers: NO_STORE })
      } catch (error) {
        const message = errorText(error)
        const status = message === 'session-not-found' ? 404
          : message === 'session-persistence-unavailable' ? 503 : 500
        return Response.json({ ok: false, error: message }, { status, headers: NO_STORE })
      }
    },
  }), 'session-observer: state route')

  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE_BRIEF,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async request => {
      const body = await readJsonBody(request)
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      if (sessionId === '') {
        return Response.json({ ok: false, error: 'sessionId-required' }, { status: 400, headers: NO_STORE })
      }
      const signal = routeSignal(request)
      const force = body.force === true
      return sseResponse(async send => {
        const context = await store.context(sessionId, signal)
        const previous = store.briefs.get(sessionId)
        if (!force && previous !== undefined
          && previous.seq === context.entry.nextSeq
          && Date.now() - previous.at < DEFAULTS.autoBriefWindowMs) {
          send({ t: 'skipped', reason: 'no-change', seq: context.entry.nextSeq, at: previous.at, text: previous.text })
          return
        }
        const userContent = [
          contextBlock(context, context.now),
          '',
          '请按系统说明输出四段简报。',
        ].join('\n')
        send({
          t: 'start',
          provider: options.provider || undefined,
          model: options.model || undefined,
          status: context.status,
          seq: context.entry.nextSeq,
          digestChars: context.digest.length,
        })
        const result = await streamLlm(ctx, {
          provider: options.provider,
          model: options.model,
          system: SYSTEM_BRIEF,
          messages: [{ role: 'user', content: [{ type: 'text', text: userContent }] }],
          maxTokens: options.maxOutputTokens || DEFAULTS.briefMaxTokens,
          timeoutMs: options.timeoutMs,
          signal,
        }, {
          onMeta: meta => send({ t: 'meta', provider: meta.provider, model: meta.model }),
          onDelta: delta => send({ t: 'delta', text: delta }),
        }, modelState.current)
        // 空正文（推理把输出预算吃光）不记入缓存，让客户端稍后重试而不是卡着
        const empty = result.text.trim() === ''
        if (!empty) store.rememberBrief(sessionId, context.entry.nextSeq, result.text)
        send({
          t: 'done',
          ms: result.ms,
          provider: result.provider,
          model: result.model,
          usage: result.usage,
          seq: context.entry.nextSeq,
          truncated: result.finish?.kind === 'max-tokens',
          empty,
        })
      })
    },
  }), 'session-observer: brief route')

  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE_MODELS,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => {
      const llm = ctx.get('llm')
      if (llm === undefined || llm === null) {
        return Response.json({ ok: false, error: 'llm-unavailable', providers: [] }, { status: 503, headers: NO_STORE })
      }
      const providers = []
      for (const provider of registeredProviders(ctx)) {
        const entry = {
          id: provider.id,
          name: typeof provider.name === 'string' && provider.name !== '' ? provider.name : provider.id,
          models: [],
        }
        try {
          const models = await within(listModelsOf(llm, provider.id), 4000)
          if (Array.isArray(models)) {
            entry.models = models
              .filter(item => item !== null && typeof item === 'object' && typeof item.id === 'string' && item.id !== '')
              .map(item => ({ id: item.id, name: typeof item.name === 'string' && item.name !== '' ? item.name : item.id }))
          }
        } catch {
          // 目录拉不到（离线/该 provider 不支持列举）就只列出 provider；
          // 当前选择仍如实返回，默认模型照样可用。
        }
        providers.push(entry)
      }
      let current = null
      try {
        current = resolveRoute(ctx, options, modelState.current)
      } catch {
        current = null
      }
      return Response.json({ ok: true, providers, current }, { headers: NO_STORE })
    },
  }), 'session-observer: models route')

  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE_MODEL,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async request => {
      const body = await readJsonBody(request)
      const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
      const model = typeof body.model === 'string' ? body.model.trim() : ''
      if (provider === '' || model === '') {
        modelState.current = null
        const persisted = saveStoredModel(null)
        let current = null
        try {
          current = resolveRoute(ctx, options, null)
        } catch {
          current = null
        }
        return Response.json({ ok: true, saved: persisted, current }, { headers: NO_STORE })
      }
      if (registeredProviders(ctx).some(item => item.id === provider) !== true) {
        return Response.json({ ok: false, error: 'unknown-provider' }, { status: 400, headers: NO_STORE })
      }
      modelState.current = { provider, model }
      const persisted = saveStoredModel(modelState.current)
      return Response.json({
        ok: true,
        saved: persisted,
        current: { provider, model, source: 'plugin' },
      }, { headers: NO_STORE })
    },
  }), 'session-observer: model route')

  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE_ASK,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async request => {
      const body = await readJsonBody(request)
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      const question = typeof body.question === 'string' ? body.question.trim().slice(0, DEFAULTS.maxQuestionChars) : ''
      if (sessionId === '') {
        return Response.json({ ok: false, error: 'sessionId-required' }, { status: 400, headers: NO_STORE })
      }
      if (question === '') {
        return Response.json({ ok: false, error: 'question-required' }, { status: 400, headers: NO_STORE })
      }
      const signal = routeSignal(request)
      return sseResponse(async send => {
        const context = await store.context(sessionId, signal)
        const route = resolveRoute(ctx, options, modelState.current)
        send({
          t: 'start',
          status: context.status,
          seq: context.entry.nextSeq,
          digestChars: context.digest.length,
        })
        const userContent = [
          contextBlock(context, context.now),
          '',
          '=== 用户的问题 ===',
          question,
        ].join('\n')
        const result = await streamLlm(ctx, {
          provider: route.provider,
          model: route.model,
          system: SYSTEM_ASK,
          messages: buildMessages(body.history, userContent, route),
          maxTokens: options.maxOutputTokens || DEFAULTS.askMaxTokens,
          timeoutMs: options.timeoutMs,
          signal,
        }, {
          onMeta: meta => send({ t: 'meta', provider: meta.provider, model: meta.model }),
          onDelta: delta => send({ t: 'delta', text: delta }),
        }, modelState.current)
        send({ t: 'done', ms: result.ms, provider: result.provider, model: result.model, usage: result.usage, seq: context.entry.nextSeq, truncated: result.finish?.kind === 'max-tokens' })
      })
    },
  }), 'session-observer: ask route')

  // 浏览器验收用的诊断口
  if (typeof window === 'undefined') {
    globalThis.__dshSessionObserver = {
      store,
      state: sessionId => store.state(sessionId),
      digest: sessionId => store.context(sessionId).then(context => context.digest),
    }
  }
}

/** 本插件在 Host 依赖的服务。 */
export const inject = ['connection', 'sessions', 'sessionPersistence', 'llm', 'agentDefaultModel']
