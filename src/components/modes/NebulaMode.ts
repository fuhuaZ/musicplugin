/* ============================================================
   NebulaMode — "Genesis Pulse" 宇宙起源主题
   - 1 个明亮中心核 (Mesh + ShaderMaterial) 半径 0.5->2.0 随音量脉动
   - 3 层独立粒子轨道 (Points x 3) 共享 GLSL 字符串
     内层 high-freq: 高速旋转 + 白色/金色
     中层 mid-freq:  中速旋转 + 紫色/品红
     外层 low-freq:  慢速旋转 + 青色/蓝色
   - 中心核颜色在 3 个调色板色之间循环 (1.5s/次)
   - 节拍触发外层粒子向外爆发 >= 0.5 单位,200ms 内弹回
   - 鼠标在中心时吸引粒子,偏离时排斥 (增强强度)
   - 全部 GPU 端更新,无 CPU 粒子循环
   - 频率数据通过 R8 DataTexture 上传,顶点着色器采样
   - 效果 { flash, shake, burst } 由 useBeatEffects 注入
   ============================================================ */

import {
  AdditiveBlending,
  BackSide,
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  FrontSide,
  IcosahedronGeometry,
  Mesh,
  NearestFilter,
  ClampToEdgeWrapping,
  Points,
  RedFormat,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  UnsignedByteType,
} from 'three'

import { paletteColorRGB, type ColorMode } from '../../utils/colors'

/** Minimal contract — frequency data is passed via update() args,
 *  but the analyzer handle lets us size the frequency texture once. */
export interface AudioAnalyzerLike {
  update: () => void
  getAnalyser: () => AnalyserNode | null
}

/** Optional beat-driven effect state injected by useBeatEffects */
export interface NebulaEffects {
  flash: number
  shake: { x: number; y: number }
  burst: number
}

export interface NebulaModeHandle {
  update: (
    frequencyData: Uint8Array,
    waveformData: Uint8Array,
    volume: number,
    beat: boolean,
    beatIntensity: number,
    sensitivity: number,
    colorMode: ColorMode,
    dt: number,
    mouseX: number,
    mouseY: number,
    effects?: NebulaEffects,
  ) => void
  dispose: () => void
}

/* -------- Tunables -------- */

const PARTICLES_PER_LAYER = 3000 // 9000 total, within [6000, 9000]
const DEFAULT_BIN_COUNT = 1024 // AnalyserNode.fftSize/2 when fftSize = 2048
const BEAT_BURST_WINDOW = 0.5 // seconds
const OUTER_BURST_DISPLACEMENT = 0.55 // world units (>= 0.5 spec)
const INNER_BURST_DISPLACEMENT = 0.35
const MID_BURST_DISPLACEMENT = (OUTER_BURST_DISPLACEMENT + INNER_BURST_DISPLACEMENT) * 0.5
const CORE_CYCLE_PERIOD = 1.5 // seconds per palette stop
const MOUSE_RADIUS = 2.4 // world units
const MOUSE_CENTER_THRESHOLD = 0.3 // |NDC| below this -> attract

/** Per-layer orbital radii. */
const LAYER_RADIUS: readonly number[] = [3.2, 2.0, 1.05]
const LAYER_RADIUS_JITTER: readonly number[] = [0.45, 0.32, 0.18]
/** Frequency-band mapping: [start, end] in normalised FFT space [0, 1]. */
const LAYER_FREQ_BAND: ReadonlyArray<readonly [number, number]> = [
  [0.0, 0.18],   // low  -> outer
  [0.18, 0.55],  // mid  -> middle
  [0.55, 1.0],   // high -> inner
]
/** Per-layer orbital speed multiplier (outer slowest, inner fastest). */
const LAYER_SPEED: readonly number[] = [0.06, 0.14, 0.28]
/** Per-layer tilt phase offset (radians) so shells are non-coplanar. */
const LAYER_TILT: readonly number[] = [0.0, 0.45, 0.9]
/** Palette sample offset per layer. */
const LAYER_PALETTE_T: readonly number[] = [0.9, 0.55, 0.12]
const LAYER_ACCENT_T: readonly number[] = [0.0, 0.32, 0.08]
const LAYER_SIZE_SCALE: readonly number[] = [0.95, 0.85, 0.72]

