#!/usr/bin/env node
// 本地检修台入口：
//   node src/main.mjs shift            跑完整班次剧本并输出班长报告
//   node src/main.mjs shift --crash    附加台架短时掉线与重起回放演示
import { writeFile } from 'node:fs/promises'
import { runShift } from './runner.mjs'

const crashDemo = process.argv.includes('--crash')
const result = await runShift({ crashDemo })

const lines = []
const push = (indent, text) => lines.push(' '.repeat(indent) + text)
push(0, '==== 模拟量板卡端口检修班次报告 ====')
push(0, `基线归因：ch1=${result.baselines[1].verdict}（${result.baselines[1].reason}）`)
push(0, `          ch2=${result.baselines[2].verdict}（${result.baselines[2].reason}）`)
push(0, `带量探测 ch1：${result.probe1.verdict}，已真实释放=${result.probe1.released}`)
push(0, `未释放计划：${result.staleVerdict.verdict}（${result.staleVerdict.reason}）`)
push(0, `无实时切换交付：缺口 ${result.noFailover.coverage.gaps.length} 段，间断${result.noFailover.withinLimit ? '未' : '已'}越限`)
push(0, `实时替代交付：有效段 ${result.withFailover.coverage.delivered.length} 段，留缺 ${result.withFailover.coverage.gaps.length} 段（超程段不插值）`)
push(0, '交叉激励定位：')
for (const [ch, loc] of Object.entries(result.located)) {
  push(2, `ch${ch} => 故障元件 ${loc.faultyElement}，结论 ${loc.verdict}：${loc.reason}`)
}
push(0, '可换板端口：')
for (const p of result.report.ports) {
  push(2, `ch${p.channel} 板卡${p.boardId}（${p.group}）最新结论 ${p.latestVerdict}，可换板=${p.swappable}`)
}
push(0, `下一次观测连接：${result.report.nextConnection.preferred}`)
push(2, result.report.nextConnection.note)
if (result.recovery) {
  push(0, `掉线重起：回放日志 ${result.recovery.replayed.plans.length} 条计划，复查扣留 ${result.recovery.blocked.length} 个无释放证据窗口`)
}
const text = lines.join('\n')
console.log(text)
await writeFile('run/shift-report.txt', text + '\n')
