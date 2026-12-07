// 异常归因。结论只有四类可交付结论外加无法区分：
// OPEN 开路、LOW_INPUT 低输入、REFERENCE_DRIFT 参考端漂移、NORMAL 正常、
// INDETERMINATE 还无法区分（旧箱零码歧义、探测未真实释放等都落这里）。

export const VERDICT = Object.freeze({
  OPEN: 'OPEN',
  LOW_INPUT: 'LOW_INPUT',
  REFERENCE_DRIFT: 'REFERENCE_DRIFT',
  NORMAL: 'NORMAL',
  INDETERMINATE: 'INDETERMINATE',
})

// 4-20mA 回路：4mA 为活零点，低于活零点即低输入；整段取样上界仍为零才是开路。
export const LIVE_ZERO_MA = 4

// 旧箱只有切换位与板上量化值：坏线与真实零输出同为零码，单独看无法区分。
export function classifyCardOnly(card) {
  if (card.code === 0) {
    return {
      verdict: VERDICT.INDETERMINATE,
      reason: '板上量化值为零，开路与变送器真实零输出同数，旧箱无独立见证',
    }
  }
  return { verdict: VERDICT.NORMAL, reason: '板上量化值非零' }
}

// 独立环路钳表是不共参考的第三方见证。
export function classifyClamp(clamp, liveZeroMa = LIVE_ZERO_MA) {
  if (clamp.hi <= 0) {
    return { verdict: VERDICT.OPEN, reason: '钳表整段取样电流上界为零，回路无电流' }
  }
  if (clamp.hi < liveZeroMa) {
    return { verdict: VERDICT.LOW_INPUT, reason: `电流上界 ${clamp.hi}mA 低于活零点 ${liveZeroMa}mA` }
  }
  return { verdict: VERDICT.NORMAL, reason: `回路电流 ${clamp.lo}..${clamp.hi}mA 处于活零点之上` }
}

// 新箱参考端响应窗与已知参考区间 [knownLo, knownHi] 比对。
export function classifyReferenceResponse(reading, knownReferences) {
  const [knownLo, knownHi] = knownReferences
  const intersects = reading.refHi >= knownLo && reading.refLo <= knownHi
  if (!intersects) {
    return {
      verdict: VERDICT.REFERENCE_DRIFT,
      reason: `参考端响应窗 ${reading.refLo}..${reading.refHi} 与已知参考 ${knownLo}..${knownHi} 不相交`,
    }
  }
  return { verdict: VERDICT.NORMAL, reason: '参考端响应窗覆盖已知参考' }
}

// 基线归因：旧箱读数 + 独立钳表。
export function classifyBaseline({ card, clamp, liveZeroMa = LIVE_ZERO_MA }) {
  const cardOnly = classifyCardOnly(card)
  if (!clamp) return cardOnly
  const clampVerdict = classifyClamp(clamp, liveZeroMa)
  if (card.code !== 0) {
    // 板上有数时以钳表是否达标为准，但板码与钳表冲突时不下硬结论。
    return clampVerdict.verdict === VERDICT.NORMAL
      ? clampVerdict
      : { ...clampVerdict, reason: clampVerdict.reason + '；板上仍有量化值，按钳表保守归类' }
  }
  // 零码歧义由独立钳表裁决。
  if (clampVerdict.verdict === VERDICT.OPEN) return clampVerdict
  if (clampVerdict.verdict === VERDICT.LOW_INPUT) return clampVerdict
  return {
    verdict: VERDICT.INDETERMINATE,
    reason: '板上零码但钳表见活零电流，零输出与软故障仍需带量检查',
  }
}

// 带量探测归因：新箱激励/参考窗 + 钳表。
// probeMa 为场地规定的短探测激励；激励为零说明计划虽写入板卡但未真实释放。
export function classifyProbe({ reading, clamp, knownReferences, probeMa }) {
  if (!reading || reading.ma === 0) {
    return {
      verdict: VERDICT.INDETERMINATE,
      released: false,
      reason: '未见回路激励毫安，探测计划可能尚未真实释放，窗口内样本不得按常态交付',
    }
  }
  const energized = reading.ma >= probeMa
  const clampVerdict = clamp ? classifyClamp(clamp) : null
  if (clampVerdict && clampVerdict.verdict === VERDICT.OPEN) {
    return {
      verdict: VERDICT.OPEN,
      released: energized,
      reason: `已加 ${reading.ma}mA 探测激励而钳表仍见零电流，故障在现场线路侧`,
    }
  }
  const drift = classifyReferenceResponse(reading, knownReferences)
  if (drift.verdict === VERDICT.REFERENCE_DRIFT) {
    return { verdict: VERDICT.REFERENCE_DRIFT, released: energized, reason: drift.reason }
  }
  if (clampVerdict && clampVerdict.verdict === VERDICT.LOW_INPUT) {
    return { verdict: VERDICT.LOW_INPUT, released: energized, reason: clampVerdict.reason }
  }
  return {
    verdict: VERDICT.NORMAL,
    released: energized,
    reason: '激励已真实释放，参考端与回路电流均达标',
  }
}

// 交叉激励定位：接线互换后，故障跟着板卡走还是跟着现场通道走。
// crossed[channel] = { boardId（换接后板卡）, fromBoard（原板卡）, probe: classifyProbe 结果 }
export function locateCrossFault(crossed) {
  const result = {}
  for (const [channel, entry] of Object.entries(crossed)) {
    const v = entry.probe.verdict
    if (v === VERDICT.REFERENCE_DRIFT) {
      result[channel] = { faultyElement: `board:${entry.fromBoard}`, verdict: v, reason: `漂移随原板卡 ${entry.fromBoard} 移动，板卡参考端元件故障` }
    } else if (v === VERDICT.OPEN) {
      result[channel] = { faultyElement: `field:${channel}`, verdict: v, reason: '换板后该通道仍无电流，故障在现场线路/变送器' }
    } else if (v === VERDICT.LOW_INPUT) {
      result[channel] = { faultyElement: `field:${channel}`, verdict: v, reason: '换板后仍为低输入，现场侧供电或线阻异常' }
    } else {
      result[channel] = { faultyElement: null, verdict: VERDICT.INDETERMINATE, reason: '交叉激励证据不足，保持无法区分' }
    }
  }
  return result
}
