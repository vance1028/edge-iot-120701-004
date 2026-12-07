// 物理现场模型：四个设备寄存器只是门面，真实状态在这里。
// 真值脚本：
//   ch1 挂 g1 参考组，现场线路开路（openLine）——板上零码、探测加激励后钳表仍为零；
//   ch2 挂 g1 参考组，板卡参考端元件漂移（boardDrift）——线路电流正常，参考窗偏移；
//   ch3 物理隔离（isolated 组），全程健康，g1 操作不应牵动它。
// 现场方法只改变物理态并同步寄存器；所有时间由场景虚拟时钟驱动（确定性，无真实定时器）。

import { localClock } from './clock.mjs'

const LIVE_ZERO = 4

export class Field {
  constructor(site, devices) {
    this.site = site
    this.devices = Object.fromEntries(devices.map(d => [d.name, d]))
    this.t = 0
    this.groups = JSON.parse(JSON.stringify(site.groups))
    // open：g1 暂时分段，各通道独立参考；joined：1、2 共参考，可做交叉激励
    this.topology = 'joined'
    this.channels = new Map([
      // ch1 现场高阻间歇线路：静止微漏电（钳表 0..1mA 低输入），带量后仍无持续回路（开路）
      [1, { boardId: 'A', group: 'g1', fault: 'openLine', switchClosed: 1, probe: null }],
      // ch2 板卡 A 参考端元件漂移：线路电流正常，参考窗被拉离已知参考
      [2, { boardId: 'A', group: 'g1', fault: 'boardDrift', switchClosed: 1, probe: null }],
      [3, { boardId: 'C', group: 'isolated', fault: null, switchClosed: 1, probe: null }],
    ])
    this.wiringHistory = []
    this.plans = new Map()
    this.clients = null
  }

  attach(clients) {
    this.clients = clients
  }

  groupOf(channel) {
    return this.channels.get(channel).group
  }

  peers(channel) {
    const g = this.groupOf(channel)
    return this.groups[g]
  }

  recordWiring(reason) {
    this.wiringHistory.push({
      at: this.t, topology: this.topology,
      switches: Object.fromEntries([...this.channels].map(([c, s]) => [c, s.switchClosed])),
      reason,
    })
  }

  // 采样当时的接线快照（迟来读数按它解释）
  wiringAt(reference) {
    let current = { at: 0, topology: this.topology, switches: {}, reason: '初始共参考' }
    for (const w of this.wiringHistory) if (w.at <= reference) current = w
    const activeProbe = [...this.plans.values()].find(p =>
      reference >= p.plannedAt && reference <= p.windowEnd &&
      this.peers(p.channel).length && p.channels.some(c => this.channels.get(c).probe?.activeAt != null))
    return { ...current, probeActive: Boolean(activeProbe) }
  }

  async splitReference(reason = '公共参考分段') {
    this.topology = 'open'
    this.recordWiring(reason)
  }

  async joinReference(reason = '公共参考重新接续') {
    this.topology = 'joined'
    this.recordWiring(reason)
  }

  // 换板：把某通道接到另一块板卡上。板卡级故障（参考端漂移）随板卡移动，
  // 现场级故障（开路/高阻）留在原通道——这正是交叉激励能辨出故障元件的原理。
  async swapBoard(channel, boardId) {
    const state = this.channels.get(channel)
    const old = state.boardId
    const boardFaults = new Set(['boardDrift'])
    const carried = boardFaults.has(state.fault) ? state.fault : null
    state.fault = carried ? null : state.fault
    state.boardId = boardId
    if (carried) state.fault = carried
    this.recordWiring(`通道${channel}由板卡${old}换接${boardId}${carried ? '，板卡故障随板迁移' : ''}`)
    return { channel, from: old, to: boardId, carried }
  }

  // 探测计划写入板卡（计划已写入但尚未真实释放）
  async writeProbePlan(channel) {
    const state = this.channels.get(channel)
    const { testSeconds, releaseMaxSeconds } = this.site.electrical
    const plan = {
      id: `probe-ch${channel}@${this.t}`,
      channel,
      channels: this.peers(channel),
      plannedAt: this.t,
      windowEnd: this.t + testSeconds,
      releaseDeadline: this.t + releaseMaxSeconds,
      releasedAt: null,
      activeAt: null,
    }
    state.switchClosed = 0
    this.plans.set(plan.id, plan)
    this.recordWiring(`通道${channel}短探测计划写入，开关断开待释放`)
    await this.pushCard(channel)
    await this.pushNew(channel)
    return plan
  }

