import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile, rm } from 'node:fs/promises'
import { runShift } from '../src/runner.mjs'
import { VERDICT } from '../src/anomaly.mjs'
import { RECEIVED } from '../src/recorder.mjs'

const journalPath = join(tmpdir(), `bench-e2e-${process.pid}.jsonl`)

test('完整班次：四类归因、留缺交付、交叉定位与掉线重起', { timeout: 30000 }, async () => {
  const r = await runShift({ journalPath, crashDemo: true })
  try {
    // 1) 四类归因在班次中都实际出现
    assert.equal(r.baselines[1].verdict, VERDICT.LOW_INPUT)
    assert.equal(r.probe1.verdict, VERDICT.OPEN)
    assert.equal(r.staleVerdict.verdict, VERDICT.INDETERMINATE)
    assert.equal(r.staleVerdict.released, false)
    assert.equal(r.located[2].verdict, VERDICT.REFERENCE_DRIFT)
    assert.equal(r.located[2].faultyElement, 'board:A')
    assert.equal(r.located[1].faultyElement, 'field:1')

    // 2) 无实时切换：污染窗口留缺，最大间断越限被标出
    assert.ok(r.noFailover.coverage.gaps.length >= 1)
    assert.equal(r.noFailover.withinLimit, false)

    // 3) 实时替代：替代段只覆盖量程 0..60，61..79 显式留缺，无插值
    const sub = r.withFailover.coverage.delivered.filter(s => s.kind === 'substitute')
    assert.ok(sub.every(s => s.hi <= 60))
    assert.deepEqual(r.withFailover.coverage.gaps, [
      { lo: 61, hi: 79, reason: '替代记录端量程上界之外（现场真值超量程）' },
    ])
    // 唯一缺口为超程留缺 19 秒，但实时切换路径下工程间断仅来自探测窗口且已被替代端兑现
    assert.equal(r.withFailover.withinLimit, true)

    // 4) 可换板端口：板卡漂移端口可换，现场开路端口不可换
    const ports = Object.fromEntries(r.report.ports.map(p => [p.channel, p]))
    assert.equal(ports[2].swappable, true)
    assert.equal(ports[1].swappable, false)
    assert.match(r.report.nextConnection.preferred, /独立替代记录端/)

    // 5) 记录器设备确实收到 GAP 留缺件（实收类型 0），超程段不是插值
    const journalLines = (await readFile(journalPath, 'utf8')).trim().split('\n').map(JSON.parse)
    const delivers = journalLines.filter(e => e.type === 'deliver')
    const gapReceipt = delivers.find(d => d.lo === 61 && d.hi === 79)
    assert.equal(gapReceipt.type, 'deliver')
    assert.equal(gapReceipt.reason.includes('超量程'), true)
    assert.equal(gapReceipt.deviceStatus, 'ok')

    // 6) 掉线重起：无释放证据的窗口被复查扣留，不会再次交给用户
    assert.ok(r.recovery.blocked.length >= 1)
    assert.ok(r.recovery.blocked.every(b => b.lo <= b.hi))
    const rechecks = journalLines.filter(e => e.type === 'recheck')
    assert.ok(rechecks.some(e => e.action === 'hold'))
  } finally {
    await rm(journalPath, { force: true })
  }
})

test('隔离组 ch3 在 g1 全部分段/探测期间保持健康且未被污染', { timeout: 30000 }, async () => {
  const path = join(tmpdir(), `bench-e2e-iso-${process.pid}.jsonl`)
  try {
    const r = await runShift({ journalPath: path, crashDemo: false })
    const ch3 = r.report.ports.find(p => p.channel === 3)
    assert.equal(ch3.group, 'isolated')
    assert.equal(ch3.latestVerdict, VERDICT.NORMAL)
    const journalLines = (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse)
    const split = journalLines.find(e => e.type === 'wiring' && e.action === 'split')
    assert.deepEqual(split.isolatedKeptSampling, [3])
  } finally {
    await rm(path, { force: true })
  }
})
