// dsh-scheduler — HOST half of the dynamic Cordis plugin. Autonomous scheduled tasks.
//
// Paste the ENTIRE content of this file into cordis_define's code.host
// (it is a plain-JS function body that returns a Cordis Plugin; no imports).
// Requires DSH with the dynamic-Cordis extension and a mounted subprocess
// service. Host-only plugin: no Client half, no approval round-trip.
// See README.md for the full install walkthrough.
//
// What it does:
//   • a 1-second tick evaluates every schedule (cron expression or fixed interval),
//   • due tasks run a subprocess command; exit code + output tail are recorded,
//   • schedules and results persist to <STATE_PATH> across plugin restarts.
//
// Tools: schedule_add / schedule_list / schedule_set / schedule_remove / schedule_run

// ── CONFIGURATION ─────────────────────────────────────────────────
// Edit these two paths for YOUR machine. STATE_PATH is where the JSON state
// lives (schedules + last run results); BASE_CWD is the default working
// directory for scheduled commands AND the writable root the sandbox policy
// is scoped to (the state file must live under it).
//   Windows: 'C:\\Users\\you\\.dsh-scheduler\\state.json' / 'C:\\Users\\you'
//   macOS:   '/Users/you/.dsh-scheduler/state.json'         / '/Users/you'
const STATE_PATH = 'C:\\Users\\you\\.dsh-scheduler\\state.json'
const BASE_CWD = 'C:\\Users\\you'
const TICK_MS = 1000
// Explicit policy: sandboxPolicy.resolve() without an exec context falls back
// to the deployment default (often read-only) and would deny every write.
const WRITE_POLICY = { mode: 'workspace-write', workspaceRoot: BASE_CWD }

