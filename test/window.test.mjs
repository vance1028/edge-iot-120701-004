import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  deliverCoverage, isTainted, affectedChannels, isolatedChannels,
  interpretLateReading, dedupe, maxGapLength,
} from '../src/window.mjs'

const groups = { g1: [1, 2], isolated: [3] }

test('同参考端通道被探测牵动，物理隔离组继续采样', () => {
  assert.deepEqual(affectedChannels(1, groups).sort(), [1, 2])
  assert.deepEqual(isolatedChannels(1, groups), [3])
})

test('未释放计划窗口内样本被污染，窗口外不受影响', () => {
  const plans = [{ id: 'p1', plannedAt: 40, windowEnd: 51, releasedAt: null, channels: [1, 2] }]
  assert.equal(isTainted(1, 45, plans), true)
  assert.equal(isTainted(1, 52, plans), false)
})

test('无法实时切换时污染窗口整体留缺，且间断越限可被检出', () => {
  const cov = deliverCoverage({
    window: [17, 79],
    tainted: [{ lo: 40, hi: 51, reason: 'x' }, { lo: 43, hi: 54, reason: 'y' }],
    substituteRange: [0, 60],
    failoverAt: null,
  })
  assert.ok(cov.delivered.every(s => s.hi < 40 || s.lo > 54))
  // 合并后污染窗口 40..51 共 12 秒，超过工程允许的 10 秒最大间断
  assert.equal(maxGapLength(cov.gaps), 12)
})

test('实时切换至替代端：受其量程约束，超程段显式留缺且无插值', () => {
  const cov = deliverCoverage({
    window: [17, 79],
    tainted: [{ lo: 40, hi: 51, reason: 'x' }],
    substituteRange: [0, 60],
    failoverAt: 40,
  })
  assert.deepEqual(cov.delivered, [
    { lo: 17, hi: 39, kind: 'live' },
    { lo: 40, hi: 60, kind: 'substitute' },
  ])
  assert.deepEqual(cov.gaps, [{ lo: 61, hi: 79, reason: '替代记录端量程上界之外（现场真值超量程）' }])
})

test('迟来读数按采样当时接线解释，而非到达时刻', () => {
  const event = { reference: 45, received: 74, device: 'recorder' }
  const annotated = interpretLateReading(event, ref => ({
    topology: 'open', probeActive: ref >= 40 && ref <= 51, switches: {},
  }))
  assert.match(annotated.interpretation.note, /带量探测态/)
  const early = interpretLateReading({ reference: 20, received: 74 }, () => ({
    topology: 'joined', probeActive: false, switches: {},
  }))
  assert.match(early.interpretation.note, /无探测激励/)
})

test('relay 转来的同序重复件去重，首件为准', () => {
  const { unique, duplicates } = dedupe([
    { device: 'recorder', boot: 1, sequence: 1, values: [1] },
    { device: 'recorder', boot: 1, sequence: 2, values: [2] },
    { device: 'recorder', boot: 1, sequence: 1, values: [1], relay: 'backhaul' },
  ])
  assert.equal(unique.length, 2)
  assert.equal(duplicates.length, 1)
  assert.equal(duplicates[0].relay, 'backhaul')
})
