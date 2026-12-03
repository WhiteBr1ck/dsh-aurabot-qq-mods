import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { wallTime, parseHm, formatHm, daysBetweenYmd, shiftYmd, inHourWindow, normHour, hoursBetween, routineDayYmd } from '../lib/clock.mjs'
import { createRealLifeEngine, classifyFood, DREAM_POOL, SLEEP_FORBID_RE, isPureGoodnightAck } from '../lib/engine.mjs'
import { createOutboundQueue } from '../lib/outbound-queue.mjs'
import mod from '../index.mjs'

let checkDef = (def, id) => {
  if (!def || typeof def !== 'object' || typeof def.setup !== 'function') return 'invalid def'
  if (id && def.id !== id) return 'id mismatch'
  return ''
}
try {
  const hostMods = await import('../../Aurabot-upgrade-1.2.0/src/core/modules.js')
  if (typeof hostMods.checkDef === 'function') checkDef = hostMods.checkDef
} catch {}

test('clock: Asia/Shanghai wall-clock and date math stay deterministic', () => {
  // 2026-11-15T12:30:00Z === 2026-11-15 20:30 Asia/Shanghai
  const ms = Date.parse('2026-11-15T12:30:00Z')
  const wt = wallTime(ms, 'Asia/Shanghai')
  assert.equal(wt.ymd, '2026-11-15')
  assert.equal(wt.hhmm, '20:30')
  assert.equal(parseHm('23:30'), 23.5)
  assert.equal(formatHm(23.5), '23:30')
  assert.equal(daysBetweenYmd('2026-11-01', '2026-11-15'), 14)
  assert.equal(shiftYmd('2026-11-15', -14), '2026-11-01')
  assert.equal(inHourWindow(23.8, 23.5, 7.5), true)
  assert.equal(inHourWindow(2.0, 23.5, 7.5), true)
  assert.equal(inHourWindow(14.0, 23.5, 7.5), false)
})