/* -------- Helpers -------- */

const DEFAULT_EFFECTS: NebulaEffects = { flash: 0, shake: { x: 0, y: 0 }, burst: 0 }

/** Look up the analyser FFT bin count, falling back to a sensible default. */
const queryBinCount = (audioCtx: AudioAnalyzerLike): number => {
  const a = audioCtx.getAnalyser()
  if (a && typeof a.frequencyBinCount === 'number' && a.frequencyBinCount > 0) {
    return a.frequencyBinCount
  }
  return DEFAULT_BIN_COUNT
}

/* -------- Uniform value types (strict, no any) -------- */

interface Vec2 { x: number; y: number }
interface Vec3 { x: number; y: number; z: number }
interface BoundingSphereShape {
  center: { x: number; y: number; z: number }
  radius: number
}

/* -------- Shaders -------- */

const CORE_VERTEX_SHADER = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vViewDir;
  void main() {
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`

const CORE_FRAGMENT_SHADER = /* glsl */ `
  #define CYCLE_PERIOD ${CORE_CYCLE_PERIOD.toFixed(6)}
  precision highp float;
  uniform float uTime;
  uniform float uVolume;
  uniform float uBeat;
  uniform float uLastBeatTime;
  uniform vec3  uCoreA;
  uniform vec3  uCoreB;
  uniform vec3  uCoreC;
  uniform float uFlash;
  varying vec3 vNormal;
  varying vec3 vViewDir;
  void main() {
    float ndv = clamp(dot(normalize(vNormal), normalize(vViewDir)), 0.0, 1.0);
    float fresnel = pow(1.0 - ndv, 2.2);
    float core = pow(ndv, 1.2);

    // Color cycle through 3 palette stops, one every CYCLE_PERIOD seconds
    float cycleT = mod(uTime, 3.0 * CYCLE_PERIOD);
    vec3 cycleColor;
    if (cycleT < CYCLE_PERIOD) {
      cycleColor = mix(uCoreA, uCoreB, cycleT / CYCLE_PERIOD);
    } else if (cycleT < 2.0 * CYCLE_PERIOD) {
      cycleColor = mix(uCoreB, uCoreC, (cycleT - CYCLE_PERIOD) / CYCLE_PERIOD);
    } else {
      cycleColor = mix(uCoreC, uCoreA, (cycleT - 2.0 * CYCLE_PERIOD) / CYCLE_PERIOD);
    }

    // Beat hot spike
    float beatAge = max(0.0, uTime - uLastBeatTime);
    float beatEnv = exp(-beatAge * 4.0) * (1.0 - step(0.6, beatAge));
    float beatHot = beatEnv * uBeat * 2.5;

    // Volume-driven brightness (sqrt curve)
    float volBoost = 0.6 + sqrt(uVolume) * 1.4;

    // White-hot center + colored rim glow
    vec3 hot = vec3(1.0, 0.95, 0.85);
    vec3 col = mix(cycleColor, hot, clamp(core * 0.85 + beatHot, 0.0, 1.0));
    col *= (1.0 + volBoost * 0.6 + beatHot);

    // Soft fresnel halo
    col += cycleColor * fresnel * 1.4;

    // White flash on extreme beats
    col += vec3(uFlash) * 0.6;

    gl_FragColor = vec4(col, 1.0);
  }
`

const PARTICLE_VERTEX_SHADER = /* glsl */ `
  #define BEAT_BURST_WINDOW ${BEAT_BURST_WINDOW.toFixed(6)}
  #define MOUSE_RADIUS ${MOUSE_RADIUS.toFixed(6)}
  #define MOUSE_CENTER_OUTER ${(MOUSE_CENTER_THRESHOLD + 0.05).toFixed(6)}
  #define MOUSE_CENTER_INNER ${(MOUSE_CENTER_THRESHOLD - 0.15).toFixed(6)}
  attribute float aRadius;
  attribute float aSeed;
  attribute float aFreqIndex;
  attribute float aSpinSpeed;
  attribute float aSizeBase;
  attribute float aColorMix;

  uniform float uTime;
  uniform float uVolume;
  uniform float uSensitivity;
  uniform float uBeat;
  uniform float uLastBeatTime;
  uniform float uFlash;
  uniform float uBurst;
  uniform float uBurstDisplacement;
  uniform vec2  uShake;
  uniform vec2  uMouse;
  uniform float uMouseStrength;
  uniform vec3  uPalette;
  uniform vec3  uAccent;
  uniform float uLayerRadius;
  uniform float uLayerSpeed;
  uniform float uLayerTilt;
  uniform sampler2D uFreqTex;
  uniform float uPixelRatio;

  varying vec3  vColor;
  varying float vAlpha;
  varying float vSeed;

  vec3 rotateY(vec3 v, float a) {
    float c = cos(a);
    float s = sin(a);
    return vec3(c * v.x + s * v.z, v.y, -s * v.x + c * v.z);
  }

  vec3 rotateAxis(vec3 v, vec3 axis, float a) {
    float c = cos(a);
    float s = sin(a);
    return v * c + cross(axis, v) * s + axis * dot(axis, v) * (1.0 - c);
  }

  void main() {
    vSeed = aSeed;

    // Per-particle frequency sample - R8 texture normalised to [0, 1]
    float freq = texture2D(uFreqTex, vec2(aFreqIndex, 0.5)).r;

    // Per-particle phase for organic breathing
    float phase = uTime * 0.5 + aSeed * 6.28318530718;

    // Layer-specific orbital spin (outer slowest, inner fastest)
    float spin = uTime * (uLayerSpeed + aSpinSpeed * 0.08) + aSeed * 12.566;

    // Base unit-sphere position -> spin around Y, then tilt around Z
    vec3 base = position;
    vec3 spun = rotateY(base, spin);
    spun = rotateAxis(spun, vec3(0.0, 0.0, 1.0), uLayerTilt + sin(uTime * 0.05 + aSeed) * 0.1);

    // Radius pulsation: base + frequency + volume + organic wobble
    float wobble = sin(phase) * 0.05 + cos(phase * 1.7) * 0.04;
    float radius = aRadius * (1.0 + freq * 0.5 + uVolume * 0.25 + wobble);
    radius *= (1.0 + uBeat * 0.4);

    vec3 worldPos = spun * radius;

    // ---- Beat-burst envelope: 0.5s window, sin(pi*t) rebound ----
    float beatAge = max(0.0, uTime - uLastBeatTime);
    float phase01 = clamp(beatAge / BEAT_BURST_WINDOW, 0.0, 1.0);
    float envGate = 1.0 - step(BEAT_BURST_WINDOW, beatAge);
    float burstEnv = sin(phase01 * 3.14159265) * envGate;
    // Outward displacement >= 0.5 world units (outer layer baseline 0.55)
    float burstDist = uBurstDisplacement * burstEnv * (0.5 + uBurst * 0.5);
    worldPos += normalize(spun + vec3(0.0001)) * burstDist;

    // External beat-burst uniform from useBeatEffects (additive, smooth)
    worldPos += normalize(spun + vec3(0.0001)) * uBurst * 0.5;

    // Camera-shake offset (per-frame jitter injected by useBeatEffects)
    worldPos.xy += uShake;

    // ---- Mouse interaction: attract at center, repel when off-center ----
    vec3 mouseWorld = vec3(uMouse.x * 4.0, uMouse.y * 3.0, 0.0);
    vec3 fromMouse = worldPos - mouseWorld;
    float mouseDist = length(fromMouse);
    float mouseCenterDist = length(uMouse);
    // attractWeight: 1 when mouse is centered, 0 when far
    float attractWeight = smoothstep(MOUSE_CENTER_OUTER, MOUSE_CENTER_INNER, mouseCenterDist);
    // sign: +1 attract, -1 repel
    float sign = mix(-1.0, 1.0, attractWeight);
    if (mouseDist < MOUSE_RADIUS && mouseDist > 0.0001) {
      float falloff = 1.0 - mouseDist / MOUSE_RADIUS;
      float strength = falloff * falloff * (3.0 - 2.0 * falloff);
      // Enhanced displacement (was 0.9, now 1.8) for the new design spec
      worldPos -= normalize(fromMouse) * strength * sign * uMouseStrength * 1.8;
    }

    vec4 mvPos = modelViewMatrix * vec4(worldPos, 1.0);
    gl_Position = projectionMatrix * mvPos;

    // Particle size: 8 + volume * 6 (boosted 2-3x over legacy 4 + volume*2)
    float baseSize = 8.0 + uVolume * 6.0;
    float audioBoost = 1.0 + freq * 1.8 + uBeat * 0.8;
    float distFactor = 360.0 / max(0.001, -mvPos.z);
    gl_PointSize = aSizeBase * baseSize * distFactor * uPixelRatio * audioBoost
      * (0.7 + uSensitivity * 0.6);

    // Color: per-layer palette blended with accent by audio + per-particle mix
    float colorBoost = 0.6 + freq * 0.9 + aColorMix * 0.4;
    vColor = mix(uPalette, uAccent, freq * 0.7 + aColorMix * 0.3) * colorBoost;

    // White flash on extreme beats
    vColor += vec3(uFlash);

    // Alpha modulated by audio energy
    float alphaBase = 0.55 + uVolume * 0.25;
    vAlpha = alphaBase * (0.55 + freq * 0.75 + uBeat * 0.3);
  }
`

const PARTICLE_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  varying vec3  vColor;
  varying float vAlpha;
  varying float vSeed;
  void main() {
    // Soft circular particle - no external texture, computed in-shader
    vec2 uv = gl_PointCoord - vec2(0.5);
    float d = length(uv);
    if (d > 0.5) discard;
    float edge = 1.0 - d * 2.0;
    float alpha = edge * edge;
    float core = pow(edge, 5.5);
    float flicker = 0.85 + 0.15 * sin(vSeed * 31.0);
    vec3 col = vColor * flicker + core * 0.75;
    gl_FragColor = vec4(col, alpha * vAlpha);
  }
`

const HALO_VERTEX_SHADER = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vViewDir;
  void main() {
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`

const HALO_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  uniform float uTime;
  uniform float uVolume;
  uniform vec3  uCoreB;
  varying vec3 vNormal;
  varying vec3 vViewDir;
  void main() {
    float ndv = clamp(dot(normalize(vNormal), normalize(vViewDir)), 0.0, 1.0);
    // Backside: ndv is high at silhouette - invert for halo glow
    float halo = pow(1.0 - ndv, 3.0);
    float pulse = 0.6 + 0.4 * sin(uTime * 1.2);
    vec3 col = uCoreB * halo * (0.9 + sqrt(uVolume) * 1.2) * pulse;
    gl_FragColor = vec4(col, halo * 0.8);
  }
`

/* -------- Layer config type -------- */

interface LayerConfig {
  layerIdx: 0 | 1 | 2
  paletteT: number
  accentT: number
  radius: number
  radiusJitter: number
  speed: number
  tilt: number
  burstDisplacement: number
  sizeScale: number
}

/* -------- Public API -------- */

/**
 * Create a GPU-driven "Genesis Pulse" nebula and add it to the scene.
 *
 *   - update(...)   : push audio + visual state into shader uniforms
 *   - dispose()     : release GPU resources and remove listeners
 */
export const createNebula = (
  scene: Scene,
  audioCtx: AudioAnalyzerLike,
): NebulaModeHandle => {
  const binCount = queryBinCount(audioCtx)

  /* ---- Frequency texture: R8 1D, uploaded per frame ---- */
  const freqData = new Uint8Array(Math.max(1, binCount))
  const freqTex = new DataTexture(
    freqData,
    freqData.length,
    1,
    RedFormat,
    UnsignedByteType,
  )
  freqTex.magFilter = NearestFilter
  freqTex.minFilter = NearestFilter
  freqTex.wrapS = ClampToEdgeWrapping
  freqTex.wrapT = ClampToEdgeWrapping
  freqTex.generateMipmaps = false
  freqTex.needsUpdate = true

  /* ---- Helper: build a single particle layer (Points + material + uniforms) ---- */
  const buildLayer = (cfg: LayerConfig): {
    points: Points
    geometry: BufferGeometry
    material: ShaderMaterial
  } => {
    const positions = new Float32Array(PARTICLES_PER_LAYER * 3)
    const aRadius = new Float32Array(PARTICLES_PER_LAYER)
    const aSeed = new Float32Array(PARTICLES_PER_LAYER)
    const aFreqIndex = new Float32Array(PARTICLES_PER_LAYER)
    const aSpinSpeed = new Float32Array(PARTICLES_PER_LAYER)
    const aSizeBase = new Float32Array(PARTICLES_PER_LAYER)
    const aColorMix = new Float32Array(PARTICLES_PER_LAYER)

    // Fibonacci sphere gives an even unit-sphere distribution
    const goldenAngle = Math.PI * (3 - Math.sqrt(5))
    for (let i = 0; i < PARTICLES_PER_LAYER; i += 1) {
      const y = 1 - (i / Math.max(1, PARTICLES_PER_LAYER - 1)) * 2
      const ringRadius = Math.sqrt(Math.max(0, 1 - y * y))
      const theta = goldenAngle * i
      positions[i * 3 + 0] = Math.cos(theta) * ringRadius
      positions[i * 3 + 1] = y
      positions[i * 3 + 2] = Math.sin(theta) * ringRadius

      aRadius[i] = cfg.radius + (Math.random() - 0.5) * 2 * cfg.radiusJitter
      aSeed[i] = Math.random()

      const band = LAYER_FREQ_BAND[cfg.layerIdx] ?? ([0, 1] as const)
      aFreqIndex[i] = band[0] + Math.random() * (band[1] - band[0])
      aSpinSpeed[i] = (Math.random() - 0.5) * 2
      aSizeBase[i] = cfg.sizeScale * (0.85 + Math.random() * 0.3)
      aColorMix[i] = Math.random()
    }

    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(positions, 3))
    geometry.setAttribute('aRadius', new BufferAttribute(aRadius, 1))
    geometry.setAttribute('aSeed', new BufferAttribute(aSeed, 1))
    geometry.setAttribute('aFreqIndex', new BufferAttribute(aFreqIndex, 1))
    geometry.setAttribute('aSpinSpeed', new BufferAttribute(aSpinSpeed, 1))
    geometry.setAttribute('aSizeBase', new BufferAttribute(aSizeBase, 1))
    geometry.setAttribute('aColorMix', new BufferAttribute(aColorMix, 1))

    // Generous manual bounding sphere so the pulse-expanded nebula is never culled
    const bs: BoundingSphereShape = { center: { x: 0, y: 0, z: 0 }, radius: 12 }
    Object.defineProperty(geometry, 'boundingSphere', {
      configurable: true,
      enumerable: true,
      get: (): BoundingSphereShape => bs,
    })
    geometry.computeBoundingSphere = (): BoundingSphereShape => bs
    geometry.computeBoundingSphere()

    const [pr, pg, pb] = paletteColorRGB('neon', cfg.paletteT)
    const [ar, ag, ab] = paletteColorRGB('neon', cfg.accentT)

    const material = new ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uVolume: { value: 0 },
        uSensitivity: { value: 1 },
        uBeat: { value: 0 },
        uLastBeatTime: { value: -10 },
        uFlash: { value: 0 },
        uBurst: { value: 0 },
        uBurstDisplacement: { value: cfg.burstDisplacement },
        uShake: { value: { x: 0, y: 0 } as Vec2 },
        uMouse: { value: { x: 0, y: 0 } as Vec2 },
        uMouseStrength: { value: 1 },
        uPalette: { value: { x: pr, y: pg, z: pb } as Vec3 },
        uAccent: { value: { x: ar, y: ag, z: ab } as Vec3 },
        uLayerRadius: { value: cfg.radius },
        uLayerSpeed: { value: cfg.speed },
        uLayerTilt: { value: cfg.tilt },
        uFreqTex: { value: freqTex },
        uPixelRatio: {
          value: Math.min(
            typeof window !== 'undefined' ? window.devicePixelRatio : 1,
            2,
          ),
        },
      },
      vertexShader: PARTICLE_VERTEX_SHADER,
      fragmentShader: PARTICLE_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: AdditiveBlending,
    })

    const points = new Points(geometry, material)
    points.frustumCulled = false
    points.name = `NebulaMode.layer${cfg.layerIdx}`
    return { points, geometry, material }
  }

  /* ---- Build 3 layers ---- */
  // Layer 0 (outer / low freq) — cyan & blue, slow spin, big radial burst
  const layer0 = buildLayer({
    layerIdx: 0,
    paletteT: LAYER_PALETTE_T[0] ?? 0.9,
    accentT: LAYER_ACCENT_T[0] ?? 0.0,
    radius: LAYER_RADIUS[0] ?? 3.2,
    radiusJitter: LAYER_RADIUS_JITTER[0] ?? 0.45,
    speed: LAYER_SPEED[0] ?? 0.06,
    tilt: LAYER_TILT[0] ?? 0.0,
    burstDisplacement: OUTER_BURST_DISPLACEMENT,
    sizeScale: LAYER_SIZE_SCALE[0] ?? 0.95,
  })
  // Layer 1 (mid / mid freq) — violet & magenta, medium spin
  const layer1 = buildLayer({
    layerIdx: 1,
    paletteT: LAYER_PALETTE_T[1] ?? 0.55,
    accentT: LAYER_ACCENT_T[1] ?? 0.32,
    radius: LAYER_RADIUS[1] ?? 2.0,
    radiusJitter: LAYER_RADIUS_JITTER[1] ?? 0.32,
    speed: LAYER_SPEED[1] ?? 0.14,
    tilt: LAYER_TILT[1] ?? 0.45,
    burstDisplacement: MID_BURST_DISPLACEMENT,
    sizeScale: LAYER_SIZE_SCALE[1] ?? 0.85,
  })
  // Layer 2 (inner / high freq) — white & gold, fastest spin
  const layer2 = buildLayer({
    layerIdx: 2,
    paletteT: LAYER_PALETTE_T[2] ?? 0.12,
    accentT: LAYER_ACCENT_T[2] ?? 0.08,
    radius: LAYER_RADIUS[2] ?? 1.05,
    radiusJitter: LAYER_RADIUS_JITTER[2] ?? 0.18,
    speed: LAYER_SPEED[2] ?? 0.28,
    tilt: LAYER_TILT[2] ?? 0.9,
    burstDisplacement: INNER_BURST_DISPLACEMENT,
    sizeScale: LAYER_SIZE_SCALE[2] ?? 0.72,
  })

  scene.add(layer0.points, layer1.points, layer2.points)

  /* ---- Central core: bright sphere driven by volume (0.5 -> 2.0 radius) ---- */
  const [caR, caG, caB] = paletteColorRGB('neon', 0.05)  // near-white
  const [cbR, cbG, cbB] = paletteColorRGB('neon', 0.5)   // violet
  const [ccR, ccG, ccB] = paletteColorRGB('neon', 0.95)  // magenta

  const coreMaterial = new ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uVolume: { value: 0 },
      uBeat: { value: 0 },
      uLastBeatTime: { value: -10 },
      uFlash: { value: 0 },
      uCoreA: { value: { x: caR, y: caG, z: caB } as Vec3 },
      uCoreB: { value: { x: cbR, y: cbG, z: cbB } as Vec3 },
      uCoreC: { value: { x: ccR, y: ccG, z: ccB } as Vec3 },
    },
    vertexShader: CORE_VERTEX_SHADER,
    fragmentShader: CORE_FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    side: FrontSide,
    blending: AdditiveBlending,
  })

  // IcosahedronGeometry gives a smooth sphere with a small vertex count
  const coreGeometry = new IcosahedronGeometry(1, 5)
  const coreMesh = new Mesh(coreGeometry, coreMaterial)
  coreMesh.name = 'NebulaMode.core'
  coreMesh.frustumCulled = false
  coreMesh.renderOrder = -1
  scene.add(coreMesh)

  /* ---- Halo: backside-rendered slightly larger sphere for outer bloom ---- */
  const [haR, haG, haB] = paletteColorRGB('neon', 0.5)
  const haloMaterial = new ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uVolume: { value: 0 },
      uCoreB: { value: { x: haR, y: haG, z: haB } as Vec3 },
    },
    vertexShader: HALO_VERTEX_SHADER,
    fragmentShader: HALO_FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    side: BackSide,
    blending: AdditiveBlending,
  })
  const haloGeometry = new SphereGeometry(1.6, 48, 48)
  const haloMesh = new Mesh(haloGeometry, haloMaterial)
  haloMesh.name = 'NebulaMode.halo'
  haloMesh.frustumCulled = false
  haloMesh.renderOrder = -2
  scene.add(haloMesh)

  /* ---- State ---- */
  let elapsed = 0
  let lastColorMode: ColorMode = 'neon'
  let lastBeatTime = -10
  let disposed = false

  /* ---- Update ---- */
  const update = (
    frequencyData: Uint8Array,
    _waveformData: Uint8Array,
    volume: number,
    beat: boolean,
    beatIntensity: number,
    sensitivity: number,
    colorMode: ColorMode,
    dt: number,
    mouseX: number,
    mouseY: number,
    effects?: NebulaEffects,
  ): void => {
    if (disposed) return

    elapsed += dt
    const clampedVolume = Math.max(0, Math.min(1, volume))
    const clampedSens = Math.max(0, Math.min(1, sensitivity))
    const beatValue = beat ? Math.max(0, Math.min(1, beatIntensity)) : 0

    // Beat trigger: record timestamp so vertex shaders can render the
    // sin(pi*t) envelope that pushes particles out and back within 500ms.
    if (beat && beatValue > 0) {
      lastBeatTime = elapsed
    }

    // -- Upload frequency data as R8 texture (shared across all 3 layers) --
    const dst = freqTex.image.data as Uint8Array
    const src = frequencyData
    const copyLen = Math.min(src.length, dst.length)
    if (copyLen > 0) {
      dst.set(src.subarray(0, copyLen))
      if (dst.length > copyLen) dst.fill(0, copyLen)
    } else {
      dst.fill(0)
    }
    freqTex.needsUpdate = true

    // -- Palette: refresh per-layer palette + accent + core cycle when mode changes --
    if (colorMode !== lastColorMode) {
      const layerPaletteEntries: ReadonlyArray<{
        layer: { material: ShaderMaterial }
        paletteT: number
        accentT: number
      }> = [
        { layer: layer0, paletteT: LAYER_PALETTE_T[0] ?? 0.9, accentT: LAYER_ACCENT_T[0] ?? 0.0 },
        { layer: layer1, paletteT: LAYER_PALETTE_T[1] ?? 0.55, accentT: LAYER_ACCENT_T[1] ?? 0.32 },
        { layer: layer2, paletteT: LAYER_PALETTE_T[2] ?? 0.12, accentT: LAYER_ACCENT_T[2] ?? 0.08 },
      ]
      for (const entry of layerPaletteEntries) {
        const [pr2, pg2, pb2] = paletteColorRGB(colorMode, entry.paletteT)
        const [ar2, ag2, ab2] = paletteColorRGB(colorMode, entry.accentT)
        const u = entry.layer.material.uniforms
        const palette = u.uPalette.value as Vec3
        const accent = u.uAccent.value as Vec3
        palette.x = pr2
        palette.y = pg2
        palette.z = pb2
        accent.x = ar2
        accent.y = ag2
        accent.z = ab2
      }
      const [caR2, caG2, caB2] = paletteColorRGB(colorMode, 0.05)
      const [cbR2, cbG2, cbB2] = paletteColorRGB(colorMode, 0.5)
      const [ccR2, ccG2, ccB2] = paletteColorRGB(colorMode, 0.95)
      const coreA = coreMaterial.uniforms.uCoreA.value as Vec3
      const coreB = coreMaterial.uniforms.uCoreB.value as Vec3
      const coreC = coreMaterial.uniforms.uCoreC.value as Vec3
      coreA.x = caR2
      coreA.y = caG2
      coreA.z = caB2
      coreB.x = cbR2
      coreB.y = cbG2
      coreB.z = cbB2
      coreC.x = ccR2
      coreC.y = ccG2
      coreC.z = ccB2
      const haloB = haloMaterial.uniforms.uCoreB.value as Vec3
      haloB.x = cbR2
      haloB.y = cbG2
      haloB.z = cbB2
      lastColorMode = colorMode
    }

    // -- Beat effects (with safe defaults) --
    const fx = effects ?? DEFAULT_EFFECTS

    // -- Per-layer uniform push --
    for (const layer of [layer0, layer1, layer2]) {
      const u = layer.material.uniforms
      const uTime = u.uTime as { value: number }
      const uVolume = u.uVolume as { value: number }
      const uBeat = u.uBeat as { value: number }
      const uSens = u.uSensitivity as { value: number }
      const uLastBeat = u.uLastBeatTime as { value: number }
      const uFlash = u.uFlash as { value: number }
      const uBurst = u.uBurst as { value: number }
      const uShake = u.uShake.value as Vec2
      const uMouse = u.uMouse.value as Vec2
      const uMouseStr = u.uMouseStrength as { value: number }

      uTime.value = elapsed
      uVolume.value = clampedVolume
      uBeat.value = beatValue
      uSens.value = clampedSens
      uLastBeat.value = lastBeatTime
      uFlash.value = fx.flash
      uBurst.value = fx.burst
      uShake.x = fx.shake.x
      uShake.y = fx.shake.y
      uMouse.x = mouseX
      uMouse.y = mouseY
      uMouseStr.value = 1 + clampedSens * 0.8
    }

    // -- Core uniforms --
    {
      const u = coreMaterial.uniforms
      const uTime = u.uTime as { value: number }
      const uVolume = u.uVolume as { value: number }
      const uBeat = u.uBeat as { value: number }
      const uLastBeat = u.uLastBeatTime as { value: number }
      const uFlash = u.uFlash as { value: number }
      uTime.value = elapsed
      uVolume.value = clampedVolume
      uBeat.value = beatValue
      uLastBeat.value = lastBeatTime
      uFlash.value = fx.flash
    }

    // -- Halo uniforms --
    {
      const u = haloMaterial.uniforms
      const uTime = u.uTime as { value: number }
      const uVolume = u.uVolume as { value: number }
      uTime.value = elapsed
      uVolume.value = clampedVolume
    }

    // -- Core radius: 0.5 + sqrt(volume) * 1.5 (matches the 0.5 -> 2.0 spec) --
    const coreScale = 0.5 + Math.sqrt(clampedVolume) * 1.5
    coreMesh.scale.setScalar(coreScale)
    haloMesh.scale.setScalar(coreScale * 1.6) // halo rides on the same pulse
  }

  /* ---- Dispose ---- */
  const dispose = (): void => {
    if (disposed) return
    disposed = true

    // Detach all three particles layers + the core + the halo
    for (const layer of [layer0, layer1, layer2]) {
      scene.remove(layer.points)
      layer.geometry.dispose()
      layer.material.dispose()
    }
    scene.remove(coreMesh)
    scene.remove(haloMesh)
    coreGeometry.dispose()
    coreMaterial.dispose()
    haloGeometry.dispose()
    haloMaterial.dispose()
    freqTex.dispose()
  }

  return { update, dispose }
}
