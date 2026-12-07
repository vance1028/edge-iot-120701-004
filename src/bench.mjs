// 检修台编排：从新端口到板卡操作、异常归因、向记录器交付或留缺、重新接续。
// 所有动作都走 Journal 留痕；场景时间由 Runner 的虚拟时钟注入，本类不使用真实定时器。

import { VERDICT, classifyBaseline, classifyProbe, locateCrossFault, LIVE_ZERO_MA } from './anomaly.mjs'
import {
  deliverCoverage, gapWithinLimit, interpretLateReading, dedupe, isolatedChannels,
} from './window.mjs'
import { referenceAt } from './clock.mjs'

export class Bench {
  constructor({ field, clients, recorder, journal, site }) {
    this.field = field
    this.clients = clients
    this.recorder = recorder
    this.journal = journal
    this.site = site
    this.verdicts = new Map()
  }

  // 1) 班次来件核对：去重（relay 转来同序件只作旁证）、时钟换算
  ingest(events) {
    const { unique, duplicates } = dedupe(events)
    const offsets = Object.fromEntries(Object.entries(this.clients).map(([k, c]) => [k, c.device]))
    const reconciled = unique.map(event => {
      const dev = offsets[event.device]
      return {
        ...event,
        referenceFromClock: referenceAt(event.clock, dev.offset, event.reference),
        skew: event.reference - referenceAt(event.clock, dev.offset, event.reference),
        withinTolerance: Math.abs(
          event.reference - referenceAt(event.clock, dev.offset, event.reference)) <= dev.maxErrorSeconds,
      }
    })
    this.journal.append('ingest', { at: 0, kept: unique.length, duplicates: duplicates.length })
    return { reconciled, duplicates }
  }

  // 2) 基线读端口：旧箱零码由独立钳表裁决
  async inspectBaseline(channel) {
    const observed = this.field.observe()[channel]
    const card = { channel, refState: observed.card[1], code: observed.card[2] }
    const clamp = { lo: observed.clamp[1], hi: observed.clamp[2] }
    const result = classifyBaseline({ card, clamp, liveZeroMa: LIVE_ZERO_MA })
    this.journal.append('verdict', {
      at: this.field.t, channel, phase: 'baseline', ...result,
      evidence: { card, clamp },
    })
    this.verdicts.set(channel, result)
    return result
  }

  // 3) 公共参考分段：无需共参考的测点（隔离组）继续兑现，仅疑似断路的一半带量检查
  async splitForRepair(suspects) {
    await this.field.splitReference()
    this.journal.append('wiring', {
      at: this.field.t, action: 'split',
      isolatedKeptSampling: isolatedChannels(suspects[0], this.site.groups),
      energizedHalf: suspects,
    })
  }

  // 4) 写入短探测计划。计划已写入板卡但未真实释放期间，受影响样本一律污染。
  async planProbe(channel) {
    const plan = await this.field.writeProbePlan(channel)
    this.journal.append('probe-planned', {
      at: this.field.t, planId: plan.id, channel,
      channels: plan.channels, plannedAt: plan.plannedAt,
      windowEnd: plan.windowEnd, releaseDeadline: plan.releaseDeadline,
    })
    return plan
  }

  // 5) 真实释放并取证。未在释放上限内见到激励 => INDETERMINATE，窗口样本留缺。
  async releaseAndRead(plan) {
    const released = await this.field.release(plan.id)
    if (released.expired) {
      this.journal.append('probe-expired', { at: this.field.t, planId: plan.id })
      const result = {
        verdict: VERDICT.INDETERMINATE, released: false,
        reason: '计划写入后未在释放上限内真实释放，受影响样本不可作常态',
      }
      this.journal.append('verdict', { at: this.field.t, channel: plan.channel, phase: 'probe', ...result })
      this.verdicts.set(plan.channel, result)
      return result
    }
    this.journal.append('probe-released', {
      at: this.field.t, planId: plan.id, releasedAt: released.releasedAt,
      channels: plan.channels,
    })
    return this.readProbe(plan.channel)
  }

  async readProbe(channel) {
    const observed = this.field.observe()[channel]
    const reading = { ma: observed.new[1], refLo: observed.new[2], refHi: observed.new[3] }
    const clamp = { lo: observed.clamp[1], hi: observed.clamp[2] }
    const result = classifyProbe({
      reading, clamp, knownReferences: this.site.knownReferences,
      probeMa: this.site.electrical.probeMa,
    })
    this.journal.append('verdict', {
      at: this.field.t, channel, phase: 'probe', ...result,
      evidence: { reading, clamp },
    })
    this.verdicts.set(channel, result)
    return result
  }

