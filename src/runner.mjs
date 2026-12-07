// 场景运行器：起 4 个真实设备进程（bench/probe.mjs），用虚拟班次时钟驱动完整检修剧本。
// 设备进程是寄存器门面；Field 维护物理真值并通过客户端把真值 config/sample 进设备。

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { readFile, writeFile, rm } from 'node:fs/promises'
import { createClient } from './devices.mjs'
import { Field } from './field.mjs'
import { Bench } from './bench.mjs'
import { Journal } from './journal.mjs'
import { RecorderAdapter } from './recorder.mjs'

export async function startDevices(probePath, inventoryPath) {
  const inventory = JSON.parse(await readFile(inventoryPath, 'utf8'))
  const children = []
  const clients = {}
  for (const device of inventory.devices) {
    const child = spawn(process.execPath, [probePath, device.name, '0', inventoryPath], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const lines = createInterface({ input: child.stdout })
    const [started] = await once(lines, 'line', { signal: AbortSignal.timeout(4000) })
    const { port } = JSON.parse(started)
    clients[device.name] = createClient(device, port)
    children.push({ child, lines, name: device.name, port })
  }
  return { inventory, children, clients }
}

export async function stopDevices(children) {
  for (const { child, lines } of children) {
    lines.close()
    if (child.exitCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
  }
}

export async function runShift({
  inventoryPath = 'data/site.json',
  workdayPath = 'data/workday.json',
  journalPath = 'run/journal.jsonl',
  probePath = 'bench/probe.mjs',
  crashDemo = false,
}) {
  await rm(journalPath, { force: true })
  const { inventory, children, clients } = await startDevices(probePath, inventoryPath)
  try {
    const site = inventory.site
    const workday = JSON.parse(await readFile(workdayPath, 'utf8'))
    const field = new Field(site, inventory.devices)
    field.attach(clients)
    const journal = new Journal(journalPath)
    const recorder = new RecorderAdapter(clients.recorder, inventory.devices.find(d => d.name === 'recorder'), journal)
    const bench = new Bench({ field, clients, recorder, journal, site })

    const trace = []
    const step = async (t, label, fn) => {
      field.tick(t)
      await field.syncClamp()
      const result = await fn()
      trace.push({ t, label, result })
      await field.syncClamp()
      return result
    }

    // 班次来件核对（含 relay 同序重复件去重、时钟偏移核对）
    await step(0, 'ingest', async () => bench.ingest(workday.events))

    // 工单 live-91：保留连续有效位移观测（ch1，窗口 17..79，最大间断 10s）
    const liveOrder = workday.orders.find(o => o.id === 'live-91')
    const isolatedOrder = workday.orders.find(o => o.id === 'isolated')
    const repairOrder = workday.orders.find(o => o.id === 'repair')
    const nextOrder = workday.orders.find(o => o.id === 'next-view')

    // 检修工单 27：基线读端口。ch1 旧箱零码 => 钳表裁决为低输入；ch2 钳表正常但板上漂移留待带量
    const baselines = {}
    for (const ch of repairOrder.suspects) {
      baselines[ch] = await step(repairOrder.at, `baseline-ch${ch}`, async () => bench.inspectBaseline(ch))
    }

    // 37：公共参考分段。隔离组 ch3 无需共参考，继续向记录器兑现；同时留一条健康基线
    await step(isolatedOrder.at, 'split-reference', async () => {
      await bench.splitForRepair(repairOrder.suspects)
      await bench.inspectBaseline(3)
      return recorder.post(isolatedOrder, isolatedOrder.channel, 37, 50, 1, '隔离组不受 g1 分段影响，连续采样')
    })

    // 疑似断路的一半（ch1）带量检查：先写计划（未释放 => 污染），再真实释放取证
    const plan1 = await step(40, 'plan-probe-ch1', async () => bench.planProbe(1))
    const probe1 = await step(41, 'release-probe-ch1', async () => bench.releaseAndRead(plan1))

    // 演示：计划写入后始终未真实释放 => 到期 INDETERMINATE，窗口样本留缺
    const stale = await step(43, 'plan-probe-ch2-stale', async () => bench.planProbe(2))
    const staleVerdict = await step(stale.releaseDeadline + 1, 'stale-expires', async () => bench.releaseAndRead(stale))

    // 对 live-91 先演示无法实时转独立记录端：污染窗口成为缺口，最大间断越限即显式标出
    const noFailover = await step(45, 'deliver-live-no-failover', async () =>
      bench.deliverObservation(liveOrder, { plans: [plan1, stale], failoverAt: null }))

    // 实时转至独立替代记录端（量程 0..60）：污染窗口由替代端兑现，超程段 61..79 显式留缺
    const withFailover = await step(47, 'deliver-live-failover', async () =>
      bench.deliverObservation(liveOrder, { plans: [plan1, stale], failoverAt: 40 }))

    // 59 到达的 relay 重复件与 66 的迟来读数：按采样当时接线解释
    const late = workday.events.filter(e => e.relay || e.received > e.reference + 1)
    for (const event of late) {
      await step(59, 'late-reading', async () => bench.interpretLate(event))
    }

    // 重新接续共参考，交叉激励：ch1 换上板卡 B、ch2 换上板卡 B，分别带量。
    // 故障跟随关系：漂移随板卡 A 移动 => 板卡元件故障；ch1 换板后仍开路 => 现场线路故障
    const located = await step(55, 'cross-excitation', async () =>
      bench.crossExcitation({ 1: 'B', 2: 'C' }))

    // 下一次观测工单 61：班长可见的连接建议
    const report = await step(61, 'shift-report', async () => bench.shiftReport(workday.orders))

    let recovery = null
    if (crashDemo) {
      // 掉线前最后写入一笔探测计划，尚未见到真实释放台架即掉线
      const pending = await bench.planProbe(1)
      // 模拟台架短时掉线：保留设备进程与日志，重起一个新 Bench 回放
      const journal2 = new Journal(journalPath)
      const bench2 = new Bench({
        field, clients, recorder: new RecorderAdapter(clients.recorder,
          inventory.devices.find(d => d.name === 'recorder'), journal2), journal: journal2, site,
      })
      recovery = bench2.reattach(63)
      recovery.pendingPlan = pending.id
      trace.push({ t: 63, label: 'crash-reattach', result: recovery })
      await writeFile('run/shift-report.json', JSON.stringify(report, null, 2))
    }

    return {
      trace, baselines, probe1, stale, staleVerdict, noFailover, withFailover, located, report, recovery,
      journalPath,
    }
  } finally {
    await stopDevices(children)
  }
}
