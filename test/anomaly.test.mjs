import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  VERDICT, classifyCardOnly, classifyClamp, classifyReferenceResponse,
  classifyBaseline, classifyProbe, locateCrossFault,
} from '../src/anomaly.mjs'

test('旧箱零码在无独立见证时为无法区分，非零码为正常', () => {
  assert.equal(classifyCardOnly({ code: 0 }).verdict, VERDICT.INDETERMINATE)
  assert.equal(classifyCardOnly({ code: 12 }).verdict, VERDICT.NORMAL)
})

test('独立钳表区分开路与真实零输出', () => {
  assert.equal(classifyClamp({ lo: 0, hi: 0 }).verdict, VERDICT.OPEN)
  assert.equal(classifyClamp({ lo: 0, hi: 1 }).verdict, VERDICT.LOW_INPUT)
  assert.equal(classifyClamp({ lo: 4, hi: 5 }).verdict, VERDICT.NORMAL)
})

test('基线：零码歧义由钳表裁决为开路或低输入', () => {
  assert.equal(classifyBaseline({
    card: { code: 0 }, clamp: { lo: 0, hi: 0 },
  }).verdict, VERDICT.OPEN)
  assert.equal(classifyBaseline({
    card: { code: 0 }, clamp: { lo: 0, hi: 1 },
  }).verdict, VERDICT.LOW_INPUT)
  // 板上零码但钳表见活零电流 => 仍无法区分，需带量检查
  assert.equal(classifyBaseline({
    card: { code: 0 }, clamp: { lo: 4, hi: 4 },
  }).verdict, VERDICT.INDETERMINATE)
})

test('新箱参考窗与已知参考不相交即参考端漂移', () => {
  const known = [11, 12]
  assert.equal(classifyReferenceResponse({ refLo: 23, refHi: 30 }, known).verdict, VERDICT.REFERENCE_DRIFT)
  assert.equal(classifyReferenceResponse({ refLo: 10, refHi: 12 }, known).verdict, VERDICT.NORMAL)
})

test('探测未真实释放 => 无法区分且标记 released=false', () => {
  const r = classifyProbe({ reading: { ma: 0, refLo: 0, refHi: 2 }, clamp: { lo: 0, hi: 0 },
    knownReferences: [11, 12], probeMa: 9 })
  assert.equal(r.verdict, VERDICT.INDETERMINATE)
  assert.equal(r.released, false)
})

test('已加激励而钳表见零 => 开路在现场侧；漂移随参考窗报出', () => {
  const open = classifyProbe({ reading: { ma: 9, refLo: 0, refHi: 0 }, clamp: { lo: 0, hi: 0 },
    knownReferences: [11, 12], probeMa: 9 })
  assert.equal(open.verdict, VERDICT.OPEN)
  const drift = classifyProbe({ reading: { ma: 9, refLo: 21, refHi: 30 }, clamp: { lo: 8, hi: 10 },
    knownReferences: [11, 12], probeMa: 9 })
  assert.equal(drift.verdict, VERDICT.REFERENCE_DRIFT)
})

test('交叉激励：漂移随原板卡，开路留在现场通道', () => {
  const located = locateCrossFault({
    1: { boardId: 'B', fromBoard: 'A', probe: { verdict: VERDICT.OPEN } },
    2: { boardId: 'C', fromBoard: 'A', probe: { verdict: VERDICT.REFERENCE_DRIFT } },
  })
  assert.equal(located[1].faultyElement, 'field:1')
  assert.equal(located[2].faultyElement, 'board:A')
})
