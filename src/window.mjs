// 探测窗口、样本污染标记、记录器交付与覆盖区间。
// 班次时间全部为线性整数秒；区间统一为闭区间 [lo, hi]。

// 已写入板卡但尚未确认真实释放的探测计划，影响窗口内的样本一律不可按常态交付。
export function taintIntervals(plans) {
  return plans
    .filter(p => !p.releasedAt)
    .map(p => ({ lo: p.plannedAt, hi: p.windowEnd, channels: [...p.channels], plan: p.id }))
}

export function intervalsOverlap(a, b) {
  return a.lo <= b.hi && b.lo <= a.hi
}

// 某通道在 reference 时刻采样是否落在受影响窗口（同参考端的牵动也计入）。
export function isTainted(channel, reference, plans) {
  return taintIntervals(plans).some(w =>
    w.channels.includes(channel) && reference >= w.lo && reference <= w.hi)
}

// 受同一参考端牵动：探测通道所在组的其他通道在探测窗口内的读数按探测态解释。
export function affectedChannels(channel, groups) {
  for (const members of Object.values(groups)) {
    if (members.includes(channel)) return [...members]
  }
  return [channel]
}

// 物理隔离的另一组不受牵动。
export function isolatedChannels(channel, groups) {
  const own = new Set(affectedChannels(channel, groups))
  return Object.values(groups).flat().filter(c => !own.has(c))
}

// 从一条覆盖 [lo, hi] 的连续观测中，按污染窗口与替代量程切出真正可交付的覆盖段。
// substituteRange 为独立替代记录端自己的量程；超出部分必须留缺，禁止插值。
// failoverAt === null：无法实时转独立记录端，污染窗口整体成为缺口。
// failoverAt 为时刻：该时刻起实时切至独立记录端，污染窗口由替代段覆盖（受替代量程约束）。
export function deliverCoverage({ window, tainted, substituteRange, failoverAt = null }) {
  const [wLo, wHi] = window
  let segments = [{ lo: wLo, hi: wHi, kind: 'live' }]
  if (failoverAt === null) {
    for (const cut of tainted) {
      segments = segments.flatMap(seg => {
        if (!intervalsOverlap(seg, cut)) return [seg]
        const out = []
        if (seg.lo < cut.lo) out.push({ ...seg, hi: cut.lo - 1 })
        if (seg.hi > cut.hi) out.push({ ...seg, lo: cut.hi + 1 })
        return out
      })
    }
  } else {
    // 实时切换：切换前保留现场段，切换后整体进入替代记录端，探测污染由替代端独立兑现
    segments = [
      { lo: wLo, hi: Math.min(wHi, failoverAt - 1), kind: 'live' },
      { lo: Math.max(wLo, failoverAt), hi: wHi, kind: 'substitute' },
    ].filter(seg => seg.lo <= seg.hi)
  }
  const [rLo, rHi] = substituteRange
  const delivered = []
  const gaps = []
  for (const seg of segments) {
    if (seg.kind === 'substitute') {
      const lo = Math.max(seg.lo, rLo)
      const hi = Math.min(seg.hi, rHi)
      // 替代量程覆盖不到的现场段：显式留缺，不得用插值冒充。
      if (seg.lo < rLo) gaps.push({ lo: seg.lo, hi: Math.min(seg.hi, rLo - 1), reason: '替代记录端量程下界之外' })
      if (seg.hi > rHi) gaps.push({ lo: Math.max(seg.lo, rHi + 1), hi: seg.hi, reason: '替代记录端量程上界之外（现场真值超量程）' })
      if (lo <= hi) delivered.push({ lo, hi, kind: 'substitute' })
    } else {
      delivered.push(seg)
    }
  }
  if (failoverAt === null) {
    for (const t of tainted) gaps.push({ lo: t.lo, hi: t.hi, reason: t.reason ?? '探测窗口内样本不可作常态' })
  }
  return {
    delivered: delivered.sort((a, b) => a.lo - b.lo),
    gaps: gaps.sort((a, b) => a.lo - b.lo),
  }
}

// 工程允许的最大连续间断长度：检查缺口是否越限。
export function maxGapLength(gaps) {
  return gaps.reduce((m, g) => Math.max(m, g.hi - g.lo + 1), 0)
}

export function gapWithinLimit(gaps, maxGapSeconds) {
  return maxGapLength(gaps) <= maxGapSeconds
}

// 迟来读数：按采样当时的接线快照解释，而不是按到达时刻的接线解释。
// wiringAt(reference) 由调用方提供，返回该时刻的接线/激励状态。
export function interpretLateReading(event, wiringAt) {
  const wiring = wiringAt(event.reference)
  return {
    ...event,
    interpretation: {
      atSample: wiring,
      note: wiring.probeActive
        ? '该样本采样于短探测窗口，按带量探测态解释，不能作常态'
        : '采样时无探测激励，按当时参考组接线解释',
    },
  }
}

// 同一 device/boot/sequence 的来件去重：首件为准，relay 转来件只作旁证。
export function dedupe(events) {
  const seen = new Map()
  const duplicates = []
  for (const event of events) {
    const key = [event.device, event.boot, event.sequence].join('/')
    if (seen.has(key)) {
      duplicates.push({ event, kept: seen.get(key), relay: event.relay ?? null })
    } else {
      seen.set(key, event)
    }
  }
  return { unique: [...seen.values()], duplicates }
}