return {
  name: 'dsh-scheduler',
  inject: ['timer', 'subprocess', 'fs'],
  apply(ctx) {
    const schedules = new Map()
    let loaded = false
    let saving = false
    let persistError = ''

    // ------------------------------------------------ persistence
    async function persist() {
      if (saving) return
      saving = true
      try {
        const data = { version: 1, schedules: {} }
        for (const [name, s] of schedules) {
          data.schedules[name] = {
            spec: s.spec,
            enabled: s.enabled,
            lastRunAt: s.lastRunAt,
            lastStatus: s.lastStatus,
            lastError: s.lastError,
            lastOutput: s.lastOutput,
            runCount: s.runCount,
          }
        }
        const target = await ctx.fs.resolve(STATE_PATH, {})
        await ctx.fs.writeText(target, JSON.stringify(data, null, 2), undefined, undefined, WRITE_POLICY)
        persistError = ''
      } catch (e) {
        persistError = String((e && e.message) || e)
        console.error('scheduler: persist failed: ' + persistError)
      } finally {
        saving = false
      }
    }

    async function load() {
      try {
        const target = await ctx.fs.resolve(STATE_PATH, {})
        const info = await ctx.fs.stat(target)
        if (info) {
          const data = JSON.parse(await ctx.fs.readText(target))
          for (const [name, rec] of Object.entries(data.schedules || {})) {
            schedules.set(name, {
              name,
              spec: rec.spec,
              enabled: rec.enabled !== false,
              lastRunAt: rec.lastRunAt || 0,
              lastStatus: rec.lastStatus === undefined ? null : rec.lastStatus,
              lastError: rec.lastError || '',
              lastOutput: rec.lastOutput || '',
              runCount: rec.runCount || 0,
              nextRunAt: 0,
              running: false,
            })
          }
        }
      } catch { /* first run */ }
      loaded = true
      for (const s of schedules.values()) s.nextRunAt = computeNext(s)
    }

    // ------------------------------------------------ cron
    function parseField(field, min, max) {
      const values = new Set()
      let star = false
      for (const part of String(field).split(',')) {
        const m = part.match(/^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/)
        if (!m) return null
        let a, b
        if (m[1] === '*') { a = min; b = max; star = true }
        else if (m[3] !== undefined) { a = +m[2]; b = +m[3] }
        else { a = b = +m[2] }
        const step = m[4] ? +m[4] : 1
        if (a < min || b > max || a > b || step < 1) return null
        for (let v = a; v <= b; v += step) values.add(v)
      }
      return { values, star }
    }

    function parseCron(expr) {
      const parts = String(expr).trim().split(/\s+/)
      if (parts.length !== 5) return null
      const mins = parseField(parts[0], 0, 59)
      const hours = parseField(parts[1], 0, 23)
      const doms = parseField(parts[2], 1, 31)
      const months = parseField(parts[3], 1, 12)
      const dows = parseField(parts[4], 0, 6)
      if (!mins || !hours || !doms || !months || !dows) return null
      return { mins, hours, doms, months, dows }
    }

    function nextCron(p, from) {
      const start = new Date(from.getTime() + 60000)
      for (let d = 0; d < 400; d++) {
        const t = new Date(start.getFullYear(), start.getMonth(), start.getDate() + d)
        if (!p.months.values.has(t.getMonth() + 1)) continue
        const domOk = p.doms.values.has(t.getDate())
        const dowOk = p.dows.values.has(t.getDay())
        const dayOk = p.doms.star && p.dows.star ? true
          : p.doms.star ? dowOk
          : p.dows.star ? domOk
          : (domOk || dowOk)
        if (!dayOk) continue
        for (let h = 0; h < 24; h++) {
          if (!p.hours.values.has(h)) continue
          for (let m = 0; m < 60; m++) {
            if (!p.mins.values.has(m)) continue
            const cand = new Date(t.getFullYear(), t.getMonth(), t.getDate(), h, m, 0, 0)
            if (cand.getTime() > from.getTime()) return cand
          }
        }
      }
      return null
    }

    function computeNext(s) {
      if (!s.enabled) return 0
      if (s.spec.kind === 'cron') {
        const parsed = parseCron(s.spec.cron)
        if (!parsed) return 0
        const next = nextCron(parsed, new Date())
        return next ? next.getTime() : 0
      }
      const everyMs = Math.max(Number(s.spec.everyMs) || 0, 1000)
      if (!s.lastRunAt) {
        return s.spec.runImmediately ? Date.now() : Date.now() + everyMs
      }
      return Math.max(Date.now(), s.lastRunAt + everyMs)
    }

    function specView(s) {
      const base = { kind: s.spec.kind, argv: s.spec.argv, cwd: s.spec.cwd || BASE_CWD, runImmediately: !!s.spec.runImmediately }
      if (s.spec.kind === 'cron') return { ...base, cron: s.spec.cron }
      return { ...base, everyMs: s.spec.everyMs }
    }

    function summary(s) {
      return {
        name: s.name,
        spec: specView(s),
        enabled: s.enabled,
        running: s.running,
        nextRunAt: s.nextRunAt ? new Date(s.nextRunAt).toISOString() : null,
        lastRunAt: s.lastRunAt ? new Date(s.lastRunAt).toISOString() : null,
        lastStatus: s.lastStatus,
        lastError: s.lastError,
        lastOutput: s.lastOutput,
        runCount: s.runCount,
      }
    }

    // ------------------------------------------------ execution
    async function runNow(s) {
      s.running = true
      const started = Date.now()
      try {
        let argv = s.spec.argv
        try {
          const resolved = await ctx.subprocess.resolveExecutable(argv[0])
          argv = [resolved, ...argv.slice(1)]
        } catch { /* keep argv[0] as-is */ }
        const h = ctx.subprocess.spawn({
          argv,
          cwd: s.spec.cwd || BASE_CWD,
          stdio: { stdin: 'ignore', stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 } },
          graceMs: 3000,
        })
        const outcome = await h.done
        let out = ''
        let err = ''
        try { out = h.collected.stdout ? h.collected.stdout.readFrom(0).text : '' } catch { /* noop */ }
        try { err = h.collected.stderr ? h.collected.stderr.readFrom(0).text : '' } catch { /* noop */ }
        s.lastStatus = outcome.exitCode === null ? 'signal:' + String(outcome.signal) : outcome.exitCode
        s.lastError = outcome.exitCode === 0 ? '' : (err || ('exit ' + String(s.lastStatus))).slice(-500)
        s.lastOutput = (out + (out && err ? '\n' : '') + err).slice(-2000)
      } catch (e) {
        s.lastStatus = 'spawn-error'
        s.lastError = String((e && e.message) || e).slice(-500)
        s.lastOutput = ''
      }
      s.lastRunAt = started
      s.runCount++
      s.running = false
      s.nextRunAt = computeNext(s)
      await persist()
    }

    function tick() {
      if (!loaded) return
      const now = Date.now()
      for (const s of schedules.values()) {
        if (!s.enabled || s.running || s.nextRunAt === 0 || s.nextRunAt > now) continue
        s.nextRunAt = now
        runNow(s).catch((e) => console.error('scheduler: run failed: ' + String((e && e.message) || e)))
      }
    }

    ctx.interval(tick, TICK_MS)
    load()

    // ------------------------------------------------ tools
    const defineTool = (name, description, parameters, execute, timeoutMs) => harness.defineTool({
      name,
      description,
      parameters,
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
      timeoutMs,
      execute,
    })
    const disposers = []

    disposers.push(harness.registerTool(ctx, defineTool(
      'schedule_add',
      '添加一个定时任务：按 cron 表达式（5 段：分 时 日 月 周，支持 * */n a-b a,b）或固定间隔（everyMs）运行一条子进程命令，结果（退出码、输出尾部）被记录并在插件重启后保留。',
      {
        name: { type: 'string', required: true, description: '任务唯一名称' },
        kind: { type: 'string', required: true, enum: ['everyMs', 'cron'], description: '调度方式' },
        everyMs: { type: 'integer', description: 'kind=everyMs 时的间隔毫秒数（≥1000）' },
        cron: { type: 'string', description: "kind=cron 时的 5 段表达式，如 '0 9 * * 1-5'（工作日 9 点）" },
        argv: { type: 'array', items: { type: 'string' }, required: true, description: '要执行的命令 argv，如 [\"node\", \"-e\", \"console.log(1)\"]，argv[0] 支持裸命令名或绝对路径' },
        cwd: { type: 'string', description: '工作目录（默认会话工作区）' },
        runImmediately: { type: 'boolean', description: 'kind=everyMs 时是否立即执行一次（默认 false）' },
      },
      async (args) => {
        const name = String(args.name || '').trim()
        if (!name) throw new Error('name is required')
        if (schedules.has(name)) throw new Error('schedule already exists: ' + name)
        const kind = String(args.kind || '')
        if (kind !== 'everyMs' && kind !== 'cron') throw new Error('kind must be everyMs or cron')
        if (!Array.isArray(args.argv) || args.argv.length === 0 || args.argv.some((a) => typeof a !== 'string' || !a)) {
          throw new Error('argv must be a non-empty array of strings')
        }
        const spec = { kind, argv: args.argv, cwd: typeof args.cwd === 'string' ? args.cwd : undefined, runImmediately: args.runImmediately === true }
        if (kind === 'everyMs') {
          const everyMs = Number(args.everyMs)
          if (!Number.isFinite(everyMs) || everyMs < 1000 || everyMs > 7 * 86400000) throw new Error('everyMs must be 1000..604800000')
          spec.everyMs = everyMs
        } else {
          if (typeof args.cron !== 'string') throw new Error('cron expression is required for kind=cron')
          if (!parseCron(args.cron)) throw new Error('invalid cron expression: ' + args.cron)
          spec.cron = args.cron
        }
        const s = {
          name,
          spec,
          enabled: true,
          lastRunAt: 0,
          lastStatus: null,
          lastError: '',
          lastOutput: '',
          runCount: 0,
          nextRunAt: 0,
          running: false,
        }
        schedules.set(name, s)
        s.nextRunAt = computeNext(s)
        await persist()
        return summary(s)
      },
      10000,
    )))

    disposers.push(harness.registerTool(ctx, defineTool(
      'schedule_list',
      '列出所有定时任务：名称、调度方式、下次/上次执行时间、退出码、错误、输出尾部、执行次数。',
      {},
      () => ({ schedules: [...schedules.values()].map(summary), persistError }),
      10000,
    )))

    disposers.push(harness.registerTool(ctx, defineTool(
      'schedule_set',
      '启用或停用某个定时任务。',
      {
        name: { type: 'string', required: true, description: '任务名称' },
        enabled: { type: 'boolean', required: true, description: 'true 启用 / false 停用' },
      },
      async (args) => {
        const s = schedules.get(String(args.name || ''))
        if (!s) throw new Error('schedule not found: ' + String(args.name || ''))
        s.enabled = args.enabled === true
        s.nextRunAt = computeNext(s)
        await persist()
        return summary(s)
      },
      10000,
    )))

    disposers.push(harness.registerTool(ctx, defineTool(
      'schedule_remove',
      '删除一个定时任务。',
      {
        name: { type: 'string', required: true, description: '任务名称' },
      },
      async (args) => {
        const name = String(args.name || '')
        if (!schedules.has(name)) throw new Error('schedule not found: ' + name)
        schedules.delete(name)
        await persist()
        return { removed: name }
      },
      10000,
    )))

    disposers.push(harness.registerTool(ctx, defineTool(
      'schedule_run',
      '立即手动执行一个定时任务（不要求启用），等待执行完成后返回结果。用于测试。',
      {
        name: { type: 'string', required: true, description: '任务名称' },
      },
      async (args) => {
        const s = schedules.get(String(args.name || ''))
        if (!s) throw new Error('schedule not found: ' + String(args.name || ''))
        await runNow(s)
        return summary(s)
      },
      30000,
    )))

    ctx.effect(() => () => {
      for (const d of disposers) { try { d() } catch { /* noop */ } }
    }, 'dsh-scheduler.cleanup')
  },
}