  // 真实释放：板卡开关闭合、激励号生效，现场开始带量
  async release(planId) {
    const plan = this.plans.get(planId)
    if (!plan) throw new Error('未知探测计划')
    if (this.t > plan.releaseDeadline) {
      plan.expired = true
      this.recordWiring(`计划${planId}超过释放上限仍未释放`)
      return plan
    }
    plan.releasedAt = this.t
    plan.activeAt = this.t
    for (const c of plan.channels) this.channels.get(c).probe = plan
    this.channels.get(plan.channel).switchClosed = 1
    this.recordWiring(`计划${planId}真实释放，回路带量`)
    await this.pushCard(plan.channel)
    await this.pushNew(plan.channel)
    return plan
  }

  tick(t) {
    this.t = t
    for (const plan of this.plans.values()) {
      if (t > plan.windowEnd && plan.activeAt != null) {
        for (const c of plan.channels) {
          const st = this.channels.get(c)
          if (st.probe === plan) st.probe = null
        }
        plan.activeAt = null
        this.recordWiring(`计划${plan.id}窗口结束，激励撤除`)
      }
    }
  }

  // ---- 各设备在当前 t 的真值读数 ----
  channelLoop(channel) {
    const st = this.channels.get(channel)
    const energized = st.probe?.activeAt != null && this.t <= st.probe.windowEnd
    if (st.fault === 'openLine') {
      // 静止时仅有 0..1mA 漏电（低于活零点 => 低输入）；9mA 带量下回路仍断开 => 钳表见零 => 开路
      return energized
        ? { energized, ma: this.site.electrical.probeMa, lo: 0, hi: 0, code: 0, refLo: 0, refHi: 0 }
        : { energized, ma: 0, lo: 0, hi: 1, code: 0, refLo: 0, refHi: 0 }
    }
    const ma = energized ? this.site.electrical.probeMa : LIVE_ZERO
    const drift = st.fault === 'boardDrift'
    // 漂移板卡在共参考/带量时把参考窗拉离已知参考
    const refLo = drift ? 21 + (energized ? 2 : 0) : this.site.knownReferences[0]
    const refHi = drift ? 28 + (energized ? 2 : 0) : this.site.knownReferences[1]
    return {
      energized, ma,
      lo: drift ? ma - 1 : ma,
      hi: drift ? ma + 1 : ma,
      code: drift ? 3 : 26,
      refLo, refHi,
    }
  }

  observe() {
    const out = {}
    for (const channel of this.channels.keys()) {
      const st = this.channels.get(channel)
      const loop = this.channelLoop(channel)
      out[channel] = {
        card: [channel, st.group === 'g1' && this.topology === 'joined' ? 1 : 0,
          loop.code, st.switchClosed, st.probe?.activeAt != null ? 71 : 0],
        new: [channel, loop.ma, loop.refLo, loop.refHi, st.probe?.activeAt != null ? 71 : 70],
        clamp: [channel, loop.lo, loop.hi, 10 + channel],
        loop,
      }
    }
    return out
  }

  async pushCard(channel) {
    if (!this.clients) return
    const dev = this.devices.card
    const values = this.observe()[channel].card
    await this.clients.card.config(localClock(this.t, dev.offset), values)
  }

  async pushNew(channel) {
    if (!this.clients) return
    const dev = this.devices.new
    const values = this.observe()[channel].new
    await this.clients.new.config(localClock(this.t, dev.offset), values)
  }

  // 每个场景节拍：把钳表真值作为独立观测端 sample 推进只读钳表设备
  async syncClamp() {
    if (!this.clients) return
    const dev = this.devices.clamp
    for (const channel of this.channels.keys()) {
      await this.clients.clamp.sample(localClock(this.t, dev.offset), this.observe()[channel].clamp)
    }
  }
}
