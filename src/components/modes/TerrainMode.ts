/* ============================================================
   TerrainMode — 晶体共振 Crystal Resonance
   - PlaneGeometry(20, 20, 64, 64) 频谱地形（HEIGHT_SCALE=12）
   - 顶点高度 = 频谱 × 振幅 × 12 + 高频 5% 顶点 × 2 + 节拍波纹
   - 节拍波纹: sin(distance*2 - time*8) * beatIntensity * 5
   - 50 个 InstancedMesh 圆柱晶体尖峰，节拍 0→8→0 爆发
   - 菲涅尔边缘发光（onBeforeCompile 注入到 MeshStandardMaterial）
   - OrbitControls 空闲 3 秒后自动绕 Y 轴旋转
   - 节拍时 directionalLight 强度 1→3→1 脉冲
   - 自适应频谱通量节拍检测（200ms 冷却）
   ============================================================ */

import {
  AmbientLight,
  BufferAttribute,
  Color,
  CylinderGeometry,
  DirectionalLight,
  DoubleSide,
  DynamicDrawUsage,
  InstancedMesh,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  WebGLRenderer,
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'

import { paletteColorRGB, type ColorMode } from '../../utils/colors'
import type { AudioAnalyzerLike } from '../../composables/useThreeScene'

/* ---- 地形几何 ---- */

const PLANE_SIZE = 20
const SEGMENTS = 64
const HEIGHT_SCALE = 12 // 2.4x 提升（原值 5）

/* ---- 自适应节拍检测 ---- */

const FLUX_ALPHA = 0.1
const FLUX_THRESHOLD_K = 1.5
const BEAT_COOLDOWN_MS = 200
const BEAT_WARMUP_FRAMES = 8

/* ---- 节拍波纹参数 ---- */

const RIPPLE_WAVE_SPEED = 8
const RIPPLE_WAVE_FREQ = 2
const RIPPLE_AMPLITUDE = 5
const RIPPLE_FALLOFF = 12
const RIPPLE_INTENSITY_DECAY = 0.85

/* ---- 高频尖刺 ---- */

const HIGH_FREQ_SPIKE_RATIO = 0.05 // 前 5% 频谱 bin 视为高频
const HIGH_FREQ_BOOST = 2.0 // 高频顶点高度 ×2

/* ---- 晶体（InstancedMesh 圆柱尖峰） ---- */

const CRYSTAL_COUNT = 50
const CRYSTAL_BURST_MS = 300
const CRYSTAL_RADIUS = 0.15
const CRYSTAL_RADIAL_SEG = 6
const CRYSTAL_PEAK_HEIGHT = 8 // 爆发峰值高度上限
const CRYSTAL_PEAK_MIN_RATIO = 0.25 // 随机峰值范围下限相对上限比例

/* ---- 光照脉冲 ---- */

const BEAT_LIGHT_INTENSITY = 3.0
const BASE_LIGHT_INTENSITY = 1.0
const BEAT_LIGHT_DURATION_MS = 300

/* ---- OrbitControls 自动旋转 ---- */

const AUTO_ROTATE_DELAY_MS = 3000
const AUTO_ROTATE_SPEED = 0.18 // 弧度/秒

/* ---- 音量映射 ---- */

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

/* ---- 内部类型 ---- */

interface CrystalState {
  x: number
  z: number
  rotY: number
  /** 单个晶体爆发峰值（2 ~ 8） */
  peakHeight: number
  /** 节拍触发的爆发起始时间戳（performance.now()） */
  burstStart: number
  /** 是否正在爆发 */
  active: boolean
}

interface FresnelUniforms {
  uFresnelPower: { value: number }
  uFresnelColor: { value: Color }
  uFresnelIntensity: { value: number }
}

/* ---- 菲涅尔 shader 注入（onBeforeCompile） ---- */

/**
 * 将菲涅尔边缘发光注入到 MeshStandardMaterial 的 vertex/fragment shader。
 * - uFresnelPower: 菲涅尔衰减指数（越大边缘越窄）
 * - uFresnelColor: 发光颜色
 * - uFresnelIntensity: 发光强度（可被节拍动态放大）
 */
const installFresnelShader = (
  material: MeshStandardMaterial,
  uniforms: FresnelUniforms,
): void => {
  material.onBeforeCompile = (shader): void => {
    shader.uniforms.uFresnelPower = uniforms.uFresnelPower
    shader.uniforms.uFresnelColor = uniforms.uFresnelColor
    shader.uniforms.uFresnelIntensity = uniforms.uFresnelIntensity

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vFresnelViewDir;
varying vec3 vFresnelNormal;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
vec4 _fresnelMvPos = modelViewMatrix * vec4(transformed, 1.0);
vFresnelViewDir = normalize(-_fresnelMvPos.xyz);
vFresnelNormal = normalize(normalMatrix * normal);`,
      )

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uFresnelPower;
uniform vec3 uFresnelColor;
uniform float uFresnelIntensity;
varying vec3 vFresnelViewDir;
varying vec3 vFresnelNormal;`,
      )
      .replace(
        '#include <dithering_fragment>',
        `#include <dithering_fragment>
float _fresnelNdotV = clamp(dot(normalize(vFresnelNormal), normalize(vFresnelViewDir)), 0.0, 1.0);
float _fresnel = pow(1.0 - _fresnelNdotV, uFresnelPower);
gl_FragColor.rgb += uFresnelColor * _fresnel * uFresnelIntensity;`,
      )
  }
}