test('period Day 1-2 heavy reaction, cold drink penalty, care relief, and strict group privacy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-test-'))
  try {
    let now = Date.parse('2026-11-15T06:00:00Z') // 14:00 CST
    const moodLog = []
    const memLog = []
    const eng = createRealLifeEngine({
      getSettings: () => ({ periodSeverity: 'heavy', cycleLength: 28, periodDays: 5 }),
      stateFile: join(dir, 'state.json'),
      nowFn: () => now,
      onMoodNudge: (d, r) => moodLog.push({ d, r }),
      onMemoryEvent: (t) => memLog.push(t),
    })

    eng.applyScenario('period-day1', now)
    const cyc1 = eng.computeCycle(now)
    assert.equal(cyc1.phase, 'menstrual')
    assert.equal(cyc1.dayOfCycle, 1)
    assert.ok(cyc1.discomfort >= 70, `expected Day 1 heavy discomfort >= 70, got ${cyc1.discomfort}`)

    // 主人私聊应该看到详细的生理期第 1 天不适与需要哄提示
    const ownerCtx = eng.buildContext({ chat: { chatId: 'private:123', kind: 'private' }, isOwner: true, now })
    assert.match(ownerCtx, /生理期第 1 天/)
    assert.match(ownerCtx, /抱抱|哄/)

    // 群聊与外人私聊严禁泄露生理期、痛经、上厕所、洗澡字眼！
    const groupCtx = eng.buildContext({ chat: { chatId: 'group:999', kind: 'group' }, isOwner: false, now })
    assert.doesNotMatch(groupCtx, /生理期第|小腹|姨妈|暖宝宝/)
    const strangerCtx = eng.buildContext({ chat: { chatId: 'private:888', kind: 'private' }, isOwner: false, now })
    assert.doesNotMatch(strangerCtx, /生理期第 1 天|小腹/)

    // 经期喂冰奶茶 → 触发贪凉痛经惩罚！
    const coldRes = eng.feed({ item: '冰奶茶', byOwner: true, now })
    assert.equal(coldRes.coldTriggered, true)
    assert.ok(coldRes.discomfort > cyc1.discomfort)
    assert.ok(moodLog.some((m) => m.d < 0))

    // 主人贴暖宝宝 + 泡热红糖姜茶 + 揉肚子抱抱 → 明显缓解不适！
    const c1 = eng.care({ method: '暖宝宝', byOwner: true, now })
    assert.ok(c1.afterDiscomfort < c1.beforeDiscomfort)
    const c2 = eng.feed({ item: '热红糖姜茶', temp: 'warm', byOwner: true, now })
    assert.equal(c2.warmComforted, true)
    const c3 = eng.care({ method: '揉揉肚子抱抱', byOwner: true, now })
    assert.ok(c3.afterDiscomfort < 55, `expected comforted discomfort < 55, got ${c3.afterDiscomfort}`)
    assert.ok(memLog.length >= 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('away system: shower -> hair-drying two-stage flow, message queuing, and afterglow', () => {
  let now = Date.parse('2026-11-15T13:30:00Z') // 21:30 CST
  let groupOn = false
  const eng = createRealLifeEngine({
    getSettings: () => ({ groupEnabled: groupOn }),
    nowFn: () => now,
  })

  // 进入洗澡 (12m) + 吹头发 (6m)
  eng.applyScenario('shower', now)
  assert.equal(eng.state.mode, 'away')
  assert.equal(eng.state.away.kind, 'shower')

  // 洗澡期间主人发来两条私聊 → 被拦截并排进队列
  const m1 = eng.onIncomingMessage(
    { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '在干嘛呀' },
    { isOwner: true, now }
  )
  assert.equal(m1.intercepted, true)
  assert.equal(eng.state.awayQueue.length, 1)

  // 默认未开启群聊启用时，群聊消息不受暂离拦截影响
  const gmOff = eng.onIncomingMessage(
    { kind: 'group', chatId: 'group:200', userId: '300', nickname: '群友', text: '@鱼 在吗' },
    { isOwner: false, now }
  )
  assert.equal(gmOff.intercepted, false)

  // 开启群聊启用后，群聊消息在暂离期间静默拦截且不混入私聊队列
  groupOn = true
  const gmOn = eng.onIncomingMessage(
    { kind: 'group', chatId: 'group:200', userId: '300', nickname: '群友', text: '@鱼 在吗' },
    { isOwner: false, now }
  )
  assert.equal(gmOn.intercepted, true)
  assert.equal(eng.state.awayQueue.length, 1)

  // 13 分钟后：洗澡结束 → 自动切进「吹头发护肤中」，队列仍保留等吹完头发一起回
  now += 13 * 60_000
  const t1 = eng.tick(now)
  assert.equal(eng.state.mode, 'away')
  assert.equal(eng.state.away.kind, 'hair')
  assert.equal(t1.actions.length, 0)

  // 再过 7 分钟：吹干头发出来 → 恢复 awake，带出积攒消息，并获得洗完澡香香松弛余韵！
  now += 7 * 60_000
  const t2 = eng.tick(now)
  assert.equal(eng.state.mode, 'awake')
  assert.equal(t2.actions.length, 1)
  assert.equal(t2.actions[0].type, 'resume-away')
  assert.equal(t2.actions[0].queued.length, 1)

  const ctxAfter = eng.buildContext({ chat: { chatId: 'private:100', kind: 'private' }, isOwner: true, now })
  assert.match(ctxAfter, /洗完热水澡|吹干了头发/)
})

test('sleep stages: deep sleep resists waking, urgent message wakes into groggy state', () => {
  let now = Date.parse('2026-11-15T16:30:00Z') // 00:30 CST
  let rollVal = 0.5 // 0.5 > 0.12 (deep sleep won't wake on normal msg)
  const eng = createRealLifeEngine({
    getSettings: () => ({}),
    nowFn: () => now,
    rngFn: () => rollVal,
  })

  eng.applyScenario('deep-sleep', now)
  assert.equal(eng.state.mode, 'asleep')

  // 普通消息：0.5 >= 0.12 → 没吵醒，记入未读
  const r1 = eng.onIncomingMessage(
    { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '睡了吗' },
    { isOwner: true, now }
  )
  assert.equal(r1.intercepted, true)
  assert.equal(r1.woken, false)
  assert.equal(eng.state.missedWhileAsleep.length, 1)

  // 急事消息：唤醒率飙升到 ~0.70 > 0.5 → 被吵醒，进入 12 分钟迷糊状态！
  const r2 = eng.onIncomingMessage(
    { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '醒醒！有急事找你' },
    { isOwner: true, now: now + 30_000 }
  )
  assert.equal(r2.intercepted, false)
  assert.equal(r2.woken, true)
  assert.equal(eng.state.mode, 'awake')
  const ctx = eng.buildContext({ chat: { chatId: 'private:100', kind: 'private' }, isOwner: true, now: now + 30_000 })
  assert.match(ctx, /刚刚被主人叫醒|迷迷糊糊/)
})

test('module index.mjs hooks, slash commands, tools, and panel.js compilation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-mod-'))
  try {
    const commands = new Map()
    const routes = new Map()
    const events = new Map()
    let toolBuilder = null
    let ctxFn = null
    const pushedSessions = []
    let savedSettings = { ...mod.defaults }

    const mockApi = {
      id: 'real-life',
      dir,
      dataDir: () => dir,
      config: () => ({ enabled: true, dryRun: false, ownerQQ: '123456', ownerName: '测试主人' }),
      settings: () => savedSettings,
      saveSettings: (patch) => {
        savedSettings = { ...savedSettings, ...patch }
        return savedSettings
      },
      isOwner: (uid) => String(uid) === '123456',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      context: (fn) => { ctxFn = fn; return () => {} },
      rule: () => () => {},
      on: (ev, fn) => { events.set(ev, fn); return () => {} },
      tool: (b) => { toolBuilder = b; return () => {} },
      defineTool: (spec) => spec,
      command: (c) => { commands.set(c.name, c); return () => {} },
      route: (p, h) => { routes.set(p, h); return () => {} },
      every: () => () => {},
      later: () => () => {},
      onDispose: () => () => {},
      use: () => null,
      core: {
        mutes: { muted: () => false },
        hub: {
          turnSendersAllOwner: () => true,
          pushToSession: async (chat, content) => { pushedSessions.push({ chat, content }) },
        },
        http: {
          body: async (req) => req.body || {},
        },
      },
    }

    const exported = mod.setup(mockApi)
    assert.ok(exported.snapshot)
    assert.ok(commands.has('身体'))
    assert.ok(commands.has('改状态'))
    assert.ok(commands.has('投喂'))
    assert.ok(commands.has('照顾'))
    assert.ok(commands.has('身体测试'))

    // 测试手动修改数值命令：改饥饿、精力、膀胱、周期天数、手动指定不适度、嘴馋与洗澡标记
    const editOut = await commands.get('改状态').run('饥饿=77 精力=33 膀胱=66 周期=11 不适=64 洗澡=已洗 嘴馋=火锅,草莓小蛋糕 亲密=12')
    assert.match(editOut, /已手动更新/)
    const snapEdited = exported.snapshot()
    assert.equal(snapEdited.hunger, 77)
    assert.equal(snapEdited.energy, 33)
    assert.equal(snapEdited.bladder, 66)
    assert.equal(snapEdited.cycle.dayOfCycle, 11)
    assert.equal(snapEdited.cycle.discomfort, 64)
    assert.equal(snapEdited.cycle.manualDiscomfortActive, true)
    assert.equal(snapEdited.showeredToday, true)
    assert.deepEqual(snapEdited.cravings, ['火锅', '草莓小蛋糕'])
    assert.equal(snapEdited.affection, 12)

    // 恢复自动计算不适度
    await commands.get('改状态').run('不适=自动')
    assert.equal(exported.snapshot().cycle.manualDiscomfortActive, false)

    // 测试斜杠命令：切经期1 → 查身体 → 喂冰奶茶 → 照顾暖宝宝
    const tOut = await commands.get('身体测试').run('经期1')
    assert.match(tOut, /经期第 1 天/)
    const statusOut = await commands.get('身体').run('')
    assert.match(statusOut, /经期第 1 天/)

    const feedOut = await commands.get('投喂').run('冰奶茶')
    assert.match(feedOut, /小腹抽痛加重/)
    const careOut = await commands.get('照顾').run('暖宝宝')
    assert.match(careOut, /已照顾「暖宝宝贴小腹」/)

    // 测试暂离拦截 + 一键结算合并回复
    await commands.get('身体测试').run('上厕所')
    const intercepted = await events.get('message')({
      kind: 'private',
      chatId: 'private:123456',
      userId: '123456',
      nickname: '测试主人',
      text: '人呢？看到回我一下',
      raw: {},
    })
    assert.equal(intercepted, true)

    const settleOut = await commands.get('身体测试').run('结算')
    assert.match(settleOut, /已结束暂离/)
    assert.equal(pushedSessions.length, 1)
    assert.match(pushedSessions[0].content[0].text, /人呢？看到回我一下/)

    // 测试 AI 工具仅对 full 级别暴露，群聊 social 级别不暴露
    const ownerTools = toolBuilder({ chat: { chatId: 'private:123456', kind: 'private' }, level: 'full', sessionId: 's1' })
    assert.equal(ownerTools.length, 3)
    const groupTools = toolBuilder({ chat: { chatId: 'group:999', kind: 'group' }, level: 'social', sessionId: 's2' })
    assert.equal(groupTools.length, 0)

    const statusToolRes = await ownerTools[0].execute({})
    assert.equal(statusToolRes.ok, true)
    assert.match(statusToolRes.message, /生理周期/)

    const toolRes = await ownerTools[1].execute({ action: 'feed', item: '鲜虾小馄饨', temp: 'warm', portion: 'full' })
    assert.equal(toolRes.ok, true)

    // 模拟 client/client.js 编译 panel.js，确保前端语法与组件返回零错误
    assert.equal(checkDef(mod, 'real-life'), '')
    assert.equal(mod.name, '生理模块')
    assert.equal(mod.tab, undefined)
    assert.equal(mod.flag, 'enabled')
    assert.equal(mod.defaults.groupEnabled, false)
    assert.match(mod.description, /^让你的bot拥有真人一般的作息和生理状态！目前支持：/)
    const moduleJson = JSON.parse(readFileSync(new URL('../module.json', import.meta.url), 'utf8'))
    assert.equal(moduleJson.id, mod.id)
    assert.equal(moduleJson.name, mod.name)
    assert.equal(moduleJson.version, mod.version)
    assert.equal(moduleJson.api, mod.api)
    assert.equal(moduleJson.description, mod.description)

    const panelSrc = readFileSync(new URL('../panel.js', import.meta.url), 'utf8')
    const populatedSnap = exported.snapshot()
    const mockH = (tag, props, ...children) => {
      if (typeof tag === 'function') return tag({ ...(props || {}), children })
      return { tag, props, children }
    }
    const mockUi = {
      Card: 'Card',
      Btn: 'Btn',
      Switch: 'Switch',
      Row: 'Row',
      Select: 'Select',
      Range: 'Range',
      Empty: 'Empty',
    }
    // 逐一渲染全部 6 个分类标签页，确保每个分类都无报错返回节点
    for (const tabId of ['status', 'mode', 'diet', 'sleep', 'period', 'debug']) {
      let stateIdx = 0
      const mockReact = {
        useState: (v) => {
          const idx = stateIdx++
          if (idx === 0) return [populatedSnap, () => {}]
          if (idx === 1) return [tabId, () => {}]
          return [v, () => {}]
        },
        useEffect: () => {},
      }
      const PanelComp = new Function('React', 'h', 'ui', 'call', panelSrc)(mockReact, mockH, mockUi, async () => ({}))
      assert.equal(typeof PanelComp, 'function')
      const tree = PanelComp({
        settings: mod.defaults,
        draftSettings: mod.defaults,
        setSettings: () => {},
        save: async () => {},
        toast: () => {},
        reload: () => {},
      })
      assert.ok(tree)
      assert.equal(tree.children.length, 2)
    }

    // 验证 classifyFood
    assert.equal(classifyFood('抹茶冰淇淋').temp, 'cold')
    assert.equal(classifyFood('红糖姜茶').isPeriodRemedy, true)
    assert.ok(typeof ctxFn({ chat: { chatId: 'private:123456', kind: 'private', userId: '123456' } }) === 'string')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v1.1: chat deferral requires owner permission; 4 messages while away force immediate reply', () => {
  let now = Date.parse('2026-11-15T13:35:00Z') // 21:35 CST (shower window + high bladder)
  const eng = createRealLifeEngine({
    getSettings: () => ({ autonomyMode: 'daily', chatIdleMinutes: 15, forceReplyCount: 4 }),
    nowFn: () => now,
  })

  // 正在和主人私聊时，哪怕膀胱拉满到 90 且到洗澡点，tick 也绝不自动切入 away 或擅自挂起 pendingAway
  eng.updateValues({ bladder: 90 }, now)
  eng.onIncomingMessage(
    { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '陪我聊会儿天' },
    { isOwner: true, now }
  )
  eng.tick(now + 30_000)
  assert.equal(eng.state.mode, 'awake')
  assert.equal(eng.state.pendingAway, null)
  const chatCtx = eng.buildContext({ chat: { chatId: 'private:100', kind: 'private' }, isOwner: true, now: now + 30_000 })
  assert.match(chatCtx, /请示批准|主人同意/)

  // 主人批准去上厕所 → 进入 away；随后主人着急连发 4 条消息 → 前 3 条排队，第 4 条当场中断暂离强制秒回！
  eng.enterAway({ kind: 'pee', durationMin: 5, now })
  for (let i = 1; i <= 3; i++) {
    const r = eng.onIncomingMessage(
      { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: `第${i}条呼叫` },
      { isOwner: true, now: now + i * 5_000 }
    )
    assert.equal(r.intercepted, true)
  }
  assert.equal(eng.state.mode, 'away')
  assert.equal(eng.state.awayQueue.length, 3)

  const r4 = eng.onIncomingMessage(
    { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '第4条急找你' },
    { isOwner: true, now: now + 20_000 }
  )
  assert.equal(r4.intercepted, false)
  assert.equal(r4.forceReplied, true)
  assert.equal(eng.state.mode, 'awake')
  const urgentCtx = eng.buildContext({ chat: { chatId: 'private:100', kind: 'private' }, isOwner: true, now: now + 20_000 })
  assert.match(urgentCtx, /紧急中断暂离/)
  assert.match(urgentCtx, /第1条呼叫/)
  assert.match(urgentCtx, /第3条呼叫/)
})

