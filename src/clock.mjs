// 时钟换算：设备本机秒为 16 位可回绕计数，班次时间 reference 为有本地标记的线性秒。
// 场地表给出每台设备的开机偏移 offset 与最大误差 maxErrorSeconds。

export const MOD = 65536

// 班次时间 -> 设备本机回绕秒
export function localClock(reference, offset) {
  return (((reference + offset) % MOD) + MOD) % MOD
}

// 设备本机回绕秒 -> 班次参考秒（在已知班次区间内回推，结果为线性秒）
export function referenceAt(clock, offset, hint = 0) {
  const base = ((clock - offset) % MOD + MOD) % MOD
  const k = Math.round((hint - base) / MOD)
  return base + k * MOD
}

// 两台设备/两条记录之间的班次秒差，容忍回绕与各自误差。
// 返回 { delta, withinTolerance }；delta 为观察端时间减本机时间。
export function skew(observedReference, localClockValue, offset, maxError = 0) {
  const implied = referenceAt(localClockValue, offset, observedReference)
  const delta = observedReference - implied
  return { delta, withinTolerance: Math.abs(delta) <= maxError }
}

// 带符号的回绕秒差 a-b，结果落在 (-MOD/2, MOD/2]
export function wrappedDelta(a, b) {
  const d = (a - b) % MOD
  return d > MOD / 2 ? d - MOD : d <= -MOD / 2 ? d + MOD : d
}
