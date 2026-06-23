/* ============================================================
   TUNNEL 超光速跳跃（HYPERSPACE）模式渲染器
   - 80 环 × 128 条 = 10240 InstancedMesh 条组成超光速隧道
   - 相机沿 +Z 持续推进；volume 越大速度越快
   - 冲击波环：节拍时最近 5 个环瞬间 ×3，300ms 内回落
   - 节拍 FOV 脉冲 60→75→60
   - 节拍屏幕震动 ±0.1 单位，200ms 线性衰减
   - 节拍色彩爆发：环 emissive 向白色 lerp(0.4)，200ms 回落
   - 背景星点：2000 颗白色 THREE.Points 球壳分布
   - 光线拖尾：MeshStandardMaterial 高 emissiveIntensity，飞行中过曝
   - 共享几何 + 实例化实现高效对象池
   ============================================================ */

import {
  Scene,
  PerspectiveCamera,
  BoxGeometry,
  MeshStandardMaterial,
  InstancedMesh,
  Object3D,
  Color,
  Points,
  BufferGeometry,
  BufferAttribute,
  PointsMaterial,
  AdditiveBlending,
  AmbientLight,
} from 'three'
import type { DeepReadonly, Ref, ShallowRef } from 'vue'
import type { AudioAnalyzerLike } from '../../composables/useThreeScene'
import { paletteColorRGB, type ColorMode } from '../../utils/colors'

/** 隧道模式所需的音频源（扩展最小 AudioAnalyzerLike 契约） */
export interface TunnelAudioSource extends AudioAnalyzerLike {
  /** 频谱数据（0-255 per bin） */
  frequencyData: DeepReadonly<ShallowRef<Uint8Array>>
  /** 平均音量 0-1 */
  volume: DeepReadonly<Ref<number>>
  /** 节拍脉冲（仅触发帧为 true） */
  beat: DeepReadonly<Ref<boolean>>
  /** 节拍强度 0-1 */
  beatIntensity: DeepReadonly<Ref<number>>
}

/** 隧道模式配置 */
export interface TunnelModeOptions {
  /** 调色板模式 */
  colorMode?: ColorMode
  /** 灵敏度 1-5；与 ringCount 互斥，传入 ringCount 时忽略 */
  sensitivity?: number
  /** 显式环数（默认 80） */
  ringCount?: number
  /** 每环条数（默认 128） */
  barsPerRing?: number
  /** 环间距（沿 Z 轴） */
  spacing?: number
  /** 隧道半径 */
  radius?: number
  /** 单根条最大高度（频谱满量程时） */
  maxBarHeight?: number
  /** 环回收阈值：环被相机穿过超过该距离时回收 */
  recycleThreshold?: number
}

export interface TunnelModeHandle {
  /** 每帧更新（dt 单位为秒） */
  update: (delta: number, elapsed: number) => void
  /** 释放所有 GPU 资源并从场景中移除 */
  dispose: () => void
}

const DEFAULTS = {
  colorMode: 'neon' as ColorMode,
  ringCount: 80,           // 任务要求 80 环
  barsPerRing: 128,        // 任务要求 128 条
  spacing: 2.0,
  radius: 8.0,
  maxBarHeight: 4.0,
  recycleThreshold: 3.0,
  // 冲击波
  shockwaveRingCount: 5,
  shockwaveDuration: 0.3,  // 300ms 内回落
  // 屏幕震动
  shakeAmplitude: 0.1,     // ±0.1 单位
  shakeDuration: 0.2,      // 200ms 衰减
  // FOV 脉冲
  baseFov: 60,
  beatFov: 75,
  // 闪白 / 色彩爆发衰减
  beatFlashDecay: 0.85,    // 200ms 半衰期（60fps 下约 0.5^(12/60)≈0.87）
  // 背景星点
  starCount: 2000,
  starRadius: 150,
  // Emissive 拖尾
  emissiveBase: 1.6,
  emissiveBeatBoost: 1.8,
  // 相机起始 Z（看向 +Z）
  cameraStartZ: -20,
} as const

/** 根据 sensitivity 计算环数（范围 40-80） */
const resolveRingCount = (sensitivity: number, override?: number): number => {
  if (override !== undefined && override > 0) {
    return Math.max(40, Math.min(80, Math.round(override)))
  }
  const safeSens = Math.max(1, Math.min(5, sensitivity))
  return Math.round(40 + (safeSens - 1) * 10)
}

/**
 * 创建 TUNNEL 超光速跳跃渲染器
 * @param scene  Three.js 场景
 * @param camera Three.js 透视相机（会被重置到 (0,0,-20) 并 lookAt 原点）
 * @param audioCtx 音频源（实现 TunnelAudioSource）
 * @param options 可选配置
 */
