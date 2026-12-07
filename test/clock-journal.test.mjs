import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { localClock, referenceAt, skew, wrappedDelta, MOD } from '../src/clock.mjs'
import { Journal } from '../src/journal.mjs'

test('设备时钟按偏移换算并支持 16 位回绕', () => {
  assert.equal(localClock(7, 65524), 65531) // workday 第一条 card 事件
  assert.equal(referenceAt(65531, 65524, 7), 7)
  assert.equal(referenceAt(0, 65524, 20), 12)
  assert.equal(wrappedDelta(0, 65535), 1)
  assert.equal(wrappedDelta(65535, 0), -1)
})

test('时钟偏移在场地误差内放行，超差标记', () => {
  assert.equal(skew(7, 65531, 65524, 1).withinTolerance, true)
  const bad = skew(7, (65531 + 3) % MOD, 65524, 1)
  assert.equal(bad.delta, -3)
  assert.equal(bad.withinTolerance, false)
})

test('日志逐条落盘，重起后回放并扣留无释放证据的计划', () => {
  const path = join(tmpdir(), `bench-journal-${process.pid}-${Date.now()}.jsonl`)
  try {
    const j1 = new Journal(path)
    j1.append('probe-planned', { planId: 'p1', at: 40, plannedAt: 40, windowEnd: 51, channels: [1, 2] })
    j1.append('verdict', { at: 41, channel: 1, verdict: 'OPEN' })
    assert.equal(j1.openPlans().length, 1)

    // 模拟台架掉线重起：新 Journal 从同一文件回放
    const j2 = new Journal(path)
    assert.equal(j2.entries.length, 2)
    assert.equal(j2.openPlans().length, 1)
    const blocked = j2.recheckablePlans(63)
    assert.equal(blocked[0].planId, 'p1')

    // 见到真实释放证据后窗口解除扣留
    j2.append('probe-released', { planId: 'p1', at: 41 })
    assert.equal(new Journal(path).openPlans().length, 0)
  } finally {
    rmSync(path, { force: true })
  }
})