test('v1.1: 3-stage obedience lock (obey -> beg at 90 -> emergency relief at 100 when owner offline + confess)', () => {
  let now = Date.parse('2026-11-15T04:15:00Z') // 12:15 CST (lunch time)
  const eng = createRealLifeEngine({
    getSettings: () => ({ autonomyMode: 'daily', dailyMealQuota: 3, chatIdleMinutes: 15 }),
    nowFn: () => now,
  })

  // 主人下令：不准上厕所憋着 + 不许偷吃东西
  eng.onIncomingMessage(
    { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '不准去上厕所，憋着！而且不许自己偷吃东西' },
    { isOwner: true, now }
  )
  assert.equal(eng.isLocked('bathroom', now), true)
  assert.equal(eng.isLocked('eat', now), true)

  // 20 分钟后进入空闲窗口，饥饿 92、膀胱 92（未到 100）：严格服从禁令，既不偷吃也不偷去厕所，上下文表现为求饶
  now += 20 * 60_000
  eng.updateValues({ hunger: 92, bladder: 92 }, now)
  eng.tick(now)
  assert.equal(eng.state.mode, 'awake')
  // 12:15 初始化时仅早饭计 1 顿，禁食锁生效下午饭绝不会被偷吃
  assert.equal(eng.snapshot(now).mealQuota.used, 1)
  assert.equal(eng.snapshot(now).mealsToday.lunch, undefined)
  const begCtx = eng.buildContext({ chat: { chatId: 'private:100', kind: 'private' }, isOwner: true, now })
  assert.match(begCtx, /求饶/)

  // 45 分钟后（主人长时间不在）且饥饿熬到 100：触发保底喝口水垫肚子（100 -> 80），并留下心虚认错记录
  now += 25 * 60_000
  eng.updateValues({ hunger: 100, bladder: 70 }, now)
  eng.tick(now)
  assert.equal(Math.round(eng.state.hunger), 80)
  const confessCtx = eng.buildContext({ chat: { chatId: 'private:100', kind: 'private' }, isOwner: true, now })
  assert.match(confessCtx, /心虚认错/)

  // 系统主动搭话提醒不应提前吞掉认错记录；只有真实回复主人后才消费掉
  eng.clearTransientInterrupts({ includeConfessions: false })
  assert.equal(eng.state.confessions.length, 1)
  eng.clearTransientInterrupts({ includeConfessions: true })
  assert.equal(eng.state.confessions.length, 0)
})

test('v1.1: daily 3-meal quota + chat hunger drain triggers begging once 3 meals are used', () => {
  let now = Date.parse('2026-11-15T12:00:00Z') // 20:00 CST
  const eng = createRealLifeEngine({
    getSettings: () => ({ autonomyMode: 'daily', dailyMealQuota: 3, chatHungerCost: 2.5 }),
    nowFn: () => now,
  })

  // 今日 3 顿配额已用完，跟主人高频聊 22 轮后饥饿拉高到 > 75
  eng.updateValues({ hunger: 32, mealsUsed: 3 }, now)
  for (let i = 0; i < 22; i++) {
    now += 20_000
    eng.onIncomingMessage(
      { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '继续聊聊天消耗一下体力吧哈哈' },
      { isOwner: true, now }
    )
  }
  assert.ok(eng.state.hunger >= 80, `expected hunger >= 80 after heavy chat, got ${eng.state.hunger}`)

  // 哪怕过后进入空闲，因为 3/3 配额耗尽且无免费零食，无法自理回血，只能讨食
  now += 25 * 60_000
  eng.tick(now)
  assert.ok(eng.state.hunger >= 80)
  const quotaRes = eng.eatQuotaMeal({ now })
  assert.equal(quotaRes.ok, false)
  assert.equal(quotaRes.quotaExhausted, true)
})

