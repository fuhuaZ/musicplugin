/* ============================================================
   TerrainMode — 3D 音频地形模式渲染器
   - PlaneGeometry(20, 20, 64, 64) 平面网格
   - 每帧根据频谱修改顶点高度与颜色
   - OrbitControls 鼠标拖拽旋转/缩放
   - DirectionalLight + AmbientLight
   - 节拍触发波纹脉冲
   - 音量驱动整体振幅
   ============================================================ */

import {
  AmbientLight,
  BufferAttribute,
  DirectionalLight,
  DoubleSide,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  WebGLRenderer,
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'

import { paletteColorRGB, type ColorMode } from '../../utils/colors'
import type { AudioAnalyzerLike } from '../../composables/useThreeScene'

/* ---- 常量 ---- */

const PLANE_SIZE = 20
const SEGMENTS = 64
const HEIGHT_SCALE = 5

// 自适应节拍检测参数
const FLUX_ALPHA = 0.1
const FLUX_THRESHOLD_K = 1.5
const BEAT_COOLDOWN_MS = 200
const BEAT_WARMUP_FRAMES = 8

// 节拍波纹参数
const RIPPLE_SPEED = 6
const RIPPLE_AMPLITUDE = 3
const RIPPLE_FALLOFF = 12
const RIPPLE_INTENSITY_DECAY = 0.85

// 音量映射
const VOLUME_FLOOR = 0.3
const VOLUME_GAIN = 1.4

/* ---- 公共类型 ---- */

export interface TerrainModeOptions {
  /** 顶点颜色调色板（默认 'neon'） */
  colorMode?: ColorMode
  /** 基础振幅倍率（默认 1） */
  amplitude?: number
}

export interface TerrainModeHandle {
  /** 每帧由 useThreeScene.setRenderCallback 注入调用 */
  update: (delta: number, elapsed: number) => void
  /** 释放 GPU/事件资源，从 scene 移除对象 */
  dispose: () => void
  /** 获取 OrbitControls 实例（dispose 后返回 null） */
  getControls: () => OrbitControls | null
}

/* ---- 实现 ---- */

export function createTerrain(
  scene: Scene,
  renderer: WebGLRenderer,
  camera: PerspectiveCamera,
  audioCtx: AudioAnalyzerLike,
  options: TerrainModeOptions = {},
): TerrainModeHandle {
  const colorMode: ColorMode = options.colorMode ?? 'neon'
  const baseAmplitude = options.amplitude ?? 1

  /* ---- 几何体：PlaneGeometry + 顶点颜色 ---- */
  const geometry = new PlaneGeometry(PLANE_SIZE, PLANE_SIZE, SEGMENTS, SEGMENTS)
  const positionAttr = geometry.attributes.position as BufferAttribute
  const vertexCount = positionAttr.count

  // PlaneGeometry does NOT create a color attribute automatically.
  // We must create one manually for vertexColors to work.
  const colorArray = new Float32Array(vertexCount * 3)
  const colorAttr = new BufferAttribute(colorArray, 3)
  geometry.setAttribute('color', colorAttr)

  // 初始化顶点颜色（默认使用调色板低位颜色，避免首帧白闪）
  for (let i = 0; i < vertexCount; i += 1) {
    const [r, g, b] = paletteColorRGB(colorMode, 0)
    colorAttr.setXYZ(i, r, g, b)
  }
  colorAttr.needsUpdate = true

  /* ---- 材质：MeshStandardMaterial + vertexColors + DoubleSide ---- */
  const material = new MeshStandardMaterial({
    side: DoubleSide,
    vertexColors: true,
    flatShading: false,
    metalness: 0.15,
    roughness: 0.65,
  })

  /* ---- Mesh：水平放置 ---- */
  const mesh = new Mesh(geometry, material)
  // 绕 X 旋转 -PI/2：让 PlaneGeometry 落在 XZ 平面，垂直方向 = 世界 Y
  mesh.rotation.x = -Math.PI / 2
  mesh.position.set(0, 0, 0)
  scene.add(mesh)

  /* ---- 灯光 ---- */
  const ambient = new AmbientLight(0x223344, 0.7)
  scene.add(ambient)

  const directional = new DirectionalLight(0xffe8c8, 1.1)
  directional.position.set(8, 12, 6)
  scene.add(directional)

  /* ---- OrbitControls ---- */
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.08
  controls.minDistance = 4
  controls.maxDistance = 40
  // 限制最大极角，避免相机钻到地形下面
  controls.maxPolarAngle = Math.PI * 0.48
  controls.target.set(0, 0, 0)
  controls.update()

  /* ---- 音频状态 ---- */
  // 频谱读取缓冲：每帧拉取一次，避免在热路径中分配
  // 显式标注 <ArrayBuffer>，匹配 AnalyserNode.getByteFrequencyData 的形参类型
  const initialAnalyser = audioCtx.getAnalyser()
  let freqBuffer: Uint8Array<ArrayBuffer> = new Uint8Array(
    initialAnalyser ? initialAnalyser.frequencyBinCount : 0,
  )

  // 节拍检测状态（自适应频谱通量 + 冷却）
  let prevFreq: Uint8Array<ArrayBuffer> | null = null
  let fluxMean = 0
  let fluxVar = 0
  let framesSeen = 0
  let lastBeatTime = -Infinity
  let lastBeatIntensity = 0

  /* ---- 每帧更新 ---- */
  const update = (_delta: number, _elapsed: number): void => {
    // 1) 驱动 analyser 并读取本帧频谱
    audioCtx.update()
    const analyser = audioCtx.getAnalyser()
    if (!analyser) return

    if (freqBuffer.length !== analyser.frequencyBinCount) {
      freqBuffer = new Uint8Array(analyser.frequencyBinCount)
    }
    analyser.getByteFrequencyData(freqBuffer)

    const len = freqBuffer.length
    if (len === 0) return

    // 2) Volume = 频谱均值
    let sum = 0
    for (let i = 0; i < len; i += 1) sum += freqBuffer[i] as number
    const volume = sum / (len * 255)

    // 3) 自适应频谱通量节拍检测
    let flux = 0
    if (prevFreq && prevFreq.length === len) {
      for (let i = 0; i < len; i += 1) {
        const diff = (freqBuffer[i] as number) - (prevFreq[i] as number)
        if (diff > 0) flux += diff * diff
      }
    }
    const fluxNorm = flux / (len * 255 * 255)
    const dflux = fluxNorm - fluxMean
    fluxMean += FLUX_ALPHA * dflux
    fluxVar = (1 - FLUX_ALPHA) * (fluxVar + FLUX_ALPHA * dflux * dflux)
    const threshold = fluxMean + FLUX_THRESHOLD_K * Math.sqrt(Math.max(0, fluxVar))

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    framesSeen += 1
    const warmedUp = framesSeen > BEAT_WARMUP_FRAMES
    const cooledDown = now - lastBeatTime >= BEAT_COOLDOWN_MS

    if (warmedUp && cooledDown && fluxNorm > threshold && threshold > 0) {
      lastBeatTime = now
      lastBeatIntensity = fluxNorm > 1 ? 1 : fluxNorm
    } else {
      lastBeatIntensity *= RIPPLE_INTENSITY_DECAY
    }
    prevFreq = freqBuffer

    // 4) 振幅缩放：基础振幅 × 音量曲线
    const amplitude = baseAmplitude * (VOLUME_FLOOR + volume * VOLUME_GAIN)
    const rippleActive = lastBeatIntensity > 0.01
    const ripplePhaseTime = now * 0.003

    // 5) 顶点位移 + 颜色
    for (let i = 0; i < vertexCount; i += 1) {
      // 顶点索引 → 频谱 bin（线性映射：低频顶点 → 一侧，高频顶点 → 对侧）
      const binIndex = Math.min(len - 1, Math.floor((i / vertexCount) * len))
      const bin = freqBuffer[binIndex] as number

      // 频谱高度
      let h = (bin / 255) * amplitude * HEIGHT_SCALE

      // 节拍波纹：以地形中心为原点的同心圆波
      if (rippleActive) {
        const vx = positionAttr.getX(i)
        const vy = positionAttr.getY(i)
        const dist = Math.sqrt(vx * vx + vy * vy)
        // 随时间向外传播
        const phase = dist - ripplePhaseTime * RIPPLE_SPEED
        const envelope = Math.max(0, 1 - dist / RIPPLE_FALLOFF)
        h += Math.sin(phase) * lastBeatIntensity * RIPPLE_AMPLITUDE * envelope
      }

      // PlaneGeometry 默认在 XY 平面，旋转 -PI/2 之后本地 Z 才是世界高度
      positionAttr.setZ(i, h)

      // 顶点颜色：按归一化高度映射到调色板
      const tNorm = Math.min(1, h / (HEIGHT_SCALE * Math.max(0.001, amplitude)))
      const [r, g, b] = paletteColorRGB(colorMode, tNorm)
    colorAttr.setXYZ(i, r, g, b)
    }

    positionAttr.needsUpdate = true
    colorAttr.needsUpdate = true
    geometry.computeVertexNormals()
    controls.update()
  }

  /* ---- 销毁 ---- */
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true

    // 解除 OrbitControls 事件监听（关键：避免切换模式后遗留）
    controls.dispose()

    scene.remove(mesh)
    scene.remove(ambient)
    scene.remove(directional)

    geometry.dispose()
    material.dispose()
  }

  const getControls = (): OrbitControls | null => (disposed ? null : controls)

  return { update, dispose, getControls }
}