/* ---- 确定性伪随机数（mulberry32） ---- */

const createRng = (seed: number): (() => number) => {
  let state = seed >>> 0
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/* ---- 主实现 ---- */

export function createTerrain(
  scene: Scene,
  renderer: WebGLRenderer,
  camera: PerspectiveCamera,
  audioCtx: AudioAnalyzerLike,
  options: TerrainModeOptions = {},
): TerrainModeHandle {
  const colorMode: ColorMode = options.colorMode ?? 'neon'
  const baseAmplitude = options.amplitude ?? 1

  /* === 几何体：PlaneGeometry + 顶点颜色 === */

  const geometry = new PlaneGeometry(PLANE_SIZE, PLANE_SIZE, SEGMENTS, SEGMENTS)
  const positionAttr = geometry.attributes.position as BufferAttribute
  const vertexCount = positionAttr.count

  // PlaneGeometry 不自动创建 color attribute，需要手动添加
  const colorArray = new Float32Array(vertexCount * 3)
  const colorAttr = new BufferAttribute(colorArray, 3)
  geometry.setAttribute('color', colorAttr)

  // 初始化顶点颜色（默认调色板低位，避免首帧白闪）
  for (let i = 0; i < vertexCount; i += 1) {
    const [r, g, b] = paletteColorRGB(colorMode, 0)
    colorAttr.setXYZ(i, r, g, b)
  }
  colorAttr.needsUpdate = true

  /* === 地形材质：MeshStandardMaterial + vertexColors + 菲涅尔 === */

  const material = new MeshStandardMaterial({
    side: DoubleSide,
    vertexColors: true,
    flatShading: false,
    metalness: 0.4,
    roughness: 0.35,
    emissive: new Color(0x081420),
    emissiveIntensity: 0.6,
  })

  const fresnelUniforms: FresnelUniforms = {
    uFresnelPower: { value: 2.5 },
    uFresnelColor: { value: new Color(0x4ad8ff) },
    uFresnelIntensity: { value: 0.9 },
  }
  installFresnelShader(material, fresnelUniforms)

  const mesh = new Mesh(geometry, material)
  // 旋转 -PI/2：让 PlaneGeometry 落在 XZ 平面，垂直方向 = 世界 Y
  mesh.rotation.x = -Math.PI / 2
  mesh.position.set(0, 0, 0)
  scene.add(mesh)

  /* === 灯光 === */

  const ambient = new AmbientLight(0x223a4a, 0.6)
  scene.add(ambient)

  const directional = new DirectionalLight(0xffe8c8, BASE_LIGHT_INTENSITY)
  directional.position.set(8, 12, 6)
  scene.add(directional)

  // 副光：冷色调，衬托晶体的青色菲涅尔
  const fillLight = new DirectionalLight(0x4ad8ff, 0.4)
  fillLight.position.set(-6, 8, -8)
  scene.add(fillLight)

  /* === 晶体：InstancedMesh 圆柱尖峰 === */

  const crystalGeo = new CylinderGeometry(
    CRYSTAL_RADIUS,
    CRYSTAL_RADIUS * 0.4, // 顶细底粗 → 尖锥感
    1.0, // 高度=1，scale.y 才是实际高度
    CRYSTAL_RADIAL_SEG,
    1,
    false,
  )
  // 把几何体底面对齐到 y=0，这样 scale.y 不会让晶体下钻
  crystalGeo.translate(0, 0.5, 0)

  const crystalMat = new MeshStandardMaterial({
    color: 0xffffff,
    metalness: 0.6,
    roughness: 0.15,
    emissive: new Color(0x110022),
    emissiveIntensity: 0.6,
    flatShading: true,
  })
  const crystalFresnel: FresnelUniforms = {
    uFresnelPower: { value: 3.0 },
    uFresnelColor: { value: new Color(0xff2dd8) },
    uFresnelIntensity: { value: 1.4 },
  }
  installFresnelShader(crystalMat, crystalFresnel)

  const crystals = new InstancedMesh(crystalGeo, crystalMat, CRYSTAL_COUNT)
  crystals.frustumCulled = false
  crystals.instanceMatrix.setUsage(DynamicDrawUsage)
  scene.add(crystals)

  // 初始化晶体位置/旋转/峰值（伪随机确定性分布）
  const rand = createRng(0x9e3779b9)
  const crystalStates: CrystalState[] = []
  const dummy = new Object3D()
  const halfSize = PLANE_SIZE * 0.45 // 留出 10% 边缘余量
  for (let i = 0; i < CRYSTAL_COUNT; i += 1) {
    const x = (rand() * 2 - 1) * halfSize
    const z = (rand() * 2 - 1) * halfSize
    const rotY = rand() * Math.PI * 2
    const peakHeight =
      CRYSTAL_PEAK_HEIGHT * (CRYSTAL_PEAK_MIN_RATIO + rand() * (1 - CRYSTAL_PEAK_MIN_RATIO))
    crystalStates.push({
      x,
      z,
      rotY,
      peakHeight,
      burstStart: 0,
      active: false,
    })
    // 初始矩阵：高度接近 0（不显示）
    dummy.position.set(x, 0, z)
    dummy.rotation.set(0, rotY, 0)
    dummy.scale.set(1, 0.001, 1)
    dummy.updateMatrix()
    crystals.setMatrixAt(i, dummy.matrix)
    // 每个晶体一个独立颜色（按索引映射调色板）
    const [r, g, b] = paletteColorRGB(colorMode, i / CRYSTAL_COUNT)
    crystals.setColorAt(i, new Color(r, g, b))
  }
  crystals.instanceMatrix.needsUpdate = true
  if (crystals.instanceColor) crystals.instanceColor.needsUpdate = true

  /* === OrbitControls + 空闲自动旋转 === */

  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.08
  controls.minDistance = 4
  controls.maxDistance = 40
  controls.maxPolarAngle = Math.PI * 0.48
  controls.target.set(0, 0, 0)
  controls.update()

  let lastInteractionTime = performance.now()
  const onUserStart = (): void => {
    lastInteractionTime = performance.now()
  }
  controls.addEventListener('start', onUserStart)

  /* === 音频分析状态 === */

  const initialAnalyser = audioCtx.getAnalyser()
  let freqBuffer: Uint8Array<ArrayBuffer> = new Uint8Array(
    initialAnalyser ? initialAnalyser.frequencyBinCount : 0,
  )
  let prevFreq: Uint8Array<ArrayBuffer> | null = null
  let fluxMean = 0
  let fluxVar = 0
  let framesSeen = 0
  let lastBeatTime = -Infinity
  let beatIntensity = 0

  /* === 每帧更新 === */

  const update = (delta: number, _elapsed: number): void => {
    // 1) 驱动 analyser 并读取本帧频谱
    audioCtx.update()
    const analyser = audioCtx.getAnalyser()
    if (!analyser) return

    if (freqBuffer.length !== analyser.frequencyBinCount) {
      freqBuffer = new Uint8Array(analyser.frequencyBinCount)
      prevFreq = null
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

    const now = performance.now()
    framesSeen += 1
    const warmedUp = framesSeen > BEAT_WARMUP_FRAMES
    const cooledDown = now - lastBeatTime >= BEAT_COOLDOWN_MS

    let beatJustNow = false
    if (warmedUp && cooledDown && fluxNorm > threshold && threshold > 0) {
      lastBeatTime = now
      beatIntensity = fluxNorm > 1 ? 1 : fluxNorm
      beatJustNow = true
    } else {
      beatIntensity *= RIPPLE_INTENSITY_DECAY
    }
    prevFreq = freqBuffer

    // 4) 节拍上升沿 → 所有晶体同时进入爆发
    if (beatJustNow) {
      for (let i = 0; i < crystalStates.length; i += 1) {
        const cs = crystalStates[i]!
        cs.burstStart = now
        cs.active = true
      }
    }

    // 5) 振幅：基础振幅 × 音量曲线
    const amplitude = baseAmplitude * (VOLUME_FLOOR + volume * VOLUME_GAIN)
    const rippleActive = beatIntensity > 0.01
    const highFreqBin = Math.max(1, Math.floor(len * HIGH_FREQ_SPIKE_RATIO))

    // 6) 顶点位移 + 顶点颜色
    for (let i = 0; i < vertexCount; i += 1) {
      const binIndex = Math.min(len - 1, Math.floor((i / vertexCount) * len))
      const bin = freqBuffer[binIndex] as number

      // 频谱高度（2.4x 提升）
      let h = (bin / 255) * amplitude * HEIGHT_SCALE

      // 高频（> 200Hz ≈ 前 5% bin）顶点高度 × 2
      if (binIndex < highFreqBin) {
        h *= HIGH_FREQ_BOOST
      }

      // 节拍波纹：sin(distance*2 - time*8) * beatIntensity * 5
      if (rippleActive) {
        const vx = positionAttr.getX(i)
        const vy = positionAttr.getY(i)
        const dist = Math.sqrt(vx * vx + vy * vy)
        const phase = dist * RIPPLE_WAVE_FREQ - (now * 0.001) * RIPPLE_WAVE_SPEED
        const envelope = Math.max(0, 1 - dist / RIPPLE_FALLOFF)
        h += Math.sin(phase) * beatIntensity * RIPPLE_AMPLITUDE * envelope
      }

      positionAttr.setZ(i, h)

      // 顶点颜色：按归一化高度映射到调色板
      const tNorm = Math.min(1, h / (HEIGHT_SCALE * Math.max(0.001, amplitude)))
      const [r, g, b] = paletteColorRGB(colorMode, tNorm)
      colorAttr.setXYZ(i, r, g, b)
    }
    positionAttr.needsUpdate = true
    colorAttr.needsUpdate = true
    geometry.computeVertexNormals()

    // 7) 晶体爆发（0→8→0 三角波，300ms）
    for (let i = 0; i < CRYSTAL_COUNT; i += 1) {
      const cs = crystalStates[i]!
      let height = 0
      if (cs.active) {
        const elapsed = now - cs.burstStart
        if (elapsed < CRYSTAL_BURST_MS) {
          const t = elapsed / CRYSTAL_BURST_MS
          // 三角波包络：0→1→0
          const envelope = t < 0.5 ? t * 2 : 2 * (1 - t)
          height = envelope * cs.peakHeight
        } else {
          cs.active = false
        }
      }
      dummy.position.set(cs.x, 0, cs.z)
      dummy.rotation.set(0, cs.rotY, 0)
      dummy.scale.set(1, Math.max(0.001, height), 1)
      dummy.updateMatrix()
      crystals.setMatrixAt(i, dummy.matrix)
    }
    crystals.instanceMatrix.needsUpdate = true

    // 8) 光照脉冲：1 → 3 → 1（300ms 三角波）
    const beatAgeMs = now - lastBeatTime
    if (beatAgeMs < BEAT_LIGHT_DURATION_MS) {
      const t = beatAgeMs / BEAT_LIGHT_DURATION_MS
      if (t < 0.5) {
        directional.intensity =
          BASE_LIGHT_INTENSITY +
          (BEAT_LIGHT_INTENSITY - BASE_LIGHT_INTENSITY) * (t / 0.5)
      } else {
        directional.intensity =
          BEAT_LIGHT_INTENSITY -
          (BEAT_LIGHT_INTENSITY - BASE_LIGHT_INTENSITY) * ((t - 0.5) / 0.5)
      }
    } else if (directional.intensity !== BASE_LIGHT_INTENSITY) {
      directional.intensity = BASE_LIGHT_INTENSITY
    }

    // 9) 菲涅尔强度随节拍脉动（地形青色边缘更亮）
    fresnelUniforms.uFresnelIntensity.value = 0.9 + beatIntensity * 1.2

    // 10) OrbitControls 空闲 3 秒后自动绕 Y 轴旋转
    const idleMs = now - lastInteractionTime
    if (idleMs > AUTO_ROTATE_DELAY_MS && delta > 0) {
      const angle = AUTO_ROTATE_SPEED * delta
      const cosA = Math.cos(angle)
      const sinA = Math.sin(angle)
      const x = camera.position.x
      const z = camera.position.z
      camera.position.x = x * cosA - z * sinA
      camera.position.z = x * sinA + z * cosA
    }
    controls.update()
  }

  /* === 销毁 === */

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true

    // 解除 OrbitControls 事件监听（关键：避免切换模式后遗留）
    controls.removeEventListener('start', onUserStart)
    controls.dispose()

    scene.remove(mesh)
    scene.remove(ambient)
    scene.remove(directional)
    scene.remove(fillLight)
    scene.remove(crystals)

    geometry.dispose()
    material.dispose()
    crystalGeo.dispose()
    crystalMat.dispose()
  }

  const getControls = (): OrbitControls | null => (disposed ? null : controls)

  return { update, dispose, getControls }
}