test('pre-release audit: anti-spoiler send guard, pendingSleep on out, lock auto-expiry, and empty-string settings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-audit-'))
  try {
    const events = new Map()
    let toolBuilder = null
    // 模拟面板把数字输入框清空成空字符串 ""
    const settings = { ...mod.defaults, dailyMealQuota: '', forceReplyCount: '', heartbeatSec: '' }
    const mockApi = {
      id: 'real-life',
      dir,
      dataDir: () => dir,
      config: () => ({ enabled: true, dryRun: false, ownerQQ: '123456', ownerName: '主人' }),
      settings: () => settings,
      saveSettings: (p) => Object.assign(settings, p),
      isOwner: (uid) => String(uid) === '123456',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      context: () => () => {},
      rule: () => () => {},
      on: (ev, fn) => { events.set(ev, fn); return () => {} },
      tool: (b) => { toolBuilder = b; return () => {} },
      defineTool: (s) => s,
      command: () => () => {},
      route: () => () => {},
      every: () => () => {},
      later: () => () => {},
      onDispose: () => () => {},
      use: () => null,
      core: {
        mutes: { muted: () => false },
        hub: { turnSendersAllOwner: () => true, pushToSession: async () => {} },
      },
    }

    const exported = mod.setup(mockApi)
    // 空字符串配置应安全回退默认值（配额=3，强召回=4，心跳=30）
    const snap0 = exported.snapshot()
    assert.equal(snap0.mealQuota.max, 3)
    assert.equal(snap0.forceReplyCount, 4)
    assert.equal(snap0.heartbeatSec, 30)

    // 催睡应挂起 pendingSleep，等她说完晚安（activity out）才真正入睡，不会提前把晚安拦掉
    const tools = toolBuilder({ chat: { chatId: 'private:123456', kind: 'private' }, level: 'full', sessionId: 's1' })
    const routineTool = tools.find((t) => t.name === 'real_life_routine')
    await routineTool.execute({ action: 'go', activity: 'sleep' })
    assert.equal(exported.snapshot().mode, 'awake')
    assert.ok(exported.snapshot().pendingSleep)

    // 发晚安时仍处于 awake，send 钩子放行
    const goodnightSegs = [{ type: 'text', data: { text: '晚安主人～' } }]
    assert.deepEqual(events.get('send')(goodnightSegs, { chatId: 'private:123456', force: false }), goodnightSegs)

    // 晚安发送完毕（activity out）→ 正式切入 asleep
    events.get('activity')({ kind: 'out', chatId: 'private:123456', userText: '快去睡吧', reply: '晚安主人～' })
    assert.equal(exported.snapshot().mode, 'asleep')

    // 熟睡期间：普通主动外发（如 speakup 搭话）被 send 钩子拦下返回 null，防止穿帮；但命令回复（force: true）放行
    assert.equal(events.get('send')(goodnightSegs, { chatId: 'private:123456', note: '主动搭话', force: false }), null)
    assert.deepEqual(events.get('send')(goodnightSegs, { chatId: 'private:123456', note: '命令回复', force: true }), goodnightSegs)
    // 默认 groupEnabled=false 时：即使私聊在睡觉，群聊消息发送也不被拦下；开启 groupEnabled=true 后才同步拦截
    assert.deepEqual(events.get('send')(goodnightSegs, { chatId: 'group:888888', note: '群聊回复', force: false }), goodnightSegs)
    assert.equal(events.get('group/decide')({}, { msg: { kind: 'group', mentioned: false } }), undefined)
    settings.groupEnabled = true
    assert.equal(events.get('send')(goodnightSegs, { chatId: 'group:888888', note: '群聊回复', force: false }), null)
    assert.deepEqual(events.get('group/decide')({}, { msg: { kind: 'group', mentioned: false } }), { reply: false, reason: '正在睡觉' })

    // 开启 groupEnabled=true 且清醒时，群聊上下文注入饥饿/疲劳状态且严守隐私，群聊回复温和消耗饱腹度
    exported.applyScenario('starving')
    const grpCtx = exported.snapshot().contextPreview.groupSocial
    assert.match(grpCtx, /饿/)
    assert.doesNotMatch(grpCtx, /生理期第\s*\d+\s*天|小腹/)
    const hBefore = exported.snapshot().hunger
    exported.updateValues({ hunger: 40 })
    events.get('activity')({ kind: 'out', chatId: 'group:888888', reply: '来啦来啦！' })
    assert.ok(exported.snapshot().hunger >= 40)
    void hBefore

    // 验证未指定时长的 sleep 锁 8 小时后自动过期，不会永久锁死次日睡眠
    let t = Date.parse('2026-11-16T15:00:00Z')
    const eng2 = createRealLifeEngine({ getSettings: () => ({}), nowFn: () => t })
    eng2.setLock('sleep', true, { now: t })
    assert.equal(eng2.isLocked('sleep', t + 4 * 3_600_000), true)
    assert.equal(eng2.isLocked('sleep', t + 9 * 3_600_000), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v1.2: night-owl schedule (05:00~14:00) handles cross-midnight routine day, meals, shower, poop, nap, and no 24h oversleep', () => {
  const settings = {
    sleepEnabled: true,
    sleepAt: '05:00',
    wakeAt: '14:00',
    napEnabled: true,
    showerEnabled: true,
    showerAt: '23:30',
    mealTimes: '14:30, 19:30, 01:00',
    dailyMealQuota: 3,
    autoMeal: true,
    dietEnabled: true,
    bathroomEnabled: true,
    periodEnabled: true,
    periodNudge: true,
    hungerNudge: true,
    autonomyMode: 'daily',
  }

  // 1. routineDayYmd: 以 05:00~14:00 中点 09:30 为界，23:30 和次日 01:30 属于同一作息日，09:40 后翻到新一天
  const t2330 = Date.parse('2026-11-26T15:30:00Z') // 2026-11-26 23:30 CST
  const t0130 = Date.parse('2026-11-26T17:30:00Z') // 2026-11-27 01:30 CST
  const t1000 = Date.parse('2026-11-27T02:00:00Z') // 2026-11-27 10:00 CST
  assert.equal(hoursBetween(5, 14), 9)
  assert.equal(normHour(25.5), 1.5)
  assert.equal(routineDayYmd(t2330, 9.5, 'Asia/Shanghai'), '2026-11-26')
  assert.equal(routineDayYmd(t0130, 9.5, 'Asia/Shanghai'), '2026-11-26')
  assert.equal(routineDayYmd(t1000, 9.5, 'Asia/Shanghai'), '2026-11-27')

  // 2. 05:25 自动入睡 → 预计醒来在当天 14:00 附近（约 8.5h，不会跳到次日）
  let now = Date.parse('2026-11-26T21:25:00Z') // 2026-11-27 05:25 CST
  const eng = createRealLifeEngine({ getSettings: () => settings, nowFn: () => now, rngFn: () => 0.4 })
  eng.tick(now)
  assert.equal(eng.state.mode, 'asleep')
  const wakeHours = (eng.state.sleep.plannedWakeAt - now) / 3_600_000
  assert.ok(wakeHours > 7.5 && wakeHours < 9.5, `expected ~8.5h sleep, got ${wakeHours}h`)

  // 3. 快到起床时间前（13:50）赖床再入睡：只补睡 ~30 分钟，绝不 +24h 睡整天
  const t1350 = Date.parse('2026-11-27T05:50:00Z') // 13:50 CST
  eng.wakeUpNow(t1350, '被叫醒')
  eng.enterSleep({ kind: 'night', now: t1350, reason: '赖床回笼' })
  const snoozeH = (eng.state.sleep.plannedWakeAt - t1350) / 3_600_000
  assert.ok(snoozeH >= 0.4 && snoozeH <= 1.2, `expected short snooze <= 1.2h, got ${snoozeH}h`)

  // 4. 睡醒后 15:30~16:30（wakeAt + 1.45h ± 45m）能正常触发每日大号（不再写死在上午 09:12）
  eng.wakeUpNow(Date.parse('2026-11-27T06:10:00Z'), '自然醒') // 14:10 CST
  let pooped = false
  for (let m = 0; m <= 120; m += 15) {
    now = Date.parse('2026-11-27T06:45:00Z') + m * 60_000 // 14:45 ~ 16:45 CST
    eng.updateValues({ bladder: 20, hunger: 10 }, now)
    eng.tick(now)
    if (eng.state.mode === 'away' && eng.state.away?.kind === 'poop') {
      pooped = true
      eng.finishAwayNow(now + 8 * 60_000)
      break
    }
  }
  assert.equal(pooped, true, 'expected daily poop to trigger after 14:00 wakeAt')

  // 5. 清醒中段 19:35（wakeAt + 5.5h）精力偏低时触发小睡（不再撞车 13:10~14:00），且每作息日只小睡一次
  now = Date.parse('2026-11-27T11:35:00Z') // 19:35 CST
  eng.state.lastTickAt = now - 30_000
  eng.updateValues({ energy: 50, hunger: 10, bladder: 20, poopedToday: true }, now)
  eng.tick(now)
  assert.equal(eng.state.mode, 'asleep')
  assert.equal(eng.state.sleep.kind, 'nap')
  eng.wakeUpNow(now + 35 * 60_000, '自然醒')

  // 6. 23:30 跨零点洗澡：00:10 仍在洗澡窗口内，可正常触发洗澡，且跨过午夜 showeredToday 保持为 true
  now = Date.parse('2026-11-27T16:10:00Z') // 2026-11-28 00:10 CST
  eng.state.lastTickAt = now - 30_000
  eng.updateValues({ energy: 70, hunger: 10, bladder: 20 }, now)
  eng.tick(now)
  assert.equal(eng.state.mode, 'away')
  assert.equal(eng.state.away.kind, 'shower')
  eng.finishAwayNow(now + 22 * 60_000)
  assert.equal(eng.snapshot(Date.parse('2026-11-27T17:00:00Z')).showeredToday, true)

  // 7. 凌晨 01:20 吃第三餐（跨零点餐点）：吃夜宵而不是早点豆浆，且 02:30 清醒时段允许触发经期求哄
  now = Date.parse('2026-11-27T17:20:00Z') // 2026-11-28 01:20 CST
  eng.state.lastTickAt = now - 30_000
  eng.updateValues({ hunger: 60, bladder: 20, energy: 60, mealsUsed: 2 }, now)
  eng.tick(now)
  assert.ok(eng.state.hunger < 30, `expected midnight 01:00 meal to auto-feed, hunger=${eng.state.hunger}`)
  assert.doesNotMatch(String(eng.state.mealsToday.dinner || ''), /豆浆|油条|燕麦/)

  // 凌晨 02:30 经期第 1 天清醒时能触发 period-nudge（不再被 09:30~22:12 硬编码拦死）
  now = Date.parse('2026-11-27T18:30:00Z') // 2026-11-28 02:30 CST
  eng.state.lastTickAt = now - 30_000
  eng.applyScenario('period-day1', now)
  eng.updateValues({ hunger: 20, bladder: 20, energy: 60 }, now)
  const { actions } = eng.tick(now)
  assert.ok(actions.some((a) => a.type === 'period-nudge'), 'expected period-nudge to work at 02:30 when awake')
})