  // 6) 重新接续 + 交叉激励：换板后对两个通道分别带量，辨出故障元件
  async crossExcitation(mapping) {
    await this.field.joinReference()
    this.journal.append('wiring', { at: this.field.t, action: 'join', reason: '交叉激励前重新共参考' })
    const crossed = {}
    for (const [channel, boardId] of Object.entries(mapping)) {
      const before = this.field.channels.get(Number(channel)).boardId
      const swap = await this.field.swapBoard(Number(channel), boardId)
      this.journal.append('board-swap', { at: this.field.t, ...swap })
      const plan = await this.planProbe(Number(channel))
      await this.field.release(plan.id)
      this.journal.append('probe-released', {
        at: this.field.t, planId: plan.id, releasedAt: this.field.t, channels: plan.channels,
      })
      crossed[channel] = { boardId, fromBoard: before, probe: await this.readProbe(Number(channel)) }
    }
    const located = locateCrossFault(crossed)
    for (const [channel, loc] of Object.entries(located)) {
      this.journal.append('verdict', { at: this.field.t, channel: Number(channel), phase: 'cross', ...loc })
    }
    return located
  }

  // 7) 记录器交付：根据能否实时转独立记录端，决定污染窗口是留缺还是替代覆盖
  async deliverObservation(order, { plans, failoverAt }) {
    const [wLo, wHi] = this.site.observation.window
    const tainted = []
    for (const plan of plans) {
      // 同参考端牵动：计划影响的任一通道命中观测通道，且窗口与观测窗相交即污染
      const hits = plan.channels.includes(order.channel)
      const lo = Math.max(plan.plannedAt, wLo)
      const hi = Math.min(plan.windowEnd, order.through ?? wHi)
      if (hits && lo <= hi) {
        tainted.push({ lo, hi, reason: `探测计划${plan.id}影响窗口，样本不可作常态` })
      }
    }
    const coverage = deliverCoverage({
      window: this.site.observation.window,
      tainted,
      substituteRange: this.site.observation.substituteRange,
      failoverAt,
    })
    // maxGapSeconds 约束的是工程连续性缺口（探测/切换造成的间断）；
    // 替代记录端量程之外的超程留缺是覆盖能力边界，单独报告而不冒充满足间断指标。
    const continuityGaps = coverage.gaps.filter(g => !g.reason.includes('量程'))
    const within = gapWithinLimit(continuityGaps, this.site.observation.maxGapSeconds)
    await this.recorder.deliverOrder(order, order.channel, coverage)
    this.journal.append('gap-check', {
      at: this.field.t, order: order.id,
      maxGap: continuityGaps.reduce((m, g) => Math.max(m, g.hi - g.lo + 1), 0),
      uncovered: coverage.gaps.filter(g => g.reason.includes('量程')).map(g => ({ lo: g.lo, hi: g.hi })),
      limit: this.site.observation.maxGapSeconds, withinLimit: within,
    })
    return { coverage, withinLimit: within }
  }

  // 8) 迟来读数：按采样当时接线解释
  interpretLate(event) {
    const annotated = interpretLateReading(event, ref => this.field.wiringAt(ref))
    this.journal.append('late-reading', {
      at: this.field.t, device: event.device, reference: event.reference,
      received: event.received, note: annotated.interpretation.note,
      probeActive: annotated.interpretation.atSample.probeActive,
    })
    return annotated
  }

  // 9) 台架短时掉线后重起：回放日志，复查仍可能带电的窗口，避免再次误交
  reattach(nowReference) {
    const state = this.journal.replay()
    const recheck = this.journal.recheckablePlans(nowReference)
    const blocked = []
    for (const plan of recheck) {
      // 无释放证据的窗口：其中样本一律不得再交给记录方；仍在窗口内的先按可能带电扣留
      blocked.push({
        planId: plan.planId, channel: plan.channel,
        lo: plan.plannedAt, hi: plan.windowEnd, stillActive: plan.stillActive,
      })
      this.journal.append('recheck', {
        at: nowReference, planId: plan.planId, action: 'hold',
        stillActive: plan.stillActive,
        reason: plan.stillActive
          ? '掉线时探测窗口仍在进行，缺少真实释放证据，先按可能带电扣留'
          : '掉线前写入的探测缺少真实释放证据，窗口保持留缺',
      })
    }
    return { replayed: state, blocked }
  }

  // 给班长的结论：哪些端口能换板、下一次观测走哪条连接
  shiftReport(orders) {
    const ports = []
    for (const [channel, verdict] of this.verdicts) {
      const st = this.field.channels.get(Number(channel))
      ports.push({
        channel: Number(channel), boardId: st.boardId, group: st.group,
        fault: st.fault, latestVerdict: verdict.verdict, reason: verdict.reason,
        swappable: verdict.verdict === VERDICT.REFERENCE_DRIFT ||
          (verdict.faultyElement != null && verdict.faultyElement.startsWith('board:')),
      })
    }
    return {
      generatedAt: this.field.t,
      ports,
      observation: this.site.observation,
      nextConnection: this.nextConnection(orders),
    }
  }

  nextConnection(orders) {
    const next = orders.find(o => o.id === 'next-view')
    if (!next) return null
    const ch1 = this.verdicts.get(1)
    // 现场线路开路未修复前：ch1 走独立替代记录端，仅替代量程内有真值，其余显式留缺
    return {
      order: next.id,
      channel: next.channel,
      preferred: ch1 && ch1.verdict === VERDICT.OPEN
        ? '独立替代记录端（量程 0..60，超程段留缺，禁止插值）'
        : '主记录器现场直采',
      isolatedChannel: 3,
      note: '隔离组 ch3 全程不受 g1 探测牵动，维持原连接连续采样',
    }
  }
}
