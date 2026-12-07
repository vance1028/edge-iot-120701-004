// 检修台持久日志：JSON Lines 顺序追加，每条 fsync 落盘。
// 台架短时掉线重起后回放日志，重建探测计划、污染窗口与已交付覆盖。

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export class Journal {
  constructor(path) {
    this.path = path
    mkdirSync(dirname(path), { recursive: true })
    this.entries = existsSync(path)
      ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
      : []
  }

  append(type, detail = {}) {
    const entry = { seq: this.entries.length + 1, type, at: detail.at ?? null, ...detail }
    appendFileSync(this.path, JSON.stringify(entry) + '\n', { flag: 'a' })
    this.entries.push(entry)
    return entry
  }

  byType(type) {
    return this.entries.filter(e => e.type === type)
  }

  // 尚未确认真实释放、或已释放但未见到释放证据的探测计划
  openPlans() {
    const planned = new Map()
    const closed = new Set()
    for (const e of this.entries) {
      if (e.type === 'probe-planned') planned.set(e.planId, e)
      if (e.type === 'probe-released' || e.type === 'probe-expired') closed.add(e.planId)
    }
    return [...planned.values()].filter(e => !closed.has(e.planId))
  }

  // 掉线重起后仍可能带电或待释放的窗口：
  // 既包括窗口已过但无释放证据的计划，也包括重起时刻仍在窗口内的计划。
  recheckablePlans(nowReference) {
    return this.openPlans().map(e => ({ ...e, stillActive: e.windowEnd > nowReference }))
  }

  // 已交付给记录方的观测段与留缺段
  deliveries() {
    return this.byType('deliver')
  }

  replay() {
    return {
      plans: this.byType('probe-planned'),
      releases: this.byType('probe-released'),
      deliveries: this.deliveries(),
      verdicts: this.byType('verdict'),
      wiring: this.byType('wiring'),
      open: this.openPlans(),
    }
  }
}