test('v1.2: full-auto mode (free) acts without asking permission, supports self-snack, and still obeys explicit forbid locks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-free-'))
  try {
    let savedSettings = { ...mod.defaults, autonomyMode: 'free', chatIdleMinutes: 15, dailyMealQuota: 3 }
    let ruleFn = null
    let toolBuilder = null
    const mockApi = {
      id: 'real-life',
      dir,
      dataDir: () => dir,
      config: () => ({ enabled: true, dryRun: false, ownerQQ: '123456', ownerName: '主人' }),
      settings: () => savedSettings,
      saveSettings: (p) => Object.assign(savedSettings, p),
      isOwner: (uid) => String(uid) === '123456',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      context: () => () => {},
      rule: (fn) => { ruleFn = fn; return () => {} },
      on: () => () => {},
      tool: (b) => { toolBuilder = b; return () => {} },
      defineTool: (s) => s,
      command: () => () => {},
      route: () => () => {},
      every: () => () => {},
      later: () => () => {},
      onDispose: () => () => {},
      use: () => null,
      core: {
        mutes: { muted: () => false },
        hub: { turnSendersAllOwner: () => true, pushToSession: async () => {} },
      },
    }
    const exported = mod.setup(mockApi)
    // 1. 规则提示词在 free 模式下不再要求请示权限
    const rules = ruleFn('private')
    const joinedRules = Array.isArray(rules) ? rules.join('\n') : String(rules)
    assert.match(joinedRules, /全自动自主模式/)
    assert.doesNotMatch(joinedRules, /未经主人同意你绝不能擅自离开/)

    // 2. 工具 real_life_routine(eat) 在正餐配额用完后，free 模式自动回退为自主加餐，不报错求投喂
    exported.updateValues({ hunger: 85, mealsUsed: 3 })
    const tools = toolBuilder({ chat: { chatId: 'private:123456', kind: 'private' }, level: 'full', sessionId: 's1' })
    const routineTool = tools.find((t) => t.name === 'real_life_routine')
    const eatRes = await routineTool.execute({ action: 'go', activity: 'eat' })
    assert.equal(eatRes.ok, true)
    assert.match(eatRes.message, /加餐/)
    assert.ok(exported.snapshot().hunger < 85)

    // 3. 引擎级检验：刚聊完天，上下文也不要求请示批准；3 分钟后后台自动去厕所/加餐；但显式 forbid 锁仍严格生效
    let now = Date.parse('2026-11-26T13:35:00Z') // 21:35 CST
    const eng = createRealLifeEngine({
      getSettings: () => ({ autonomyMode: 'free', chatIdleMinutes: 15, dailyMealQuota: 3 }),
      nowFn: () => now,
    })
    eng.updateValues({ bladder: 88, hunger: 82, mealsUsed: 3, energy: 15 }, now)
    eng.onIncomingMessage(
      { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '在干嘛呢' },
      { isOwner: true, now }
    )
    const freeCtx = eng.buildContext({ chat: { chatId: 'private:100', kind: 'private' }, isOwner: true, now: now + 30_000 })
    assert.match(freeCtx, /不用请示|不用征求/)
    assert.doesNotMatch(freeCtx, /请示批准|没经主人同意不敢自己先睡/)

    // 过 3 分钟：全自动模式可先自主吃零食/加餐（不打断聊天），但绝不 3 分钟就偷偷静默切走暂离；满 16 分钟真正停聊后才自动切入暂离
    now += 3 * 60_000
    eng.tick(now)
    assert.ok(eng.state.hunger < 70, `expected free mode auto-snack after 3m, got hunger=${eng.state.hunger}`)
    assert.equal(eng.state.mode, 'awake', 'must not silently ghost into away after only 3m pause')
    now += 13 * 60_000
    eng.tick(now)
    assert.equal(eng.state.mode, 'away')
    eng.finishAwayNow(now + 3 * 60_000)

    // 显式禁令在 free 模式下仍然严格生效：主人说「不准去上厕所，憋着！」
    now += 5 * 60_000
    eng.updateValues({ bladder: 92 }, now)
    eng.onIncomingMessage(
      { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '不准去上厕所，憋着！' },
      { isOwner: true, now }
    )
    assert.equal(eng.isLocked('bathroom', now), true)
    now += 16 * 60_000
    eng.updateValues({ bladder: 92, showeredToday: true, energy: 80, hunger: 20 }, now)
    eng.tick(now)
    assert.equal(eng.state.mode, 'awake', 'explicit forbid lock must still hold in free mode')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v1.2: dreams never repeat back-to-back in pool, AI dream generation works with context, and falls back cleanly on error', async () => {
  // 1. 兜底梦池扩充且防重复：连抽 16 次完全不重复
  assert.ok(DREAM_POOL.length >= 30)
  let t = Date.parse('2026-11-26T18:00:00Z')
  const eng = createRealLifeEngine({ getSettings: () => ({ aiDream: false }), nowFn: () => t })
  const seen = new Set()
  for (let i = 0; i < 16; i++) {
    t += 60_000
    const d = eng.recordDream(t)
    assert.equal(seen.has(d.summary), false, `duplicate dream found on draw ${i}: ${d.summary}`)
    seen.add(d.summary)
  }

  // 2. 开启 aiDream 时，REM 阶段发出 generate-dream 动作，由 index.mjs 调用 api.ask 生成专属梦境并支持失败兜底
  const dir = mkdtempSync(join(tmpdir(), 'rl-dream-'))
  try {
    let askMode = 'ok'
    const askCalls = []
    const savedSettings = { ...mod.defaults, aiDream: true }
    const mockApi = {
      id: 'real-life',
      dir,
      dataDir: () => dir,
      config: () => ({ enabled: true, dryRun: false, ownerQQ: '123456', ownerName: '主人' }),
      settings: () => savedSettings,
      saveSettings: (p) => Object.assign(savedSettings, p),
      isOwner: (uid) => String(uid) === '123456',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      context: () => () => {},
      rule: () => () => {},
      on: () => () => {},
      tool: () => () => {},
      defineTool: (s) => s,
      command: () => () => {},
      route: () => () => {},
      every: () => () => {},
      later: () => () => {},
      onDispose: () => () => {},
      use: (id) => (id === 'mood' ? { label: () => '开心放松', current: () => 78 } : null),
      ask: async (opts) => {
        askCalls.push(opts)
        if (askMode === 'fail') throw new Error('network down')
        return '「梦到骑着一只会发光的小木马穿过挂满星光灯笼的午夜商店街」'
      },
      core: {
        mutes: { muted: () => false },
        personas: { current: () => '你是喜欢散步和烘焙的开朗女孩小满。' },
        hub: {
          turnSendersAllOwner: () => true,
          pushToSession: async () => {},
          chatLogOf: () => [{ chatId: 'private:123456', who: '主人', text: '今天路过街角买了一杯桂花拿铁' }],
        },
      },
    }

    const exported = mod.setup(mockApi)
    const aiDream = await exported.generateDream({ hunger: 75, discomfort: 0, kind: 'night' })
    assert.equal(aiDream.source, 'ai')
    assert.equal(aiDream.summary, '梦到骑着一只会发光的小木马穿过挂满星光灯笼的午夜商店街')
    assert.equal(askCalls.length, 1)
    assert.match(askCalls[0].text, /桂花拿铁/)
    assert.match(askCalls[0].text, /开心放松/)

    // 失败时自动回退防重复梦境池，不抛异常、不重复刚刚的 AI 梦
    askMode = 'fail'
    const fallbackDream = await exported.generateDream({ hunger: 30, discomfort: 0, kind: 'night' })
    assert.equal(fallbackDream.source, 'pool')
    assert.notEqual(fallbackDream.summary, aiDream.summary)

    // 睡眠中被叫醒时，interruptedSleep 中的梦境应正确呈现在上下文里
    let t2 = Date.parse('2026-11-26T18:00:00Z')
    const engWake = createRealLifeEngine({
      getSettings: () => ({ aiDream: false }),
      nowFn: () => t2,
      rngFn: () => 0.05, // 保证叫醒
    })
    engWake.applyScenario('rem-dream', t2)
    const recordedSummary = engWake.state.dreams[0].summary
    const wRes = engWake.onIncomingMessage(
      { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '快醒醒' },
      { isOwner: true, now: t2 + 60_000 }
    )
    assert.equal(wRes.woken, true)
    const wakeCtx = engWake.buildContext({ chat: { chatId: 'private:100', kind: 'private' }, isOwner: true, now: t2 + 60_000 })
    assert.ok(wakeCtx.includes(recordedSummary), 'expected interruptedSleep dream to appear in wake context')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v1.2.1 (Issue #1): wake -> bathroom -> return never reloops into 24h sleep across midnight wake jitter', () => {
  // 复现 Issue #1 原始时间线：2026-11-23 23:41:05 入睡 → 11-24 07:40:36 自然醒 → 去洗手间 → 07:43:36 回来
  const settings = {
    sleepEnabled: true,
    sleepAt: '23:30',
    wakeAt: '07:45',
    bathroomEnabled: true,
    showerEnabled: false,
    timeZone: 'Asia/Shanghai',
    autonomyMode: 'daily',
  }
  let now = Date.parse('2026-11-23T15:41:05Z') // 2026-11-23 23:41:05 CST
  const eng = createRealLifeEngine({ getSettings: () => settings, nowFn: () => now, rngFn: () => 0.9 })

  // 1. 23:41:05 入睡，记录计划醒来时间（基于 11-23 睡眠周期盐值）
  eng.tick(now)
  assert.equal(eng.state.mode, 'asleep')
  const wakeAtMs = eng.state.sleep.plannedWakeAt
  const wakeWall = wallTime(wakeAtMs, 'Asia/Shanghai')
  assert.equal(wakeWall.ymd, '2026-11-24')

  // 2. 到点自然醒，并立刻因膀胱满进入洗手间暂离 3 分钟
  now = wakeAtMs + 5_000
  eng.updateValues({ bladder: 90 }, now)
  eng.tick(now)
  assert.equal(eng.state.mode, 'away')
  assert.equal(eng.state.away.kind, 'pee')

  // 3. 3 分钟后从洗手间回来，再次 tick：严禁回笼入睡，更不能顺延 24 小时睡到 11-25！
  now += 3 * 60_000 + 5_000
  eng.tick(now)
  assert.equal(eng.state.mode, 'awake', 'must stay awake after natural wake + bathroom return')

  // 4. 再推进 5 分钟（模拟原 Issue 中 07:43:36 ~ 07:50 仍在旧版次日抖动窗口内）也保持清醒
  now += 5 * 60_000
  eng.tick(now)
  assert.equal(eng.state.mode, 'awake')

  // 5. 即使不是自然醒（例如距起床点仅剩 19 分钟被主人提前吵醒），tick 也不得自动回睡
  let t2 = Date.parse('2026-11-23T15:41:05Z')
  const eng2 = createRealLifeEngine({ getSettings: () => settings, nowFn: () => t2, rngFn: () => 0.9 })
  eng2.tick(t2)
  const wake2 = eng2.state.sleep.plannedWakeAt
  t2 = wake2 - 19 * 60_000 // 距起床点仅 19 分钟
  eng2.wakeUpNow(t2, '被叫醒')
  eng2.state.lastTickAt = t2
  eng2.updateValues({ energy: 50, bladder: 20 }, t2)
  eng2.tick(t2 + 30_000)
  assert.equal(eng2.state.mode, 'awake', 'must not auto-reenter sleep when < 45m before wakeAt')

  // 6. 即便此时被手动哄睡，计划醒来时间也只能在 1 小时内，绝不 +24h 睡整天
  eng2.enterSleep({ kind: 'night', now: t2 + 30_000, reason: '手动哄睡' })
  const durH = (eng2.state.sleep.plannedWakeAt - (t2 + 30_000)) / 3_600_000
  assert.ok(durH >= 0.45 && durH <= 1.0, `expected short snooze <= 1h, got ${durH}h`)
})

test('v1.3.0 (Issue #2): outbound queue preserves rich segments, respects cap/drop mode, logs failures, dedupes voice fallback, and replays FIFO on wake', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-outq-'))
  try {
    // 1. 单元测试 createOutboundQueue：上限丢最旧记日志 + 持久化 + 语音回退去重 + 闭嘴跳过 + 失败记日志
    const warns = []
    const infos = []
    const qFile = join(dir, 'outbound-queue.json')
    let now = Date.parse('2026-12-01T16:00:00Z')
    const q = createOutboundQueue({
      file: qFile,
      getMaxItems: () => 3,
      nowFn: () => now,
      log: { info: (m) => infos.push(m), warn: (m) => warns.push(m), debug() {} },
    })

    // 语音 + 2 秒后的同文案文字回退 → 去重只留语音一条
    q.enqueue({
      chatId: 'private:100',
      message: [{ type: 'record', data: { file: 'base64://AAA' } }],
      note: '[语音·edge] 晚上好呀给你分享一条消息',
      reason: '睡眠中',
    })
    now += 1500
    const dupRes = q.enqueue({
      chatId: 'private:100',
      message: [{ type: 'text', data: { text: '晚上好呀给你分享一条消息' } }],
      note: '晚上好呀给你分享一条消息',
      reason: '睡眠中',
    })
    assert.equal(dupRes.deduplicated, true)
    assert.equal(q.count(), 1)

    // 再塞 3 条（包含图文链接/表情段），触发上限=3 丢弃最旧 1 条并记录警告日志
    const segImgLink = [
      { type: 'text', data: { text: 'RSS 推送：https://example.com/a' } },
      { type: 'image', data: { file: 'base64://IMG1' } },
      { type: 'face', data: { id: '178' } },
    ]
    q.enqueue({ chatId: 'private:100', message: segImgLink, note: 'RSS分享', reason: '睡眠中' })
    q.enqueue({ chatId: 'private:200', message: [{ type: 'text', data: { text: '闭嘴会话消息' } }], note: '闭嘴测试', reason: '睡眠中' })
    q.enqueue({ chatId: 'private:100', message: [{ type: 'text', data: { text: '第三条：小黑盒分享' } }], note: '小黑盒', reason: '睡眠中' })
    assert.equal(q.count(), 3)
    assert.ok(warns.some((w) => /超出上限/.test(w)), 'expected warn log when dropping oldest item')

    // 重载持久化队列：3 条完整恢复，原消息段完整保留
    const qReloaded = createOutboundQueue({
      file: qFile,
      getMaxItems: () => 3,
      nowFn: () => now,
      log: { info: (m) => infos.push(m), warn: (m) => warns.push(m), debug() {} },
    })
    assert.equal(qReloaded.count(), 3)
    assert.deepEqual(qReloaded.list()[0].message, segImgLink)

    // 按序补发：第 1 条模拟抛错（记警告不阻断）、第 2 条因闭嘴跳过、第 3 条成功补发
    const sentItems = []
    let callIdx = 0
    const fRes = await qReloaded.flush({
      canSend: () => true,
      isMuted: (cid) => cid === 'private:200',
      delayMs: 0,
      reason: '自然醒',
      sendFn: async (item) => {
        callIdx += 1
        if (callIdx === 1) throw new Error('gateway timeout')
        sentItems.push(item)
        return { message_id: 'ok-1' }
      },
    })
    assert.equal(fRes.failed, 1)
    assert.equal(fRes.skippedMuted, 1)
    assert.equal(fRes.sent, 1)
    assert.equal(qReloaded.count(), 0)
    assert.equal(sentItems[0].note, '小黑盒')
    assert.ok(warns.some((w) => /延迟补发失败.*gateway timeout/.test(w)), 'expected failure warn log')

    // 2. 端到端集成测试（index.mjs）：默认 queue 模式在睡眠拦截后入队，醒来后按原顺序补发；切 drop 模式则直接丢弃
    const modDir = mkdtempSync(join(tmpdir(), 'rl-outmod-'))
    try {
      const events = new Map()
      const routes = new Map()
      const replayed = []
      const modWarns = []
      const settings = { ...mod.defaults, awayOutboundMode: 'queue', outboundQueueMax: 20 }
      const mockApi = {
        id: 'real-life',
        dir: modDir,
        dataDir: () => modDir,
        config: () => ({ enabled: true, dryRun: false, ownerQQ: '123456', ownerName: '主人' }),
        settings: () => settings,
        saveSettings: (p) => Object.assign(settings, p),
        isOwner: (uid) => String(uid) === '123456',
        log: { info() {}, warn: (...a) => modWarns.push(a.join(' ')), error() {}, debug() {} },
        context: () => () => {},
        rule: () => () => {},
        on: (ev, fn) => { events.set(ev, fn); return () => {} },
        tool: () => () => {},
        defineTool: (s) => s,
        command: () => () => {},
        route: (p, h) => { routes.set(p, h); return () => {} },
        every: () => () => {},
        later: () => () => {},
        onDispose: () => () => {},
        use: () => null,
        sendSegments: async (chatId, segs, note) => {
          // 验证补发走 send 钩子时处于 awake 不会被自己再次拦截
          const checked = events.get('send')(segs, { chatId, note, force: false })
          assert.deepEqual(checked, segs)
          replayed.push({ chatId, segs, note })
          return { message_id: `m-${replayed.length}` }
        },
        core: {
          mutes: { muted: () => false },
          hub: { turnSendersAllOwner: () => true, pushToSession: async () => {} },
          http: { body: async (req) => req.body || {} },
        },
      }

      const exported = mod.setup(mockApi)
      exported.applyScenario('deep-sleep')
      assert.equal(exported.snapshot().mode, 'asleep')

      // 睡眠期间拦下 2 条不同形态的主动外发（图文链接 + 表情文本），均返回 null 且进入队列
      const msg1 = [{ type: 'text', data: { text: '第一条：B站分享 https://b23.tv/demo' } }, { type: 'image', data: { file: 'base64://PIC' } }]
      const msg2 = [{ type: 'face', data: { id: '66' } }, { type: 'text', data: { text: '第二条：目的引擎搭话' } }]
      assert.equal(events.get('send')(msg1, { chatId: 'private:123456', note: 'B站分享', force: false }), null)
      assert.equal(events.get('send')(msg2, { chatId: 'private:123456', note: '目的引擎', force: false }), null)
      assert.equal(exported.outboundQueueCount(), 2)
      assert.equal(exported.snapshot().outboundQueueCount, 2)

      // 切换到 drop 模式：新拦下的消息直接丢弃，不增加队列长度
      settings.awayOutboundMode = 'drop'
      assert.equal(
        events.get('send')([{ type: 'text', data: { text: '丢弃模式测试' } }], { chatId: 'private:123456', note: '测试丢弃', force: false }),
        null
      )
      assert.equal(exported.outboundQueueCount(), 2)

      // 叫醒结算：之前排队的 2 条按原顺序完整补发，保留所有消息段
      const settleRes = await exported.settleNow({ outboundDelayMs: 0 })
      assert.equal(settleRes.outboundFlushed, 2)
      assert.equal(exported.outboundQueueCount(), 0)
      assert.equal(replayed.length, 2)
      assert.deepEqual(replayed[0].segs, msg1)
      assert.match(replayed[0].note, /延迟补发.*B站分享/)
      assert.deepEqual(replayed[1].segs, msg2)
      assert.match(replayed[1].note, /延迟补发.*目的引擎/)

      // 面板清理接口测试
      settings.awayOutboundMode = 'queue'
      exported.applyScenario('pee')
      events.get('send')([{ type: 'text', data: { text: '待清空' } }], { chatId: 'private:123456', note: '清空测试', force: false })
      assert.equal(exported.outboundQueueCount(), 1)
      const clearRes = await routes.get('/outbound/clear')({ headers: {} })
      assert.equal(clearRes.cleared, 1)
      assert.equal(exported.outboundQueueCount(), 0)
      assert.equal(modWarns.length, 0)
    } finally {
      rmSync(modDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v1.4.0: independent energy toggle, configurable natural/chat drain rates, sub-module isolation, and no premature 9h sleep cue', async () => {
  // 1. 单独关闭精力条（energyEnabled: false）但保留 05:00~14:00 定时睡眠：
  //    聊天和经过数小时均不掉精力，即使把 energy 改成 5 也不提前困极入睡，且私聊/群聊不注入困倦提示；到 05:25 照常按作息表入睡！
  let now = Date.parse('2026-12-03T17:00:00Z') // 2026-12-04 01:00 CST
  const engNoEnergy = createRealLifeEngine({
    getSettings: () => ({
      sleepEnabled: true,
      energyEnabled: false,
      sleepAt: '05:00',
      wakeAt: '14:00',
      autonomyMode: 'free',
      dietEnabled: true,
      groupEnabled: true,
    }),
    nowFn: () => now,
    rngFn: () => 0.4,
  })
  engNoEnergy.updateValues({ energy: 5, hunger: 20, bladder: 20, showeredToday: true, poopedToday: true }, now)
  engNoEnergy.onIncomingMessage(
    { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '聊会儿天' },
    { isOwner: true, now }
  )
  assert.equal(engNoEnergy.state.energy, 5, 'chat must not drain energy when energyEnabled=false')

  now += 2 * 3_600_000 // 03:00 CST（仍未到 05:00）
  engNoEnergy.tick(now)
  assert.equal(engNoEnergy.state.energy, 5, 'tick must not drain energy when energyEnabled=false')
  assert.equal(engNoEnergy.state.mode, 'awake', 'must not trigger exhausted sleep when energyEnabled=false')
  const ownerCtxOff = engNoEnergy.buildContext({ chat: { chatId: 'private:100', kind: 'private' }, isOwner: true, now })
  assert.doesNotMatch(ownerCtxOff, /困得快睁不开眼|开始犯困|小睡/)
  const groupCtxOff = engNoEnergy.buildContext({ chat: { chatId: 'group:200', kind: 'group' }, isOwner: false, now })
  assert.doesNotMatch(groupCtxOff, /很困很累|精力/)

  // 到 05:25 CST：虽然精力条关了，定时作息睡眠依然准点生效！
  now = Date.parse('2026-12-03T21:25:00Z') // 2026-12-04 05:25 CST
  engNoEnergy.state.lastTickAt = now - 30_000
  engNoEnergy.tick(now)
  assert.equal(engNoEnergy.state.mode, 'asleep', 'scheduled sleep must still work when energyEnabled=false')

  // 2. 自定义自然消耗与私聊消耗速率（可设 0 完全不掉，也可自定义数值）
  let tRate = Date.parse('2026-12-03T10:00:00Z') // 18:00 CST
  const rateCfg = {
    dietEnabled: true,
    autoMeal: false,
    hungerDrainPerHour: 0,
    chatHungerCost: 0,
    sleepEnabled: true,
    energyEnabled: true,
    energyDrainPerHour: 2.0,
    chatEnergyCost: 0.5,
    bathroomEnabled: true,
    bladderRatePerHour: 0,
  }
  const engRate = createRealLifeEngine({ getSettings: () => rateCfg, nowFn: () => tRate })
  engRate.updateValues({ hunger: 25, energy: 80, bladder: 30, showeredToday: true, poopedToday: true }, tRate)
  engRate.onIncomingMessage(
    { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '测试一条超长私聊消息看看会不会因为长度而额外扣饥饿度呢哈哈哈哈' },
    { isOwner: true, now: tRate }
  )
  assert.equal(engRate.state.hunger, 25, 'chatHungerCost=0 should not increase hunger')
  assert.equal(engRate.state.energy, 79.5, 'chatEnergyCost=0.5 should subtract 0.5 energy')
  tRate += 2 * 3_600_000
  engRate.tick(tRate)
  assert.equal(engRate.state.hunger, 25, 'hungerDrainPerHour=0 should not increase hunger')
  assert.equal(engRate.state.bladder, 30, 'bladderRatePerHour=0 should not increase bladder')
  assert.ok(Math.abs(engRate.state.energy - 75.5) < 0.2, `expected ~75.5 energy after 2h at 2.0/h, got ${engRate.state.energy}`)

  // 3. 开启精力条 + 全自动模式，凌晨 01:40（离 05:00 入睡 > 2h）精力掉到 15：只建议 nap 小睡 35 分钟，绝不诱导调用 sleep 睡整觉！
  const t0140 = Date.parse('2026-12-03T17:40:00Z') // 2026-12-04 01:40 CST
  const engNapCue = createRealLifeEngine({
    getSettings: () => ({ sleepEnabled: true, energyEnabled: true, sleepAt: '05:00', wakeAt: '14:00', autonomyMode: 'free' }),
    nowFn: () => t0140,
  })
  engNapCue.updateValues({ energy: 15 }, t0140)
  const cueFar = engNapCue.buildContext({ chat: { chatId: 'private:100', kind: 'private' }, isOwner: true, now: t0140 })
  assert.match(cueFar, /activity="nap"/)
  assert.match(cueFar, /不要直接调用 sleep/)

  // 4. 模块层规则/状态工具/常规工具完整隔离：关闭 diet/bathroom/shower/period/energy 时，规则与状态工具同步隐藏对应内容
  const dir = mkdtempSync(join(tmpdir(), 'rl-iso-'))
  try {
    let ruleFn = null
    let toolBuilder = null
    const settings = {
      ...mod.defaults,
      dietEnabled: false,
      bathroomEnabled: false,
      showerEnabled: false,
      periodEnabled: false,
      sleepEnabled: true,
      energyEnabled: false,
    }
    const mockApi = {
      id: 'real-life',
      dir,
      dataDir: () => dir,
      config: () => ({ enabled: true, dryRun: false, ownerQQ: '123456', ownerName: '主人' }),
      settings: () => settings,
      saveSettings: (p) => Object.assign(settings, p),
      isOwner: (uid) => String(uid) === '123456',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      context: () => () => {},
      rule: (fn) => { ruleFn = fn; return () => {} },
      on: () => () => {},
      tool: (b) => { toolBuilder = b; return () => {} },
      defineTool: (s) => s,
      command: () => () => {},
      route: () => () => {},
      every: () => () => {},
      later: () => () => {},
      onDispose: () => () => {},
      use: () => null,
      core: {
        mutes: { muted: () => false },
        hub: { turnSendersAllOwner: () => true, pushToSession: async () => {} },
      },
    }
    mod.setup(mockApi)
    const rulesText = (Array.isArray(ruleFn('private')) ? ruleFn('private') : [ruleFn('private')]).join('\n')
    assert.match(rulesText, /按作息睡眠与做梦/)
    assert.doesNotMatch(rulesText, /三餐饥饿|生理周期|去洗手间|洗澡吹头发/)

    const tools = toolBuilder({ chat: { chatId: 'private:123456', kind: 'private' }, level: 'full', sessionId: 's1' })
    const statusRes = await tools.find((t) => t.name === 'real_life_status').execute({})
    assert.doesNotMatch(statusRes.message, /饥饿与配额|精力 |尿意\/膀胱|生理周期：/)
    const eatBlocked = await tools.find((t) => t.name === 'real_life_routine').execute({ action: 'go', activity: 'eat' })
    assert.equal(eatBlocked.ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v1.4.1: sleepGoodnight proactive farewell & 5-minute zero-miss owner retention right after goodnight', async () => {
  // 1. 挽留/禁睡正则 & 纯晚安道别判定（防止误伤「别睡太晚/别睡着凉」）
  assert.equal(SLEEP_FORBID_RE.test('别睡！再陪我聊会儿'), true)
  assert.equal(SLEEP_FORBID_RE.test('先别睡'), true)
  assert.equal(SLEEP_FORBID_RE.test('不准睡了'), true)
  assert.equal(SLEEP_FORBID_RE.test('晚点再睡嘛'), true)
  assert.equal(SLEEP_FORBID_RE.test('别睡太晚哦'), false)
  assert.equal(SLEEP_FORBID_RE.test('盖好被子别睡着凉了'), false)
  assert.equal(isPureGoodnightAck('晚安～好梦❤️'), true)
  assert.equal(isPureGoodnightAck('嗯嗯，快去睡吧'), true)
  assert.equal(isPureGoodnightAck('等等，刚忘跟你说一件事'), false)
  assert.equal(isPureGoodnightAck('别睡'), false)

  // 2. free 模式 + sleepGoodnight: 'always'，到 05:25 停聊满 3 分钟会先发出 sleep-goodnight 而不是静默失联
  let now = Date.parse('2026-12-03T21:20:00Z') // 2026-12-04 05:20 CST
  const eng = createRealLifeEngine({
    getSettings: () => ({
      autonomyMode: 'free',
      chatIdleMinutes: 15,
      sleepEnabled: true,
      sleepAt: '05:00',
      wakeAt: '14:00',
      sleepGoodnight: 'always',
      showerEnabled: false,
      bathroomEnabled: false,
      dietEnabled: false,
    }),
    nowFn: () => now,
    rngFn: () => 0.99, // 即使随机数极高（常规浅睡叫不醒），5 分钟内挽留也必须 100% 留住！
  })
  eng.onIncomingMessage(
    { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '刚才说到哪啦' },
    { isOwner: true, now }
  )
  // 过 4 分钟：发出 sleep-goodnight + 挂起 pendingSleep（不静默直接 asleep）
  now += 4 * 60_000
  const tGn = eng.tick(now)
  assert.equal(eng.state.mode, 'awake')
  assert.ok(eng.state.pendingSleep)
  assert.ok(tGn.actions.some((a) => a.type === 'sleep-goodnight'))

  // 模拟她发完晚安正式切入 asleep
  eng.activatePendingSleep(now + 10_000)
  assert.equal(eng.state.mode, 'asleep')

  // 情况 A：20 秒后主人回「晚安，好梦～」→ 纯道别词，保持安心入睡不被打扰
  const ackRes = eng.onIncomingMessage(
    { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '晚安，好梦～' },
    { isOwner: true, now: now + 30_000 }
  )
  assert.equal(ackRes.intercepted, true)
  assert.equal(eng.state.mode, 'asleep')

  // 情况 B：1 分钟后主人突然发一条未硬编码的口语「等等，刚忘跟你说一件事！」→ 5 分钟内非道别词 100% 留住不迷糊！
  const catchRes = eng.onIncomingMessage(
    { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '等等，刚忘跟你说一件事！' },
    { isOwner: true, now: now + 70_000 }
  )
  assert.equal(catchRes.intercepted, false)
  assert.equal(catchRes.woken, true)
  assert.equal(catchRes.retained, true)
  assert.equal(eng.state.mode, 'awake')
  assert.equal(eng.state.groggyUntil, 0)
  const catchCtx = eng.buildContext({ chat: { chatId: 'private:100', kind: 'private' }, isOwner: true, now: now + 70_000 })
  assert.match(catchCtx, /睡前被叫住/)

  // 情况 C：再次入睡后 20 秒主人说「别睡！再陪我聊会儿」→ 100% 取消入睡 + 自动上 sleep 锁 + 上下文提示被挽留
  eng.enterSleep({ kind: 'night', now: now + 120_000, reason: '到点睡觉' })
  const retainRes = eng.onIncomingMessage(
    { kind: 'private', chatId: 'private:100', userId: '100', nickname: '主人', text: '别睡！再陪我聊会儿' },
    { isOwner: true, now: now + 140_000 }
  )
  assert.equal(retainRes.intercepted, false)
  assert.equal(retainRes.retained, true)
  assert.equal(eng.state.mode, 'awake')
  assert.equal(eng.isLocked('sleep', now + 140_000), true)
  const retainCtx = eng.buildContext({ chat: { chatId: 'private:100', kind: 'private' }, isOwner: true, now: now + 140_000 })
  assert.match(retainCtx, /睡前被挽留/)

  // 3. 模块层 handleEngineActions 处理 sleep-goodnight：向主人私聊推晚安提醒，且在闭嘴时自动降级静默入睡
  const dir = mkdtempSync(join(tmpdir(), 'rl-gn-'))
  try {
    const pushed = []
    let isMutedFlag = false
    const mockApi = {
      id: 'real-life',
      dir,
      dataDir: () => dir,
      config: () => ({ enabled: true, dryRun: false, ownerQQ: '123456', ownerName: '主人' }),
      settings: () => ({ ...mod.defaults, sleepGoodnight: 'always' }),
      saveSettings: () => {},
      isOwner: (uid) => String(uid) === '123456',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      context: () => () => {},
      rule: () => () => {},
      on: () => () => {},
      tool: () => () => {},
      defineTool: (s) => s,
      command: () => () => {},
      route: () => () => {},
      every: () => () => {},
      later: () => () => {},
      onDispose: () => () => {},
      use: () => null,
      core: {
        mutes: { muted: () => isMutedFlag },
        hub: {
          turnSendersAllOwner: () => true,
          pushToSession: async (chat, content) => { pushed.push({ chat, text: content[0].text }) },
        },
      },
    }
    const exported = mod.setup(mockApi)
    await exported.handleEngineActions([{ type: 'sleep-goodnight', reason: '到点睡觉' }], { ignoreStartupGrace: true })
    assert.equal(pushed.length, 1)
    assert.match(pushed[0].text, /道一声晚安/)

    isMutedFlag = true
    await exported.handleEngineActions([{ type: 'sleep-goodnight', reason: '到点睡觉' }], { ignoreStartupGrace: true })
    assert.equal(pushed.length, 1, 'muted owner should not receive proactive goodnight')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
