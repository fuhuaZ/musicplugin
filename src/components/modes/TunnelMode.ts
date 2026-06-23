/* ============================================================
   TUNNEL 频谱隧道模式渲染器
   - 沿 Z 轴分布的环形频谱条（每环 128 根条）形成隧道
   - 相机沿 -Z 方向持续前进，volume 越大速度越快
   - 超过相机后方的环自动回收到最远端（对象池复用）
   - 节拍触发：条高度瞬间放大 2× + 闪白
   - 配色沿 Z 轴渐变
   - 共享 BoxGeometry + InstancedMesh 实现高效对象池
   ============================================================ */

import {
  Scene,
  PerspectiveCamera,
  BoxGeometry,
  MeshBasicMaterial,
  InstancedMesh,
  Object3D,
  Color,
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
  /** 显式环数（40-80）；传入时忽略 sensitivity */
  ringCount?: number
  /** 每环条数（默认 128） */
  barsPerRing?: number
  /** 环间距（沿 Z 轴） */
  spacing?: number
  /** 隧道半径 */
  radius?: number
  /** 单根条最大高度（频谱满量程时） */
  maxBarHeight?: number
  /** 相机基础前进速度（每秒 Z 单位） */
  baseSpeed?: number
  /** 环回收阈值：环在相机后方超过该距离时回收 */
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
  sensitivity: 3,
  barsPerRing: 128,
  spacing: 2.0,
  radius: 8.0,
  maxBarHeight: 4.0,
  baseSpeed: 8.0,
  recycleThreshold: 3.0,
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
 * 创建 TUNNEL 频谱隧道渲染器
 * @param scene  Three.js 场景
 * @param camera Three.js 透视相机（会被设置到 (0,0,-20) 并 lookAt 原点）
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
    options.sensitivity ?? DEFAULTS.sensitivity,
    options.ringCount,
  )
  const barsPerRing = options.barsPerRing ?? DEFAULTS.barsPerRing
  const spacing = options.spacing ?? DEFAULTS.spacing
  const radius = options.radius ?? DEFAULTS.radius
  const maxBarHeight = options.maxBarHeight ?? DEFAULTS.maxBarHeight
  const baseSpeed = options.baseSpeed ?? DEFAULTS.baseSpeed
  const recycleThreshold = options.recycleThreshold ?? DEFAULTS.recycleThreshold

  // 相机初始位姿
  camera.position.set(0, 0, -20)
  camera.lookAt(0, 0, 0)

  // 共享几何体：单位长度条（高度方向 = Y），底端平移到原点便于径向旋转
  // 视觉上条沿径向（+X）方向，从隧道壁向外延伸
  const sharedGeometry = new BoxGeometry(0.1, 1, 0.1)
  sharedGeometry.translate(0.5, 0, 0) // 一端在原点，沿 +X 方向延伸

  // 对象池：每个环一个 InstancedMesh，128 个 instance
  const rings: InstancedMesh[] = []
  const ringBaseColors: Color[] = [] // 每个环的基准色（用于闪白复位）
  const ringZPositions: number[] = [] // 每个环的当前 z 位置

  const dummy = new Object3D()
  const twoPi = Math.PI * 2

  // 沿 Z 轴的渐变参数：t 从 0 (最远) 到 1 (最近相机)
  const computeRingColor = (ringIndex: number): Color => {
    const t = ringCount > 1 ? ringIndex / (ringCount - 1) : 0
    const [r, g, b] = paletteColorRGB(colorMode, t)
    return new Color(r, g, b)
  }

  // 初始化所有环
  for (let ringIdx = 0; ringIdx < ringCount; ringIdx += 1) {
    const baseColor = computeRingColor(ringIdx)
    ringBaseColors.push(baseColor.clone())

    // 每个环独立材质（节拍闪白时可单独改色）
    const material = new MeshBasicMaterial({
      color: baseColor.clone(),
      toneMapped: false,
    })

    const instMesh = new InstancedMesh(sharedGeometry, material, barsPerRing)
    instMesh.frustumCulled = false // 环跨越较大 Z 范围，避免被错误裁剪

    // 初始 z：环 0 在 z=0（最近相机），环 ringCount-1 在最远
    // 相机在 z=-20，朝 +Z 看，所以 z 越大的环离相机越近
    const initialZ = -ringIdx * spacing
    ringZPositions.push(initialZ)

    // 预填充 instance 矩阵（高度后续每帧更新）
    for (let barIdx = 0; barIdx < barsPerRing; barIdx += 1) {
      const angle = (barIdx / barsPerRing) * twoPi
      const cx = radius * Math.cos(angle)
      const cy = radius * Math.sin(angle)

      dummy.position.set(cx, cy, initialZ)
      dummy.rotation.set(0, 0, angle) // +X 方向指向径向外
      dummy.scale.set(1, 1, 1) // 单位高度占位
      dummy.updateMatrix()
      instMesh.setMatrixAt(barIdx, dummy.matrix)
    }
    instMesh.instanceMatrix.needsUpdate = true

    scene.add(instMesh)
    rings.push(instMesh)
  }

  // 节拍闪白状态（每帧衰减，提供平滑过渡）
  let beatFlash = 0
  const beatDecay = 0.82

  const update = (delta: number, _elapsed: number): void => {
    if (delta <= 0) return

    // 读取音频快照
    const freq = audioCtx.frequencyData.value
    const volume = audioCtx.volume.value
    const beat = audioCtx.beat.value

    // 节拍闪白：触发即满，节拍帧之间指数衰减
    if (beat) {
      beatFlash = 1
    } else {
      beatFlash *= beatDecay
      if (beatFlash < 0.001) beatFlash = 0
    }

    // 相机前进速度：volume 越高越快（基础速度的 0.3x ~ 2.0x）
    const speed = baseSpeed * (0.3 + Math.min(1, volume) * 1.7)
    camera.position.z -= speed * delta

    const cameraZ = camera.position.z
    // 最远端 z：相机位置 - 隧道总长 - 回收阈值
    const tunnelLength = (ringCount - 1) * spacing
    const farZ = cameraZ - tunnelLength - recycleThreshold

    const heightScale = beat ? 2.0 : 1.0

    for (let ringIdx = 0; ringIdx < ringCount; ringIdx += 1) {
      const instMesh = rings[ringIdx] as InstancedMesh
      let z = ringZPositions[ringIdx] as number

      // 对象池回收：环在相机后方超过阈值则推到最远端
      if (z > cameraZ + recycleThreshold) {
        z = farZ
        ringZPositions[ringIdx] = z
      }

      // 更新每根条的 instance 矩阵（高度来自频谱 bin）
      for (let barIdx = 0; barIdx < barsPerRing; barIdx += 1) {
        const bin = barIdx
        const freqVal = bin < freq.length ? (freq[bin] as number) : 0
        const h = (freqVal / 255) * maxBarHeight * heightScale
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

      // 节拍闪白：向白色插值；非节拍帧恢复基准色
      const material = instMesh.material as MeshBasicMaterial
      const baseColor = ringBaseColors[ringIdx] as Color
      if (beatFlash > 0) {
        const k = beatFlash
        material.color.setRGB(
          baseColor.r + (1 - baseColor.r) * k,
          baseColor.g + (1 - baseColor.g) * k,
          baseColor.b + (1 - baseColor.b) * k,
        )
      } else {
        material.color.copy(baseColor)
      }
    }
  }

  const dispose = (): void => {
    for (const ring of rings) {
      scene.remove(ring)
      const mat = ring.material
      if (mat instanceof MeshBasicMaterial) {
        mat.dispose()
      }
    }
    rings.length = 0
    ringBaseColors.length = 0
    ringZPositions.length = 0

    // 共享几何体只 dispose 一次
    sharedGeometry.dispose()
  }

  return { update, dispose }
}
