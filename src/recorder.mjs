// 用户侧记录器适配。实收类型：
//   1 LIVE 现场原始有效段
//   2 SUBSTITUTE 独立替代记录端有效段（受替代量程约束）
//   0 GAP 留缺——无插值、无冒充，明确告诉记录方这段没有可用真值

import { localClock } from './clock.mjs'

export const RECEIVED = Object.freeze({ GAP: 0, LIVE: 1, SUBSTITUTE: 2 })

export class RecorderAdapter {
  constructor(client, device, journal) {
    this.client = client
    this.device = device
    this.journal = journal
  }

  async post(order, channel, lo, hi, type, reason) {
    const values = [channel, order.number, lo, hi, type]
    const reply = await this.client.config(localClock(order.at, this.device.offset), values)
    this.journal.append('deliver', {
      at: order.at, order: order.id, channel, lo, hi,
      receiptType: Object.keys(RECEIVED).find(k => RECEIVED[k] === type),
      reason: reason ?? null, deviceStatus: reply.status,
    })
    return reply
  }

  // 按 coverage 逐段交付；缺口段以 GAP 显式留缺。
  async deliverOrder(order, channel, coverage) {
    const receipts = []
    for (const seg of coverage.delivered) {
      receipts.push(await this.post(
        order, channel, seg.lo, seg.hi,
        seg.kind === 'substitute' ? RECEIVED.SUBSTITUTE : RECEIVED.LIVE))
    }
    for (const gap of coverage.gaps) {
      receipts.push(await this.post(order, channel, gap.lo, gap.hi, RECEIVED.GAP, gap.reason))
    }
    return receipts
  }

  async readLast() {
    return this.client.read()
  }
}