export function createTunnel(
  scene: Scene,
  camera: PerspectiveCamera,
  audioCtx: TunnelAudioSource,
  options: TunnelModeOptions = {},
): TunnelModeHandle {
  const colorMode: ColorMode = options.colorMode ?? DEFAULTS.colorMode
  const ringCount = resolveRingCount(
    options.sensitivity ?? 5,
    options.ringCount ?? DEFAULTS.ringCount,
  )
  const barsPerRing = options.barsPerRing ?? DEFAULTS.barsPerRing
  const spacing = options.spacing ?? DEFAULTS.spacing
  const radius = options.radius ?? DEFAULTS.radius
  const maxBarHeight = options.maxBarHeight ?? DEFAULTS.maxBarHeight
  const recycleThreshold = options.recycleThreshold ?? DEFAULTS.recycleThreshold

  // ---- 相机初始位姿（FOV 60，朝 +Z 方向看） ----
  camera.position.set(0, 0, DEFAULTS.cameraStartZ)
  camera.lookAt(0, 0, 0)
  camera.fov = DEFAULTS.baseFov
  camera.updateProjectionMatrix()

  // 弱环境光：保证 MeshStandardMaterial 的非发光部分可见
  // （emissive 通道不依赖光照，但 color 通道需要）
  const ambient = new AmbientLight(0xffffff, 0.2)
  scene.add(ambient)

  // ---- 共享几何：单位长度条（沿 +X），底端在原点便于径向旋转 ----
  const sharedGeometry = new BoxGeometry(0.1, 1, 0.1)
  sharedGeometry.translate(0.5, 0, 0)

  // ---- 对象池：每个环一个 InstancedMesh，barsPerRing 个 instance ----
  const rings: InstancedMesh[] = []
  const ringMaterials: MeshStandardMaterial[] = []
  const ringBaseColors: Color[] = []   // 每个环的基准 emissive 色
  const ringZPositions: number[] = []  // 每个环的当前 z 位置
  // 冲击波定时器：每个环一个，> 0 表示处于冲击波衰减期
  const shockwaveTimers: number[] = new Array<number>(ringCount).fill(0)

  const dummy = new Object3D()
  const twoPi = Math.PI * 2
  const whiteColor = new Color(1, 1, 1)

  // Z 轴渐变：t 从 0 (最远) 到 1 (最近相机)
  const computeRingColor = (ringIndex: number): Color => {
    const t = ringCount > 1 ? ringIndex / (ringCount - 1) : 0
    const [r, g, b] = paletteColorRGB(colorMode, t)
    return new Color(r, g, b)
  }

  // ---- 初始化所有环 ----
  // 相机从 z=-20 朝 +Z 推进；环分布在相机前方 +Z 方向
  // ring 0 z=0（最靠近起始位置，最先被穿过），ring N-1 z=(N-1)*spacing（最远）
  for (let ringIdx = 0; ringIdx < ringCount; ringIdx += 1) {
    const baseColor = computeRingColor(ringIdx)
    ringBaseColors.push(baseColor.clone())

    // Emissive 拖尾：自发光高强度 + toneMapped:false 让过曝部分发亮
    // color 通道设为黑，让 emissive 占主导；弱环境光保证非零 color 也能工作
    const material = new MeshStandardMaterial({
      color: 0x000000,
      emissive: baseColor.clone(),
      emissiveIntensity: DEFAULTS.emissiveBase,
      toneMapped: false,
    })
    ringMaterials.push(material)

    const instMesh = new InstancedMesh(sharedGeometry, material, barsPerRing)
    instMesh.frustumCulled = false // 环跨越较大 Z 范围，避免被错误裁剪

    // 初始 z：环 0 在 z=0（最近相机起始位置），环 N-1 在最远
    const initialZ = ringIdx * spacing
    ringZPositions.push(initialZ)

    // 预填充 instance 矩阵（高度后续每帧更新）
    for (let barIdx = 0; barIdx < barsPerRing; barIdx += 1) {
      const angle = (barIdx / barsPerRing) * twoPi
      const cx = radius * Math.cos(angle)
      const cy = radius * Math.sin(angle)

      dummy.position.set(cx, cy, initialZ)
      dummy.rotation.set(0, 0, angle) // +X 方向指向径向外
      dummy.scale.set(1, 1, 1)        // 单位高度占位
      dummy.updateMatrix()
      instMesh.setMatrixAt(barIdx, dummy.matrix)
    }
    instMesh.instanceMatrix.needsUpdate = true

    scene.add(instMesh)
    rings.push(instMesh)
  }

  // ---- 背景星点：2000 颗白色 THREE.Points，球壳内均匀分布 ----
  const starGeometry = new BufferGeometry()
  const starPositions = new Float32Array(DEFAULTS.starCount * 3)
  for (let i = 0; i < DEFAULTS.starCount; i += 1) {
    // 球壳内随机分布：cbrt 让径向密度均匀（球体积校正）
    const u = Math.random() * 2 - 1
    const theta = Math.random() * twoPi
    const r = DEFAULTS.starRadius * Math.cbrt(Math.random())
    const sq = Math.sqrt(1 - u * u)
    starPositions[i * 3]     = r * sq * Math.cos(theta)
    starPositions[i * 3 + 1] = r * sq * Math.sin(theta)
    starPositions[i * 3 + 2] = r * u
  }
  starGeometry.setAttribute('position', new BufferAttribute(starPositions, 3))
  const starMaterial = new PointsMaterial({
    color: 0xffffff,
    size: 0.6,
    sizeAttenuation: true,
    transparent: true,
    opacity: 0.9,
    blending: AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  })
  const stars = new Points(starGeometry, starMaterial)
  stars.frustumCulled = false
  scene.add(stars)

  // ---- 节拍状态机 ----
  let beatFlash = 0       // 0-1：节拍闪白 / 色彩爆发
  let fovPulse = 0        // 0-1：FOV 脉冲
  let prevBeat = false
  // 屏幕震动：相对节拍触发的累计秒数；超过 shakeDuration 表示未触发
  let shakeElapsed: number = DEFAULTS.shakeDuration
  let shakeDirX = 0
  let shakeDirY = 0
  let lastShakeOffsetX = 0
  let lastShakeOffsetY = 0

  /** 节拍上升沿触发：闪白 + FOV + 屏幕震动 + 冲击波环 */
  const triggerBeat = (): void => {
    beatFlash = 1
    fovPulse = 1
    shakeElapsed = 0
    // 随机方向（单位化）
    shakeDirX = Math.random() * 2 - 1
    shakeDirY = Math.random() * 2 - 1
    const len = Math.hypot(shakeDirX, shakeDirY) || 1
    shakeDirX /= len
    shakeDirY /= len

    // 找离相机最近的 5 个环（按 z 降序：z 越大越靠前，越靠前越先被穿过 → 越近）
    const indices = new Array<number>(ringCount)
    for (let i = 0; i < ringCount; i += 1) indices[i] = i
    indices.sort((a, b) => (ringZPositions[b] ?? 0) - (ringZPositions[a] ?? 0))
    const limit = Math.min(DEFAULTS.shockwaveRingCount, ringCount)
    for (let k = 0; k < limit; k += 1) {
      const idx = indices[k] ?? 0
      shockwaveTimers[idx] = DEFAULTS.shockwaveDuration
    }
  }

  const update = (delta: number, _elapsed: number): void => {
    if (delta <= 0) return

    // ---- 读取音频快照 ----
    const freq = audioCtx.frequencyData.value
    const volRaw = audioCtx.volume.value
    const volume = volRaw > 1 ? 1 : volRaw < 0 ? 0 : volRaw
    const beat = audioCtx.beat.value

    // ---- 节拍上升沿检测（useAudioAnalyzer 的 beat 是 pulse-style） ----
    if (beat && !prevBeat) {
      triggerBeat()
    }
    prevBeat = beat

    // ---- 衰减（200ms 半衰期近似） ----
    beatFlash *= DEFAULTS.beatFlashDecay
    if (beatFlash < 0.001) beatFlash = 0
    fovPulse *= DEFAULTS.beatFlashDecay
    if (fovPulse < 0.001) fovPulse = 0

    // ---- 撤销上一帧的震动偏移（避免累积） ----
    if (lastShakeOffsetX !== 0 || lastShakeOffsetY !== 0) {
      camera.position.x -= lastShakeOffsetX
      camera.position.y -= lastShakeOffsetY
      lastShakeOffsetX = 0
      lastShakeOffsetY = 0
    }

    // ---- 相机 Z 推进（超光速冲进感） ----
    // 速度系数 0.5 + volume * 4，每帧乘以 dt 标准化
    const speedZ = 0.5 + volume * 4
    camera.position.z += speedZ * delta

    // ---- 屏幕震动（节拍触发 200ms 内 ±0.1 单位线性衰减） ----
    if (shakeElapsed < DEFAULTS.shakeDuration) {
      shakeElapsed += delta
      const t = shakeElapsed / DEFAULTS.shakeDuration
      const decay = 1 - t  // 1 → 0
      const offsetX = shakeDirX * DEFAULTS.shakeAmplitude * decay
      const offsetY = shakeDirY * DEFAULTS.shakeAmplitude * decay
      camera.position.x += offsetX
      camera.position.y += offsetY
      lastShakeOffsetX = offsetX
      lastShakeOffsetY = offsetY
    }

    // ---- FOV 脉冲（60 → 75 → 60） ----
    const targetFov = DEFAULTS.baseFov + (DEFAULTS.beatFov - DEFAULTS.baseFov) * fovPulse
    if (Math.abs(camera.fov - targetFov) > 0.01) {
      camera.fov = targetFov
      camera.updateProjectionMatrix()
    }

    // ---- 星点云中心跟随相机（永远环绕相机，超光速感更强） ----
    stars.position.x = camera.position.x
    stars.position.y = camera.position.y
    stars.position.z = camera.position.z

    // ---- 环推进与对象池回收 ----
    const cameraZ = camera.position.z
    const tunnelLength = (ringCount - 1) * spacing
    // 回收：环被相机穿过（z 远小于 cameraZ - recycleThreshold）则推到前方最远
    const farZ = cameraZ + tunnelLength + recycleThreshold

    // speedMultiplier = 1 + volume * 8（超光速拉伸）
    const speedMul = 1 + volume * 8

    for (let ringIdx = 0; ringIdx < ringCount; ringIdx += 1) {
      const instMesh = rings[ringIdx] as InstancedMesh
      const baseColor = ringBaseColors[ringIdx] as Color
      const material = ringMaterials[ringIdx] as MeshStandardMaterial
      let z = ringZPositions[ringIdx] as number

      // 对象池回收：环在相机后方超过阈值则推到前方最远
      if (z < cameraZ - recycleThreshold) {
        z = farZ
        ringZPositions[ringIdx] = z
      }

      // 冲击波衰减：timer 从 0.3 → 0，对应 shockMul 从 3 → 1
      let shockMul = 1
      const timerRaw = shockwaveTimers[ringIdx] ?? 0
      if (timerRaw > 0) {
        const timer = timerRaw - delta
        if (timer > 0) {
          shockwaveTimers[ringIdx] = timer
          const tn = timer / DEFAULTS.shockwaveDuration
          shockMul = 1 + 2 * tn  // 3.0 → 1.0
        } else {
          shockwaveTimers[ringIdx] = 0
        }
      }

      // 节拍色彩爆发：emissive 向白色 lerp(0.4)
      const flashK = beatFlash * 0.4
      const eR = baseColor.r + (whiteColor.r - baseColor.r) * flashK
      const eG = baseColor.g + (whiteColor.g - baseColor.g) * flashK
      const eB = baseColor.b + (whiteColor.b - baseColor.b) * flashK
      material.emissive.setRGB(eR, eG, eB)
      // 节拍时整体增亮（过曝拖尾更强）
      material.emissiveIntensity = DEFAULTS.emissiveBase + DEFAULTS.emissiveBeatBoost * beatFlash

      // 更新每根条的 instance 矩阵（高度来自频谱 bin）
      for (let barIdx = 0; barIdx < barsPerRing; barIdx += 1) {
        const bin = barIdx
        const freqVal = bin < freq.length ? (freq[bin] as number) : 0
        const h = (freqVal / 255) * maxBarHeight * speedMul * shockMul
        // 最小可见高度，避免条完全不可见
        const scaledHeight = h > 0.001 ? h : 0.001

        const angle = (barIdx / barsPerRing) * twoPi
        const cx = radius * Math.cos(angle)
        const cy = radius * Math.sin(angle)

        dummy.position.set(cx, cy, z)
        dummy.rotation.set(0, 0, angle)
        dummy.scale.set(scaledHeight, 1, 1) // 沿径向（局部 +X）缩放
        dummy.updateMatrix()
        instMesh.setMatrixAt(barIdx, dummy.matrix)
      }
      instMesh.instanceMatrix.needsUpdate = true
    }
  }

  const dispose = (): void => {
    // 撤销最后一帧震动偏移（避免污染相机状态给下一个 mode）
    if (lastShakeOffsetX !== 0 || lastShakeOffsetY !== 0) {
      camera.position.x -= lastShakeOffsetX
      camera.position.y -= lastShakeOffsetY
      lastShakeOffsetX = 0
      lastShakeOffsetY = 0
    }

    // 移除所有环
    for (const ring of rings) {
      scene.remove(ring)
    }
    // 释放环材质
    for (const mat of ringMaterials) {
      mat.dispose()
    }
    rings.length = 0
    ringMaterials.length = 0
    ringBaseColors.length = 0
    ringZPositions.length = 0
    shockwaveTimers.length = 0

    // 共享几何体只 dispose 一次
    sharedGeometry.dispose()

    // 释放星点
    scene.remove(stars)
    starGeometry.dispose()
    starMaterial.dispose()

    // 释放环境光
    scene.remove(ambient)

    // 恢复相机初始位姿（避免污染下一个 mode）
    camera.position.set(0, 0, DEFAULTS.cameraStartZ)
    camera.fov = DEFAULTS.baseFov
    camera.updateProjectionMatrix()
  }

  return { update, dispose }
}
