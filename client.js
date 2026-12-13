/**
 * 会话观察员 — Client 半。
 *
 * 会话视图页签「观察」：把当前会话的实时状态（在干什么 / 进度 / 计划 / 风险）
 * 显示成一块状态板，并能向一个独立于主会话的「观察员」模型提问。
 *
 * 数据来自 Host 的三条路由：
 *   GET  api/session-observer.state   结构化状态（轮询，2s/6s）
 *   POST api/session-observer.brief   SSE 状态播报
 *   POST api/session-observer.ask     SSE 问答
 *
 * 页签切走会卸载组件，所以状态放在模块级 CACHE（按 sessionId），重挂载时直接
 * 复用，不闪空白；进行中的流式请求不随卸载中断，答案回来后写回 CACHE。
 */

window.__ModuleLoader__.load({
  id: '@JSH-BITSAE/session-observer',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'sessionObserver'
    const VIEW_ID = 'session-observer'
    const STATE_ROUTE = 'api/session-observer.state'
    const BRIEF_ROUTE = 'api/session-observer.brief'
    const ASK_ROUTE = 'api/session-observer.ask'
    const MODELS_ROUTE = 'api/session-observer.models'
    const MODEL_ROUTE = 'api/session-observer.model'
    /** provider 与 model 在 <option>/value 里的分隔符（两者都不会含它）。 */
    const MODEL_SEP = '::'

    const POLL_RUNNING = 2000
    const POLL_IDLE = 6000
    const AUTO_BRIEF_MS = 90000
    const TIMELINE_ROWS = 12
    const STORE_KEY = 'dsh.sessionObserver.autoBrief'

    // ---------------------------------------------------------------- i18n

    const ZH = {
      'title': '观察',
      'status.running': '工作中',
      'status.idle': '空闲',
      'status.ended': '已结束',
      'status.unknown': '未知',
      'status.waitingApproval': '等待审批',
      'status.retrying': '请求重试中',
      'meta.round': '第 {n} 轮',
      'meta.step': '第 {n} 步',
      'action.refresh': '刷新状态',
      'model.hint': '本插件播报/问答使用哪个模型（列表来自 DSH 已配置的 API；改完立刻生效）',
      'model.followDefault': '跟随默认模型',
      'model.followDefaultWith': '跟随 · {m}',
      'model.loading': '读取模型…',
      'model.error': '切换失败：{msg}',
      'model.unknown': '模型目录不可用',
      'model.persistFailed': '已切换，但未能保存到本地（下次启动会回到原来的模型）',
      'brief.title': '状态播报',
      'brief.ai': 'AI 观察员',
      'brief.gen': '生成播报',
      'brief.regen': '重新生成',
      'brief.stop': '停止',
      'brief.busy': '观察员正在读日志… 已等 {d}',
      'brief.err': '播报失败：{msg}',
      'brief.empty': '还没有播报。点「生成播报」让观察员读一遍日志，告诉你它在干什么、进度和风险。',
      'brief.pending': '正在等模型…',
      'brief.stale': '生成于 {t}（之后日志又更新了 {n} 条）',
      'brief.uptodate': '生成于 {t}',
      'brief.auto': '自动播报',
      'brief.autoHint': '会话工作时每隔约 {s} 秒自动播报一次（有新的日志才播）',
      'brief.thinking': '推理中…',
      'brief.truncated': '（输出达到长度上限，后面被截断）',
      'brief.emptyOutput': '这一轮没有产出正文（模型把输出预算用在了推理上），稍后会自动重试；也可以点「生成播报」立即重来。',
      'ask.title': '问一句',
      'ask.hint': '等价于打断它问一句，但不会进入主会话，也不影响它的轮次。',
      'ask.placeholder': '问观察员：现在在干什么？进度到哪了？还要多久？',
      'ask.send': '问',
      'ask.sending': '…',
      'ask.stop': '停止',
      'ask.busy': '观察员正在看日志… 已等 {d}',
      'ask.err': '回答失败：{msg}',
      'ask.empty': '还没有提问。上面有快捷问题，也可以自己问。',
      'ask.you': '你',
      'ask.observer': '观察员',
      'ask.meta': '{m} · {d} · {t}',
      'ask.thinking': '思考中',
      'ask.asked': '你问的：{q}',
      'ask.truncated': '（输出达到长度上限，后面被截断）',
      'chip.what': '现在在干什么？',
      'chip.progress': '进度到哪了？还剩多少？',
      'chip.plan': '接下来打算做什么？',
      'chip.risk': '有没有卡住或风险？',
      'chip.slow': '为什么这么久还没完成？',
      'todo.title': '待办清单',
      'todo.empty': '智能体还没写过待办清单。',
      'todo.count': '完成 {d} / {n}',
      'todo.updated': '{t} 更新',
      'todo.pending': '未开始',
      'todo.active': '进行中',
      'todo.done': '完成',
      'feed.title': '最近动作',
      'feed.empty': '还没有工具调用。',
      'feed.more': '只显示最近 {n} 条',
      'alerts.title': '异常与提醒',
      'alerts.empty': '',
      'alerts.toolError': '工具失败',
      'alerts.retry': '模型请求重试',
      'alerts.compaction': '上下文压缩',
      'alerts.planMode': '处于计划模式（只在出计划，不动手）',
      'alerts.job': '后台任务',
      'alerts.jobRunning': '运行中',
      'alerts.jobSettled': '已结束',
      'alerts.files': '已声明交付件',
      'alerts.goal': '目标',
      'alerts.round': '第 {a}/{b} 轮',
      'footer': '观察员只读会话日志，自己的提问与播报不会写入主会话；日志规模 {e} 条事件。',
      'footer.live': '实时日志',
      'footer.disk': '落盘日志',
      'state.err': '读取状态失败：{msg}',
      'state.errRetry': '重试',
      'state.notFound': '找不到这个会话，或者它不在本进程内。',
      'run.label': '运行',
    }

    const EN = {
      'title': 'Observe',
      'status.running': 'Working',
      'status.idle': 'Idle',
      'status.ended': 'Ended',
      'status.unknown': 'Unknown',
      'status.waitingApproval': 'Waiting approval',
      'status.retrying': 'Retrying',
      'meta.round': 'turn {n}',
      'meta.step': 'step {n}',
      'action.refresh': 'Refresh',
      'model.hint': 'Model used for the brief and questions (list comes from DSH-configured APIs; applies immediately)',
      'model.followDefault': 'Follow default model',
      'model.followDefaultWith': 'Follow · {m}',
      'model.loading': 'Loading models…',
      'model.error': 'Switch failed: {msg}',
      'model.unknown': 'Model catalog unavailable',
      'model.persistFailed': 'Switched, but the choice could not be saved locally (next start uses the previous model)',
      'brief.title': 'Status brief',
      'brief.ai': 'AI observer',
      'brief.gen': 'Generate brief',
      'brief.regen': 'Regenerate',
      'brief.stop': 'Stop',
      'brief.busy': 'Observer is reading the log… {d}',
      'brief.err': 'Brief failed: {msg}',
      'brief.empty': 'No brief yet. Generate one to see what it is doing, the progress, and the risks.',
      'brief.pending': 'Waiting for the model…',
      'brief.stale': 'Generated {t} ({n} newer events since)',
      'brief.uptodate': 'Generated {t}',
      'brief.auto': 'Auto brief',
      'brief.autoHint': 'Brief about every {s}s while the session works (only when the log changed)',
      'brief.thinking': 'thinking…',
      'brief.truncated': '(cut off at the output limit)',
      'brief.emptyOutput': 'This pass produced no text (the model spent the output budget on reasoning); it will retry, or press "Generate brief" now.',
      'ask.title': 'Ask',
      'ask.hint': 'Same as interrupting to ask, but it never enters the main session.',
      'ask.placeholder': 'Ask the observer: what is it doing? how far along? how long left?',
      'ask.send': 'Ask',
      'ask.sending': '…',
      'ask.stop': 'Stop',
      'ask.busy': 'Observer is reading the log… {d}',
      'ask.err': 'Answer failed: {msg}',
      'ask.empty': 'No questions yet. Pick a starter above or ask your own.',
      'ask.you': 'You',
      'ask.observer': 'Observer',
      'ask.meta': '{m} · {d} · {t}',
      'ask.thinking': 'thinking',
      'ask.asked': 'You asked: {q}',
      'ask.truncated': '(cut off at the output limit)',
      'chip.what': 'What is it doing right now?',
      'chip.progress': 'How far along is it?',
      'chip.plan': 'What does it plan to do next?',
      'chip.risk': 'Is it stuck or at risk?',
      'chip.slow': 'Why is it taking so long?',
      'todo.title': 'Todo list',
      'todo.empty': 'The agent has not written a todo list.',
      'todo.count': '{d} / {n} done',
      'todo.updated': 'updated {t}',
      'todo.pending': 'not started',
      'todo.active': 'in progress',
      'todo.done': 'done',
      'feed.title': 'Recent actions',
      'feed.empty': 'No tool calls yet.',
      'feed.more': 'showing the newest {n}',
      'alerts.title': 'Risks & notices',
      'alerts.empty': '',
      'alerts.toolError': 'Tool failed',
      'alerts.retry': 'Model retry',
      'alerts.compaction': 'Context compaction',
      'alerts.planMode': 'In plan mode (planning only, not editing)',
      'alerts.job': 'Background job',
      'alerts.jobRunning': 'running',
      'alerts.jobSettled': 'settled',
      'alerts.files': 'Deliverables presented',
      'alerts.goal': 'Goal',
      'alerts.round': 'round {a}/{b}',
      'footer': 'The observer only reads the session log; its questions and briefs never enter the main session. Log size: {e} events.',
      'footer.live': 'live log',
      'footer.disk': 'stored log',
      'state.err': 'Could not read state: {msg}',
      'state.errRetry': 'Retry',
      'state.notFound': 'This session was not found, or it is not hosted in this process.',
      'run.label': 'running',
    }

    // ---------------------------------------------------------------- css

    const CSS = `
      .so-view{display:flex;flex-direction:column;min-height:100%;box-sizing:border-box;
        padding:0 20px 124px;font-family:inherit;color:var(--dsw-alias-label-primary,#1f2328)}
      .so-bar{flex:0 0 auto;position:sticky;top:0;z-index:3;display:flex;align-items:center;gap:10px;flex-wrap:wrap;
        padding:10px 0;background:var(--dsw-alias-bg-base,#fff);
        border-bottom:1px solid var(--dsw-alias-border-l1,#e6eaef)}
      .so-pill{display:inline-flex;align-items:center;gap:7px;font-size:12.5px;line-height:1;
        font-weight:600;padding:6px 11px;border-radius:999px;border:1px solid transparent;
        background:var(--dsw-alias-bg-layer-2,#f2f4f7);color:var(--dsw-alias-label-secondary,#57606a)}
      .so-pill[data-tone=running]{color:var(--dsw-alias-state-success-primary,#1a7f37);
        background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#1a7f37) 12%,transparent);
        border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#1a7f37) 30%,transparent)}
      .so-pill[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#9a6700);
        background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#9a6700) 14%,transparent);
        border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#9a6700) 32%,transparent)}
      .so-pill[data-tone=error]{color:var(--dsw-alias-state-error-primary,#cf222e);
        background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#cf222e) 12%,transparent);
        border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#cf222e) 30%,transparent)}
      .so-dot{flex:none;width:7px;height:7px;border-radius:50%;background:currentColor}
      .so-model{flex:0 0 auto;max-width:252px;height:26px;font:inherit;font-size:12px;line-height:1;
        padding:0 6px;border-radius:7px;cursor:pointer;
        border:1px solid var(--dsw-alias-border-l2,#d0d7de);
        background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-secondary,#57606a)}
      .so-model:hover{border-color:var(--dsw-alias-brand-primary,#0969da);
        color:var(--dsw-alias-label-primary,#1f2328)}
      .so-model:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#0969da);outline-offset:1px}
      .so-model-err{flex:none;font-size:12px;font-weight:700;cursor:help;
        color:var(--dsw-alias-state-error-primary,#cf222e)}
      .so-pill[data-tone=running] .so-dot{animation:so-pulse 1.6s ease-in-out infinite}
      @keyframes so-pulse{0%,100%{opacity:1}50%{opacity:.35}}
      .so-sublabel{font-size:11.5px;font-weight:600;letter-spacing:.03em;color:var(--dsw-alias-label-secondary,#57606a)}
      .so-meta{font-size:12px;color:var(--dsw-alias-label-secondary,#57606a);font-variant-numeric:tabular-nums}
      .so-dim{color:var(--dsw-alias-label-secondary,#8c959f)}
      .so-spacer{flex:1 1 auto}
      .so-mini{font:inherit;font-size:12px;line-height:1;padding:6px 10px;border-radius:8px;cursor:pointer;
        border:1px solid var(--dsw-alias-border-l2,#d0d7de);background:transparent;
        color:var(--dsw-alias-label-secondary,#57606a)}
      .so-mini:hover{background:var(--dsw-alias-bg-layer-2,#f2f4f7);color:var(--dsw-alias-label-primary,#1f2328)}
      .so-mini:disabled{opacity:.5;cursor:default}
      .so-mini[data-kind=primary]{border-color:transparent;background:var(--dsw-alias-brand-primary,#0969da);
        color:var(--dsw-alias-bg-base,#fff);font-weight:600}
      .so-mini[data-kind=primary]:hover{filter:brightness(1.06);color:var(--dsw-alias-bg-base,#fff)}
      .so-switch{display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;
        color:var(--dsw-alias-label-secondary,#57606a);user-select:none}
      .so-switch input{appearance:none;-webkit-appearance:none;margin:0;width:30px;height:17px;border-radius:9px;
        background:var(--dsw-alias-border-l2,#d0d7de);position:relative;cursor:pointer;transition:background .15s}
      .so-switch input:checked{background:var(--dsw-alias-brand-primary,#0969da)}
      .so-switch input::after{content:'';position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;
        background:#fff;transition:transform .15s}
      .so-switch input:checked::after{transform:translateX(13px)}
      .so-scroll{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:20px;
        padding:16px 4px 8px 0;min-width:0}
      .so-briefgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px 28px}
      .so-briefcell{min-width:0}
      @media (max-width:860px){.so-briefgrid{grid-template-columns:minmax(0,1fr)}}
      .so-section{display:flex;flex-direction:column;gap:8px;min-width:0}
      .so-shead{display:flex;align-items:center;gap:8px;flex:none}
      .so-stitle{font-size:14px;font-weight:650;letter-spacing:.01em;white-space:nowrap;
        display:inline-flex;align-items:center;gap:7px}
      .so-stitle::before{content:'';display:inline-block;width:3px;height:13px;border-radius:2px;
        background:var(--dsw-alias-brand-primary,#0969da)}
      .so-badge{font-size:11px;font-weight:600;padding:2px 6px;border-radius:5px;
        background:var(--dsw-alias-bg-layer-2,#f2f4f7);color:var(--dsw-alias-label-secondary,#57606a)}
      .so-card{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:10px;
        background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#e6eaef)}
      .so-empty{font-size:13px;line-height:1.5;color:var(--dsw-alias-label-secondary,#57606a)}
      .so-error{font-size:13px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#cf222e)}
      .so-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;
        overflow-wrap:anywhere}
      .so-chiprow{display:flex;flex-wrap:wrap;gap:6px;flex:none}
      .so-chip{font:inherit;font-size:12px;line-height:1;padding:6px 9px;border-radius:999px;cursor:pointer;
        border:1px solid var(--dsw-alias-border-l2,#d0d7de);background:transparent;
        color:var(--dsw-alias-label-secondary,#57606a)}
      .so-chip:hover{border-color:var(--dsw-alias-brand-primary,#0969da);
        color:var(--dsw-alias-brand-primary,#0969da);background:transparent}
      .so-composer{display:flex;align-items:center;gap:8px;padding:5px 6px 5px 12px;border-radius:10px;
        border:1px solid var(--dsw-alias-border-l2,#d0d7de);background:var(--dsw-alias-bg-layer-1,#fff)}
      .so-composer input{flex:1 1 auto;min-width:0;font:inherit;font-size:13.5px;line-height:1.4;height:28px;
        border:0;outline:none;background:transparent;color:inherit;padding:0}
      .so-composer input::placeholder{color:var(--dsw-alias-label-secondary,#8c959f)}
      .so-composer-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      .so-askq{font-size:12px;line-height:1.4;color:var(--dsw-alias-label-secondary,#57606a);
        overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .so-a{display:flex;flex-direction:column;gap:4px;padding-left:10px;
        border-left:2px solid var(--dsw-alias-brand-primary,#0969da)}
      .so-a-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
      .so-a-body{font-size:13.5px;line-height:1.62;overflow-wrap:anywhere}
      .so-para{margin:0 0 6px}
      .so-para:last-child{margin-bottom:0}
      .so-bullet{display:flex;gap:7px;margin:0 0 4px}
      .so-bullet-mark{flex:none;color:var(--dsw-alias-brand-primary,#0969da);font-size:12px;line-height:1.7}
      .so-h{font-size:13px;font-weight:650;margin:11px 0 4px;color:var(--dsw-alias-label-primary,#1f2328)}
      .so-h:first-child{margin-top:0}
      .so-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;
        padding:1px 4px;border-radius:4px;background:var(--dsw-alias-bg-layer-2,#f2f4f7)}
      .so-row{display:flex;align-items:baseline;gap:8px;flex:0 0 auto;min-width:0}
      .so-row-time{flex:none;width:52px;font-size:11.5px;font-variant-numeric:tabular-nums;
        color:var(--dsw-alias-label-secondary,#8c959f)}
      .so-row-name{flex:none;font-size:12.5px;font-weight:600;max-width:150px;overflow:hidden;
        text-overflow:ellipsis;white-space:nowrap}
      .so-row-text{flex:1 1 auto;min-width:0;font-size:12.5px;line-height:1.4;
        color:var(--dsw-alias-label-secondary,#57606a);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .so-row-mark{flex:none;font-size:11.5px;font-variant-numeric:tabular-nums;
        color:var(--dsw-alias-label-secondary,#8c959f)}
      .so-row[data-state=error] .so-row-mark{color:var(--dsw-alias-state-error-primary,#cf222e)}
      .so-row[data-state=running] .so-row-mark{color:var(--dsw-alias-brand-primary,#0969da)}
      .so-todo{display:flex;flex-direction:column;gap:5px}
      .so-todo-row{display:flex;align-items:flex-start;gap:8px;font-size:13px;line-height:1.45;min-width:0}
      .so-todo-mark{flex:none;width:14px;text-align:center;font-size:12px;
        color:var(--dsw-alias-label-secondary,#8c959f)}
      .so-todo-row[data-s=completed] .so-todo-text{color:var(--dsw-alias-label-secondary,#8c959f);text-decoration:line-through}
      .so-todo-row[data-s=in_progress] .so-todo-mark{color:var(--dsw-alias-brand-primary,#0969da)}
      .so-todo-row[data-s=in_progress] .so-todo-text{font-weight:600}
      .so-todo-text{min-width:0;overflow-wrap:anywhere}
      .so-bar-track{height:4px;border-radius:2px;background:var(--dsw-alias-bg-layer-2,#f2f4f7);overflow:hidden;flex:none}
      .so-bar-fill{height:100%;background:var(--dsw-alias-brand-primary,#0969da);border-radius:2px;transition:width .3s}
      .so-alert{display:flex;gap:8px;align-items:flex-start;font-size:12.5px;line-height:1.5}
      .so-alert-kind{flex:none;font-size:11px;font-weight:600;padding:2px 6px;border-radius:5px;
        background:var(--dsw-alias-bg-layer-2,#f2f4f7);color:var(--dsw-alias-label-secondary,#57606a)}
      .so-alert[data-tone=error] .so-alert-kind{color:var(--dsw-alias-state-error-primary,#cf222e);
        background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#cf222e) 12%,transparent)}
      .so-alert[data-tone=warn] .so-alert-kind{color:var(--dsw-alias-state-warn-primary,#9a6700);
        background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#9a6700) 14%,transparent)}
      .so-alert-text{min-width:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,#57606a);
        display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
      .so-footer{flex:none;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,#8c959f);
        border-top:1px solid var(--dsw-alias-border-l1,#e6eaef);padding-top:8px;margin-top:2px}
    `

    // ------------------------------------------------------------- helpers

    function fmtTemplate(template, values) {
      return String(template).replace(/\{(\w+)\}/gu, (match, key) => (values[key] === undefined ? match : String(values[key])))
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
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    }

    function fmtRelative(time, now) {
      if (typeof time !== 'number' || Number.isFinite(time) !== true || time <= 0) return ''
      return fmtDuration(Math.max(0, now - time))
    }

    function safeStore() {
      try {
        return window.localStorage
      } catch {
        return null
      }
    }

    function loadAutoBrief() {
      const store = safeStore()
      if (store === null) return false
      try {
        const raw = store.getItem(STORE_KEY)
        // 默认关闭：只有用户显式打开过才自动播报（localStorage 记 '1'）
        return raw === null ? false : raw === '1'
      } catch {
        return false
      }
    }

    function saveAutoBrief(value) {
      const store = safeStore()
      if (store === null) return
      try {
        store.setItem(STORE_KEY, value ? '1' : '0')
      } catch {
        /* ignore */
      }
    }

    /** 把 `**粗体**` 与反引号代码拆成 React 节点。 */
    function inlineNodes(text) {
      const nodes = []
      const pattern = /(\*\*[^*]+\*\*|`[^`]+`)/gu
      let cursor = 0
      let match
      let key = 0
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > cursor) nodes.push(text.slice(cursor, match.index))
        const token = match[0]
        if (token.startsWith('**')) {
          nodes.push(h('strong', { key: `b${key}` }, token.slice(2, -2)))
        } else {
          nodes.push(h('code', { key: `c${key}`, className: 'so-code' }, token.slice(1, -1)))
        }
        key += 1
        cursor = match.index + token.length
      }
      if (cursor < text.length) nodes.push(text.slice(cursor))
      return nodes
    }

    /** 极简 markdown：普通段落、`- ` 列表、`#` 小标题。 */
    function richNodes(text, options = {}) {
      const source = typeof text === 'string' ? text : ''
      if (source.trim() === '') return null
      const lines = source.replace(/\r\n/gu, '\n').split('\n')
      const blocks = []
      let bulletIndex = 0
      let paragraph = []
      let key = 0
      const flush = () => {
        if (paragraph.length === 0) return
        blocks.push(h('p', { key: `p${key}`, className: 'so-para' }, inlineNodes(paragraph.join(' '))))
        key += 1
        paragraph = []
      }
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (line === '') {
          flush()
          continue
        }
        const heading = /^#{1,6}\s+(.*)$/u.exec(line)
        if (heading !== null) {
          flush()
          blocks.push(h('div', { key: `h${key}`, className: 'so-h' }, heading[1]))
          key += 1
          continue
        }
        const bullet = /^([-*·]|\d+[.)])\s+(.*)$/u.exec(line)
        if (bullet !== null) {
          flush()
          blocks.push(h('div', { key: `l${key}`, className: 'so-bullet' }, [
            h('span', { key: 'm', className: 'so-bullet-mark' }, bullet[1].startsWith('-') || bullet[1] === '*' || bullet[1] === '·' ? '•' : `${bulletIndex + 1}.`),
            h('span', { key: 't' }, inlineNodes(bullet[2])),
          ]))
          key += 1
          bulletIndex += 1
          continue
        }
        if (options.singleLine === true) {
          flush()
          blocks.push(h('p', { key: `p${key}`, className: 'so-para' }, inlineNodes(line)))
          key += 1
          continue
        }
        paragraph.push(line)
      }
      flush()
      return blocks
    }

    /** 简报按 `## ` 切成小节；模型偶尔不守格式时退回整段渲染。 */
    function parseBrief(text) {
      const source = typeof text === 'string' ? text : ''
      if (source.trim() === '') return []
      const sections = []
      const pattern = /^##\s+(.+)$/gmu
      const marks = []
      let match
      while ((match = pattern.exec(source)) !== null) {
        marks.push({ title: match[1].trim(), start: match.index, bodyStart: match.index + match[0].length })
      }
      if (marks.length === 0) return [{ title: '', body: source.trim() }]
      const head = source.slice(0, marks[0].start).trim()
      if (head !== '') sections.push({ title: '', body: head })
      for (let index = 0; index < marks.length; index += 1) {
        const end = index + 1 < marks.length ? marks[index + 1].start : source.length
        sections.push({ title: marks[index].title, body: source.slice(marks[index].bodyStart, end).trim() })
      }
      return sections
    }

    async function postStream(url, body, options) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal: options.signal,
      })
      if (!response.ok) {
        let detail = `HTTP ${response.status}`
        try {
          const text = await response.text()
          if (text !== '') {
            try {
              const parsed = JSON.parse(text)
              detail = parsed.error ?? detail
            } catch {
              detail = text.slice(0, 200)
            }
          }
        } catch {
          /* keep the status text */
        }
        throw new Error(detail)
      }
      if (response.body === null) throw new Error('no-response-body')
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        for (;;) {
          const index = buffer.indexOf('\n\n')
          if (index < 0) break
          const frame = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          const line = frame.split('\n').find(item => item.startsWith('data:'))
          if (line === undefined) continue
          try {
            options.onEvent(JSON.parse(line.slice(5).trim()))
          } catch {
            /* 单帧解析失败不影响后续 */
          }
        }
      }
    }

    // ------------------------------------------------------------- cache

    const CACHE = new Map()

    /** 模型目录是插件级（不分会话）：加载一次，切页签/换会话都复用。 */
    const MODELS = {
      loaded: false,
      loading: false,
      retryAt: 0,
      providers: [],
      current: null,
      error: '',
    }
    let modelsInflight = null

    async function loadModels(force) {
      if (modelsInflight !== null) return modelsInflight
      if (MODELS.loaded === true && force !== true) return null
      if (force !== true && MODELS.retryAt > Date.now()) return null
      modelsInflight = (async () => {
        MODELS.loading = true
        try {
          const response = await fetch(MODELS_ROUTE, { headers: { accept: 'application/json' } })
          const payload = await response.json().catch(() => null)
          if (payload !== null && payload.ok === true) {
            MODELS.providers = Array.isArray(payload.providers) ? payload.providers : []
            MODELS.current = payload.current ?? null
            MODELS.error = ''
            MODELS.loaded = true
          } else {
            MODELS.error = payload?.error ?? `HTTP ${response.status}`
            MODELS.retryAt = Date.now() + 20000
          }
        } catch (error) {
          MODELS.error = error instanceof Error ? error.message : String(error)
          MODELS.retryAt = Date.now() + 20000
        } finally {
          MODELS.loading = false
          modelsInflight = null
        }
      })()
      return modelsInflight
    }

    function modelValueOf(current) {
      if (current === null || current === undefined) return ''
      if (current.source !== 'plugin') return ''
      return `${current.provider}${MODEL_SEP}${current.model}`
    }

    function cacheOf(sessionId) {
      let entry = CACHE.get(sessionId)
      if (entry === undefined) {
        entry = {
          state: null,
          stateError: '',
          stateAt: 0,
          offset: 0,
          brief: { text: '', at: 0, seq: -1, busy: false, startedAt: 0, error: '', model: '', status: '', truncated: false },
          ask: null,
          autoBrief: loadAutoBrief(),
          modelError: '',
        }
        CACHE.set(sessionId, entry)
      }
      if (CACHE.size > 24) {
        const oldest = CACHE.keys().next().value
        if (oldest !== undefined && oldest !== sessionId) CACHE.delete(oldest)
      }
      return entry
    }

    // ------------------------------------------------------------ sections

    function Section(props) {
      return h('section', { className: 'so-section' }, [
        h('div', { key: 'head', className: 'so-shead' }, [
          h('div', { key: 'title', className: 'so-stitle' }, props.title),
          props.badge ? h('span', { key: 'badge', className: 'so-badge' }, props.badge) : null,
          h('span', { key: 'space', className: 'so-spacer' }),
          props.actions ?? null,
        ]),
        props.hint ? h('div', { key: 'hint', className: 'so-hint' }, props.hint) : null,
        props.children,
      ])
    }

    // ----------------------------------------------------------- main view

    function ObserverView(props) {
      const sessionId = props.sessionId
      const t = props.soTranslate
      const entry = cacheOf(sessionId)
      const [, forceVersion] = React.useState(0)
      const mountedRef = React.useRef(true)
      const offsetRef = React.useRef(0)
      const abortRef = React.useRef({ brief: null, ask: null })
      const timerRef = React.useRef(0)
      const autoTimerRef = React.useRef(0)
      const scrollRef = React.useRef(null)
      const viewRef = React.useRef(null)
      const answerRef = React.useRef(null)

      const bump = React.useCallback(() => {
        if (mountedRef.current) forceVersion(value => value + 1)
      }, [])
      const [draft, setDraft] = React.useState('')
      const [tick, setTick] = React.useState(0)
      const [autoBrief, setAutoBrief] = React.useState(() => entry.autoBrief)

      // 每秒滴答一次，让「已运行 / 最近活动」这类相对时间自己走
      React.useEffect(() => {
        const id = window.setInterval(() => setTick(value => value + 1), 1000)
        return () => window.clearInterval(id)
      }, [])

      const serverNow = React.useCallback(() => Date.now() + offsetRef.current, [])

      const loadState = React.useCallback(async () => {
        try {
          const response = await fetch(`${STATE_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, {
            headers: { accept: 'application/json' },
          })
          const payload = await response.json().catch(() => null)
          if (payload === null || payload.ok !== true) {
            entry.stateError = payload?.error ?? `HTTP ${response.status}`
          } else {
            entry.state = payload
            entry.stateError = ''
            entry.stateAt = Date.now()
            offsetRef.current = Number(payload.serverNow ?? Date.now()) - Date.now()
          }
        } catch (error) {
          entry.stateError = error instanceof Error ? error.message : String(error)
        }
        bump()
      }, [sessionId, entry])

      // 轮询：工作中 2s，其余 6s；页面隐藏时停
      React.useEffect(() => {
        mountedRef.current = true
        let cancelled = false
        const schedule = () => {
          if (cancelled) return
          const running = entry.state?.status === 'running'
          const delay = running ? POLL_RUNNING : POLL_IDLE
          timerRef.current = window.setTimeout(async () => {
            if (cancelled) return
            if (document.visibilityState === 'visible') await loadState()
            schedule()
          }, delay)
        }
        void loadState()
        schedule()
        const onVisible = () => {
          if (document.visibilityState === 'visible') void loadState()
        }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          cancelled = true
          mountedRef.current = false
          window.clearTimeout(timerRef.current)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [sessionId, loadState])

      const runBrief = React.useCallback(async force => {
        if (entry.brief.busy) return
        const controller = new AbortController()
        abortRef.current.brief = controller
        entry.brief.busy = true
        entry.brief.error = ''
        entry.brief.startedAt = Date.now()
        if (force || entry.brief.text === '') entry.brief.text = ''
        bump()
        try {
          await postStream(BRIEF_ROUTE, { sessionId, force: force === true }, {
            signal: controller.signal,
            onEvent: event => {
              if (event.t === 'start') {
                entry.brief.status = String(event.status ?? '')
                entry.brief.text = ''
                entry.brief.error = ''
                bump()
                return
              }
              if (event.t === 'meta') {
                entry.brief.model = `${event.provider ?? ''}/${event.model ?? ''}`
                bump()
                return
              }
              if (event.t === 'skipped') {
                entry.brief.seq = Number(event.seq ?? entry.brief.seq)
                entry.brief.at = Number(event.at ?? entry.brief.at)
                if (typeof event.text === 'string' && event.text !== '') entry.brief.text = event.text
                bump()
                return
              }
              if (event.t === 'delta') {
                entry.brief.text = `${entry.brief.text}${event.text ?? ''}`
                bump()
                return
              }
              if (event.t === 'done') {
                if (event.empty === true) {
                  entry.brief.at = Date.now()
                  entry.brief.seq = -1
                  entry.brief.truncated = false
                  entry.brief.error = t('brief.emptyOutput')
                  bump()
                  return
                }
                entry.brief.at = Date.now()
                entry.brief.seq = Number(event.seq ?? entry.brief.seq)
                entry.brief.truncated = event.truncated === true
                entry.brief.error = ''
                if (typeof event.model === 'string') entry.brief.model = event.model
                bump()
                return
              }
              if (event.t === 'error') {
                entry.brief.error = String(event.message ?? 'unknown')
                bump()
              }
            },
          })
        } catch (error) {
          if (controller.signal.aborted !== true) {
            entry.brief.error = error instanceof Error ? error.message : String(error)
          }
        } finally {
          entry.brief.busy = false
          if (abortRef.current.brief === controller) abortRef.current.brief = null
          bump()
        }
      }, [sessionId, entry])

      const runAsk = React.useCallback(async question => {
        const text = typeof question === 'string' ? question.trim() : ''
        if (text === '' || entry.ask?.busy === true) return
        // 只保留一条问答：上一轮的回答作为追问上下文，然后被新的一轮覆盖
        const previous = entry.ask
        const history = []
        if (previous && previous.q !== '' && previous.a !== '') {
          history.push({ role: 'user', text: previous.q })
          history.push({ role: 'assistant', text: previous.a })
        }
        const item = {
          q: text,
          a: '',
          busy: true,
          error: '',
          at: Date.now(),
          startedAt: Date.now(),
          model: '',
          ms: 0,
          truncated: false,
        }
        entry.ask = item
        const controller = new AbortController()
        abortRef.current.ask = controller
        bump()
        // 用户主动提问后，把回答区带进视野（只在发问时滚，不在挂载/切页签时滚）
        window.setTimeout(() => {
          try {
            answerRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
          } catch {
            /* ignore */
          }
        }, 60)
        try {
          await postStream(ASK_ROUTE, { sessionId, question: text, history }, {
            signal: controller.signal,
            onEvent: event => {
              if (event.t === 'meta') {
                item.model = `${event.provider ?? ''}/${event.model ?? ''}`
                bump()
                return
              }
              if (event.t === 'delta') {
                item.a = `${item.a}${event.text ?? ''}`
                bump()
                return
              }
              if (event.t === 'done') {
                item.ms = Number(event.ms ?? 0)
                item.truncated = event.truncated === true
                if (typeof event.model === 'string') item.model = event.model
                bump()
                return
              }
              if (event.t === 'error') {
                item.error = String(event.message ?? 'unknown')
                bump()
              }
            },
          })
        } catch (error) {
          if (controller.signal.aborted !== true) {
            item.error = error instanceof Error ? error.message : String(error)
          }
        } finally {
          item.busy = false
          item.ms = item.ms || Date.now() - item.startedAt
          if (abortRef.current.ask === controller) abortRef.current.ask = null
          bump()
        }
      }, [sessionId, entry])

      // 自动播报：工作中、有新日志、间隔到了才播（用轮询检查，避免每次
      // 重新渲染都把一次性定时器清掉，导致永远不触发）
      React.useEffect(() => {
        if (autoBrief !== true) return undefined
        const id = window.setInterval(() => {
          if (entry.brief.busy) return
          if (document.visibilityState !== 'visible') return
          const state = entry.state
          if (state === null || state.status !== 'running') return
          if (entry.brief.seq === state.events) return
          if (entry.brief.at !== 0 && Date.now() - entry.brief.at < AUTO_BRIEF_MS) return
          void runBrief(false)
        }, 4000)
        return () => window.clearInterval(id)
      }, [autoBrief, entry, runBrief])

      React.useEffect(() => () => {
        window.clearTimeout(autoTimerRef.current)
      }, [])

      // 每次进入本页签都从顶部开始。滚动可能发生在本视图的内层容器上，也可能
      // 发生在外层会话滚动容器上（视图高度是 auto 时，真正在滚的是外层），
      // 所以两处都归零；再补两帧，防止外层随后恢复自己的位置。
      React.useLayoutEffect(() => {
        const reset = () => {
          const inner = scrollRef.current
          if (inner !== null) inner.scrollTop = 0
          let cursor = viewRef.current?.parentElement ?? null
          let depth = 0
          while (cursor !== null && depth < 10) {
            if (cursor.scrollHeight > cursor.clientHeight + 1) cursor.scrollTop = 0
            cursor = cursor.parentElement
            depth += 1
          }
        }
        reset()
        const frame = window.requestAnimationFrame(reset)
        const timer = window.setTimeout(reset, 120)
        return () => {
          window.cancelAnimationFrame(frame)
          window.clearTimeout(timer)
        }
      }, [sessionId])

      // 模型目录：插件级，一次就够；失败后 20s 再试，不刷屏。
      React.useEffect(() => {
        let alive = true
        void loadModels(false).then(() => { if (alive) bump() })
        return () => { alive = false }
      }, [bump])

      /** 手动选择本插件的模型；空值 = 跟随 DSH 默认。 */
      const pickModel = React.useCallback(async raw => {
        const value = typeof raw === 'string' ? raw : ''
        const [provider, model] = value === '' ? ['', ''] : value.split(MODEL_SEP)
        try {
          const response = await fetch(MODEL_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ provider: provider ?? '', model: model ?? '' }),
          })
          const payload = await response.json().catch(() => null)
          if (payload !== null && payload.ok === true) {
            MODELS.current = payload.current ?? MODELS.current
            entry.modelError = payload.saved === false ? t('model.persistFailed') : ''
          } else {
            entry.modelError = payload?.error ?? `HTTP ${response.status}`
          }
        } catch (error) {
          entry.modelError = error instanceof Error ? error.message : String(error)
        }
        bump()
      }, [entry, t])

      const now = serverNow()
      void tick
      const state = entry.state
      const approvals = Array.isArray(state?.approvals) ? state.approvals : []
      const retries = Array.isArray(state?.retries) ? state.retries : []
      const recentRetry = retries.length > 0 && now - Number(retries[retries.length - 1].t ?? 0) < 120000
      const overlay = approvals.length > 0 ? 'approval' : recentRetry ? 'retry' : ''
      const tone = state === null ? 'idle'
        : overlay === 'approval' ? 'warn'
          : state.status === 'running' ? 'running'
            : state.toolErrors > 0 && state.status !== 'idle' ? 'error' : 'idle'
      const pillLabel = overlay === 'approval' ? t('status.waitingApproval')
        : overlay === 'retry' ? t('status.retrying')
          : state === null ? t('status.unknown')
            : state.status === 'running' ? t('status.running')
              : state.status === 'idle' ? t('status.idle')
                : t('status.ended')

      const metaBits = []
      if (state !== null) {
        metaBits.push(fmtTemplate(t('meta.round'), { n: state.turn }))
        metaBits.push(fmtTemplate(t('meta.step'), { n: state.step }))
      }

      // 模型选择：'' = 跟随（配置/DSH 默认），其余是用户钉住的 provider::model
      const modelValue = modelValueOf(MODELS.current)
      const followLabel = MODELS.current !== null && MODELS.current.source !== 'plugin'
        && typeof MODELS.current.provider === 'string' && typeof MODELS.current.model === 'string'
        ? fmtTemplate(t('model.followDefaultWith'), { m: `${MODELS.current.provider}/${MODELS.current.model}` })
        : t('model.followDefault')
      const modelOptions = [
        h('option', { key: 'follow', value: '' }, followLabel),
        ...MODELS.providers.map(provider => h('optgroup', {
          key: `group-${provider.id}`,
          label: typeof provider.name === 'string' && provider.name !== '' ? provider.name : provider.id,
        }, (Array.isArray(provider.models) ? provider.models : []).map(item => h('option', {
          key: `option-${provider.id}-${item.id}`,
          value: `${provider.id}${MODEL_SEP}${item.id}`,
        }, typeof item.name === 'string' && item.name !== '' ? item.name : item.id)))),
      ]

      // ---- 待办
      const todo = state?.todo ?? null

      // ---- 时间线
      const timeline = Array.isArray(state?.timeline) ? state.timeline.slice(0, TIMELINE_ROWS) : []

      // ---- 提醒
      const alerts = []
      if (state?.planMode === true) alerts.push({ kind: t('alerts.compaction'), text: t('alerts.planMode'), tone: 'warn' })
      if (state?.goal && typeof state.goal === 'object') {
        const goal = state.goal
        alerts.push({
          kind: t('alerts.goal'),
          text: `${goal.objective}${goal.round > 0 ? ` · ${fmtTemplate(t('alerts.round'), { a: goal.round, b: goal.maxRounds || '?' })}` : ''}`,
          tone: 'warn',
        })
      }
      for (const item of (Array.isArray(state?.errors) ? state.errors : []).slice(0, 4)) {
        alerts.push({
          kind: t('alerts.toolError'),
          text: `${fmtClock(item.t)} ${item.name} · ${item.detail}`,
          tone: 'error',
        })
      }
      for (const item of retries.slice(-3)) {
        alerts.push({
          kind: t('alerts.retry'),
          text: `${fmtClock(item.t)} ${item.provider || ''} #${item.retry}`,
          tone: 'warn',
        })
      }
      for (const item of (Array.isArray(state?.compactions) ? state.compactions : []).slice(-2)) {
        alerts.push({ kind: t('alerts.compaction'), text: `${fmtClock(item.t)} · 第 ${item.turn} 轮`, tone: 'warn' })
      }
      for (const item of (Array.isArray(state?.jobs) ? state.jobs : []).slice(-4)) {
        alerts.push({
          kind: t('alerts.job'),
          text: `${item.label || item.id} · ${item.settledAt > 0 ? t('alerts.jobSettled') : t('alerts.jobRunning')}`,
          tone: 'neutral',
        })
      }
      const presented = Array.isArray(state?.presented) && state.presented.length > 0 ? state.presented[state.presented.length - 1] : null
      if (presented !== null) {
        alerts.push({
          kind: t('alerts.files'),
          text: presented.files.slice(0, 5).join(' · '),
          tone: 'neutral',
        })
      }

      const briefSections = parseBrief(entry.brief.text)
      const briefAge = entry.brief.at > 0 ? fmtClock(entry.brief.at) : ''
      const newer = entry.brief.seq >= 0 && state !== null ? Math.max(0, state.events - entry.brief.seq) : 0

      const onKeyDown = event => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent?.isComposing === true) return
        event.preventDefault()
        const text = draft
        setDraft('')
        void runAsk(text)
      }

      const onChip = text => {
        setDraft('')
        void runAsk(text)
      }

      // ------------------------------------------------------- render

      const briefSection = h(Section, {
        key: 'brief',
        title: t('brief.title'),
        badge: t('brief.ai'),
        actions: h('span', { className: 'so-composer-row' }, [
          entry.brief.busy
            ? h('button', {
              key: 'stop',
              className: 'so-mini',
              type: 'button',
              onClick: () => { abortRef.current.brief?.abort() },
            }, t('brief.stop'))
            : h('button', {
              key: 'gen',
              className: 'so-mini',
              'data-kind': 'primary',
              type: 'button',
              disabled: state === null,
              onClick: () => { void runBrief(true) },
            }, entry.brief.text === '' ? t('brief.gen') : t('brief.regen')),
        ]),
      }, h('div', { key: 'card', className: 'so-card' }, [
        entry.brief.busy && entry.brief.text === ''
          ? h('div', { key: 'busy', className: 'so-empty' }, fmtTemplate(t('brief.busy'), { d: fmtDuration(Date.now() - entry.brief.startedAt) }))
          : null,
        entry.brief.error !== ''
          ? h('div', { key: 'e', className: 'so-error' }, fmtTemplate(t('brief.err'), { msg: entry.brief.error }))
          : null,
        briefSections.length === 0
          ? (entry.brief.busy || entry.brief.error !== '' ? null : h('div', { key: 'empty', className: 'so-empty' }, t('brief.empty')))
          : h('div', { key: 'body', className: 'so-briefgrid' }, briefSections.map((item, index) => h('div', {
            key: `s${index}`,
            className: 'so-briefcell',
          }, [
            item.title !== '' ? h('div', { key: 'h', className: 'so-h' }, item.title) : null,
            h('div', { key: 'b', className: 'so-a-body' }, richNodes(item.body)),
          ]))),
        entry.brief.truncated === true
          ? h('div', { key: 'trunc', className: 'so-meta' }, t('brief.truncated'))
          : null,
        entry.brief.at > 0
          ? h('div', { key: 'meta', className: 'so-meta' }, [
            h('span', { key: 't' }, newer > 0 ? fmtTemplate(t('brief.stale'), { t: briefAge, n: newer }) : fmtTemplate(t('brief.uptodate'), { t: briefAge })),
            entry.brief.busy
              ? h('span', { key: 'b', className: 'so-dim' }, ` · ${fmtTemplate(t('brief.busy'), { d: fmtDuration(Date.now() - entry.brief.startedAt) })}`)
              : null,
            entry.brief.model !== '' ? h('span', { key: 'm', className: 'so-dim' }, ` · ${entry.brief.model}`) : null,
          ].filter(Boolean))
          : null,
      ]))

      const todoSection = h(Section, {
        key: 'todo',
        title: t('todo.title'),
        badge: todo !== null ? fmtTemplate(t('todo.count'), { d: todo.done, n: todo.total }) : null,
      }, h('div', { key: 'card', className: 'so-card' }, todo === null || todo.total === 0
        ? h('div', { key: 'empty', className: 'so-empty' }, t('todo.empty'))
        : [
          h('div', { key: 'bar', className: 'so-bar-track' }, [
            h('div', { key: 'fill', className: 'so-bar-fill', style: { width: `${Math.round((todo.done / todo.total) * 100)}%` } }),
          ]),
          h('div', { key: 'rows', className: 'so-todo' }, todo.items.slice(0, 12).map((item, index) => h('div', {
            key: `t${index}`,
            className: 'so-todo-row',
            'data-s': item.status,
          }, [
            h('span', { key: 'm', className: 'so-todo-mark' }, item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '▸' : '○'),
            h('span', { key: 't', className: 'so-todo-text' }, item.content),
          ]))),
          h('div', { key: 'meta', className: 'so-meta' }, fmtTemplate(t('todo.updated'), { t: fmtClock(todo.t) })),
        ]))

      const alertsSection = alerts.length === 0
        ? null
        : h(Section, { key: 'alerts', title: t('alerts.title') }, h('div', { key: 'card', className: 'so-card' },
          alerts.slice(0, 6).map((item, index) => h('div', {
            key: `a${index}`,
            className: 'so-alert',
            'data-tone': item.tone,
          }, [
            h('span', { key: 'k', className: 'so-alert-kind' }, item.kind),
            h('span', { key: 't', className: 'so-alert-text', title: item.text }, item.text),
          ]))))

      const askItem = entry.ask
      const asking = askItem !== null && askItem !== undefined ? askItem.busy === true : false

      const askSection = h(Section, {
        key: 'ask',
        title: t('ask.title'),
        hint: t('ask.hint'),
      }, [
        h('div', { key: 'chips', className: 'so-chiprow' }, [
          ['what', 'progress', 'plan', 'risk', 'slow'].map(key =>
            h('button', {
              key,
              className: 'so-chip',
              type: 'button',
              onClick: () => onChip(t(`chip.${key}`)),
            }, t(`chip.${key}`))),
        ]),
        h('div', { key: 'composer', className: 'so-composer' }, [
          h('input', {
            key: 'input',
            type: 'text',
            value: draft,
            placeholder: t('ask.placeholder'),
            onChange: event => setDraft(event.target.value),
            onKeyDown,
          }),
          h('button', {
            key: 'send',
            className: 'so-mini',
            'data-kind': 'primary',
            type: 'button',
            disabled: draft.trim() === '' || asking || state === null,
            onClick: () => {
              const text = draft
              setDraft('')
              void runAsk(text)
            },
          }, asking ? t('ask.sending') : t('ask.send')),
          asking
            ? h('button', {
              key: 'stop',
              className: 'so-mini',
              type: 'button',
              onClick: () => { abortRef.current.ask?.abort() },
            }, t('ask.stop'))
            : null,
        ]),
        askItem === null || askItem === undefined
          ? h('div', { key: 'empty', className: 'so-empty' }, t('ask.empty'))
          : h('div', { key: 'answer', className: 'so-a', ref: answerRef }, [
            h('div', { key: 'q', className: 'so-askq', title: askItem.q }, fmtTemplate(t('ask.asked'), { q: askItem.q })),
            h('div', { key: 'head', className: 'so-a-head' }, [
              h('span', { key: 'who', className: 'so-sublabel' }, t('ask.observer')),
              askItem.busy
                ? h('span', { key: 'busy', className: 'so-meta' }, fmtTemplate(t('ask.busy'), { d: fmtDuration(Date.now() - askItem.startedAt) }))
                : h('span', { key: 'meta', className: 'so-meta' }, fmtTemplate(t('ask.meta'), {
                  m: askItem.model !== '' ? askItem.model : '—',
                  d: askItem.ms > 0 ? fmtDuration(askItem.ms) : '—',
                  t: fmtClock(askItem.at),
                })),
            ]),
            askItem.error !== ''
              ? h('div', { key: 'e', className: 'so-error' }, fmtTemplate(t('ask.err'), { msg: askItem.error }))
              : null,
            askItem.a !== ''
              ? h('div', { key: 'body', className: 'so-a-body' }, richNodes(askItem.a))
              : askItem.busy
                ? h('div', { key: 'thinking', className: 'so-empty' }, t('ask.thinking'))
                : null,
            askItem.truncated === true
              ? h('div', { key: 'trunc', className: 'so-meta' }, t('ask.truncated'))
              : null,
          ]),
      ])

      const feedSection = h(Section, {
        key: 'feed',
        title: t('feed.title'),
        badge: timeline.length > 0 ? fmtTemplate(t('feed.more'), { n: timeline.length }) : null,
      }, h('div', { key: 'card', className: 'so-card' }, timeline.length === 0
        ? h('div', { key: 'empty', className: 'so-empty' }, t('feed.empty'))
        : timeline.map((item, index) => h('div', {
          key: `r${index}`,
          className: 'so-row',
          'data-state': item.status,
          title: item.error !== '' ? item.error : item.summary,
        }, [
          h('span', { key: 'time', className: 'so-row-time' }, fmtClock(item.t)),
          h('span', { key: 'name', className: 'so-row-name so-mono' }, item.name),
          h('span', { key: 'text', className: 'so-row-text' }, item.summary !== '' ? item.summary : (item.error !== '' ? item.error : '—')),
          h('span', { key: 'mark', className: 'so-row-mark' }, item.status === 'error' ? '✗' : item.status === 'running' ? '…' : item.ms > 0 ? fmtDuration(item.ms) : '✓'),
        ]))))

      return h('div', { className: 'so-view', ref: viewRef }, [
        h('div', { key: 'bar', className: 'so-bar' }, [
          h('span', { key: 'pill', className: 'so-pill', 'data-tone': tone }, [
            h('span', { key: 'dot', className: 'so-dot' }),
            pillLabel,
          ]),
          metaBits.length > 0 ? h('span', { key: 'meta', className: 'so-meta' }, metaBits.join(' · ')) : null,
          h('span', { key: 'space', className: 'so-spacer' }),
          h('select', {
            key: 'model',
            className: 'so-model',
            'aria-label': t('model.hint'),
            title: entry.modelError !== '' ? fmtTemplate(t('model.error'), { msg: entry.modelError }) : t('model.hint'),
            value: modelValue,
            onChange: event => { void pickModel(event.target.value) },
          }, modelOptions),
          entry.modelError !== '' ? h('span', { key: 'modelErr', className: 'so-model-err', title: entry.modelError }, '!') : null,
          h('label', { key: 'auto', className: 'so-switch', title: fmtTemplate(t('brief.autoHint'), { s: Math.round(AUTO_BRIEF_MS / 1000) }) }, [
            h('input', {
              key: 'input',
              type: 'checkbox',
              checked: autoBrief,
              onChange: event => {
                const next = event.target.checked
                setAutoBrief(next)
                entry.autoBrief = next
                saveAutoBrief(next)
              },
            }),
            h('span', { key: 'text' }, t('brief.auto')),
          ]),
          h('button', {
            key: 'refresh',
            className: 'so-mini',
            type: 'button',
            onClick: () => { void loadState() },
          }, t('action.refresh')),
        ]),
        h('div', { key: 'scroll', className: 'so-scroll', ref: scrollRef }, [
          entry.stateError !== '' && state === null
            ? h('div', { key: 'err', className: 'so-section' }, [
              h('div', { className: 'so-shead' }, [h('div', { key: 't', className: 'so-stitle' }, t('brief.title'))]),
              h('div', { className: 'so-card' }, [
                h('div', { key: 'e', className: 'so-error' }, fmtTemplate(t('state.err'), { msg: entry.stateError })),
                h('div', { key: 'row', className: 'so-composer-row' }, [
                  h('button', { key: 'r', className: 'so-mini', type: 'button', onClick: () => { void loadState() } }, t('state.errRetry')),
                ]),
              ]),
            ])
            : null,
          briefSection,
          todoSection,
          askSection,
          feedSection,
          alertsSection,
        ]),
        h('div', { key: 'footer', className: 'so-footer' }, fmtTemplate(t('footer'), {
          e: state?.events ?? 0,
        })),
      ])
    }

    // -------------------------------------------------------------- apply

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, {
        zh: ZH,
        en: EN,
        ja: EN,
        es: EN,
        fr: EN,
        de: EN,
        ko: EN,
        ru: EN,
        pt: EN,
        it: EN,
      }), 'session-observer: locale')

      ctx.effect(() => {
        if (typeof document === 'undefined') return () => {}
        const style = document.createElement('style')
        style.dataset.plugin = '@JSH-BITSAE/session-observer'
        style.textContent = CSS
        document.head.appendChild(style)
        return () => {
          try {
            style.remove()
          } catch {
            /* ignore */
          }
        }
      }, 'session-observer: styles')

      ctx.effect(() => ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view',
        id: VIEW_ID,
        order: 46,
        locale: NS,
        label: () => t('title'),
        inject: sessionId => ({
          soTranslate: t,
          soCtx: ctx,
        }),
      }, ObserverView)), 'session-observer: view')

      // 浏览器验收用的诊断口
      try {
        window.__sessionObserver = {
          cache: CACHE,
          routes: { state: STATE_ROUTE, brief: BRIEF_ROUTE, ask: ASK_ROUTE },
          state: async sessionId => {
            const response = await fetch(`${STATE_ROUTE}?sessionId=${encodeURIComponent(sessionId)}&digest=1`, {
              headers: { accept: 'application/json' },
            })
            return await response.json()
          },
          brief: async (sessionId, force = true) => {
            let text = ''
            await postStream(BRIEF_ROUTE, { sessionId, force }, { signal: undefined, onEvent: event => {
              if (event.t === 'delta') text += event.text ?? ''
            } })
            return text
          },
          ask: async (sessionId, question) => {
            let text = ''
            await postStream(ASK_ROUTE, { sessionId, question }, { signal: undefined, onEvent: event => {
              if (event.t === 'delta') text += event.text ?? ''
            } })
            return text
          },
        }
      } catch {
        /* ignore */
      }
    }

    return {
      inject: ['locale', 'slots'],
      apply,
    }
  },
})
