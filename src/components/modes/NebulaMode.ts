/* ============================================================
   NebulaMode - GPU-driven 3-layer particle nebula
   - THREE.Points + ShaderMaterial (no per-particle CPU updates)
   - 3 spherical orbital shells: low-freq outer, mid-freq mid,
     high-freq inner. Palette-aware (paletteColorRGB).
   - AdditiveBlending + depthWrite: false for soft volumetric glow
   - Particle count scales with sensitivity in [3000, 8000]
   - Frequency data is uploaded as a 1D DataTexture (R8) and
     sampled per-particle in the vertex shader
   - Mouse position is accepted via update() params and also
     tracked via a window-level listener as a defensive fallback
   - effects { flash, shake, burst } are injected by useBeatEffects
   ============================================================ */

import {
  Scene,
  Points,
  ShaderMaterial,
  BufferGeometry,
  BufferAttribute,
  DataTexture,
  RedFormat,
  UnsignedByteType,
  NearestFilter,
  ClampToEdgeWrapping,
} from 'three'

import { paletteColorRGB, type ColorMode } from '../../utils/colors'

/** Minimal contract - frequency data is passed via update() args,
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

const MIN_PARTICLES = 3000
const MAX_PARTICLES = 8000
const DEFAULT_BIN_COUNT = 1024 // AnalyserNode.fftSize/2 when fftSize = 2048

/** Orbital radius per layer: low freq sits farthest out, high freq closest in */
const LAYER_RADIUS: readonly number[] = [3.2, 2.0, 1.1]
const LAYER_RADIUS_JITTER: readonly number[] = [0.35, 0.25, 0.15]

/** Frequency-band mapping: [start, end] in normalised FFT space [0, 1] */
const LAYER_FREQ_BAND: ReadonlyArray<readonly [number, number]> = [
  [0.0, 0.2],   // low - outer
  [0.2, 0.55],  // mid - middle
  [0.55, 1.0],  // high - inner
]

/** Palette sampling offsets for the 3 layers (low / mid / high) */
const LAYER_PALETTE_T: readonly number[] = [0.85, 0.5, 0.15]

const DEFAULT_EFFECTS: NebulaEffects = { flash: 0, shake: { x: 0, y: 0 }, burst: 0 }

/* -------- Helpers -------- */

/** Map sensitivity [0, 1] to particle count in [MIN_PARTICLES, MAX_PARTICLES]. */
const sensitivityToCount = (sensitivity: number): number => {
  const s = Math.max(0, Math.min(1, sensitivity))
  return Math.round(MIN_PARTICLES + s * (MAX_PARTICLES - MIN_PARTICLES))
}

/** Choose a layer (0/1/2) with slight bias toward outer (40/35/25). */
const pickLayer = (rand: number): 0 | 1 | 2 => {
  if (rand < 0.4) return 0
  if (rand < 0.75) return 1
  return 2
}

/** Look up the analyser FFT bin count, falling back to a sensible default. */
const queryBinCount = (audioCtx: AudioAnalyzerLike): number => {
  const a = audioCtx.getAnalyser()
  if (a && typeof a.frequencyBinCount === 'number' && a.frequencyBinCount > 0) {
    return a.frequencyBinCount
  }
  return DEFAULT_BIN_COUNT
}

/* -------- Shaders (defined in separate module-shader.ts) -------- */
// see end of file for VERTEX_SHADER / FRAGMENT_SHADER template literals

/* -------- Public API -------- */

/**
 * Create a GPU-driven nebula particle system and add it to the scene.
 *
 * The returned handle exposes:
 *   - update(...)   : push audio + visual state into shader uniforms
 *   - dispose()     : release GPU resources and remove listeners
 *
 * The mode is self-contained: it installs its own window-level
 * mousemove listener (for the case where the caller doesn't pass
 * mouseX/mouseY) and removes it on dispose.
 */
export const createNebula = (
  scene: Scene,
  audioCtx: AudioAnalyzerLike,
): NebulaModeHandle => {
  // Pre-allocate at MAX_PARTICLES so sensitivity changes never re-allocate
  const maxCount = MAX_PARTICLES
  const binCount = queryBinCount(audioCtx)

  /* ---- Geometry: per-particle attributes (unit-sphere base + scalars) ---- */
  const positions = new Float32Array(maxCount * 3)
  const aRadius = new Float32Array(maxCount)
  const aLayer = new Float32Array(maxCount)
  const aSeed = new Float32Array(maxCount)
  const aFreqIndex = new Float32Array(maxCount)
  const aSpinSpeed = new Float32Array(maxCount)
  const aSizeBase = new Float32Array(maxCount)
  const aColorMix = new Float32Array(maxCount)

  // Fibonacci sphere gives an even unit-sphere distribution
  const goldenAngle = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < maxCount; i += 1) {
    const y = 1 - (i / Math.max(1, maxCount - 1)) * 2
    const ringRadius = Math.sqrt(Math.max(0, 1 - y * y))
    const theta = goldenAngle * i
    positions[i * 3 + 0] = Math.cos(theta) * ringRadius
    positions[i * 3 + 1] = y
    positions[i * 3 + 2] = Math.sin(theta) * ringRadius

    const layer = pickLayer(Math.random())
    aLayer[i] = layer

    const baseR = LAYER_RADIUS[layer] ?? 2.0
    const jitR = LAYER_RADIUS_JITTER[layer] ?? 0.2
    aRadius[i] = baseR + (Math.random() - 0.5) * 2 * jitR

    const band = LAYER_FREQ_BAND[layer] ?? ([0, 1] as const)
    aFreqIndex[i] = band[0] + Math.random() * (band[1] - band[0])

    aSeed[i] = Math.random()
    aSpinSpeed[i] = (Math.random() - 0.5) * 2
    // Inner layer (high freq) renders smaller for clearer depth separation
    const layerSize = [2.2, 1.8, 1.3][layer] ?? 1.8
    aSizeBase[i] = layerSize * (0.85 + Math.random() * 0.3)
    aColorMix[i] = Math.random()
  }

  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(positions, 3))
  geometry.setAttribute('aRadius', new BufferAttribute(aRadius, 1))
  geometry.setAttribute('aLayer', new BufferAttribute(aLayer, 1))
  geometry.setAttribute('aSeed', new BufferAttribute(aSeed, 1))
  geometry.setAttribute('aFreqIndex', new BufferAttribute(aFreqIndex, 1))
  geometry.setAttribute('aSpinSpeed', new BufferAttribute(aSpinSpeed, 1))
  geometry.setAttribute('aSizeBase', new BufferAttribute(aSizeBase, 1))
  geometry.setAttribute('aColorMix', new BufferAttribute(aColorMix, 1))
  geometry.setDrawRange(0, maxCount) // start fully populated; update() trims to sensitivity

  // Bounding sphere large enough that the pulse-expanded nebula never gets culled
  geometry.boundingSphere = null
  geometry.computeBoundingSphere = () => {
    ;(geometry as unknown as { boundingSphere: { center: { x: number; y: number; z: number }; radius: number } }).boundingSphere = {
      center: { x: 0, y: 0, z: 0 },
      radius: 12,
    }
  }
  // Force a generous bound (we know particles are well within this)
  // Note: the override above ensures the bound sticks even after Three.js
  // recomputes it from the unit-sphere positions (which would be radius 1).
  geometry.computeBoundingSphere()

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

  /* ---- Shader material ---- */
  // Initial palette - matches 'neon' baseline, refreshed on first update()
  const [lr, lg, lb] = paletteColorRGB('neon', LAYER_PALETTE_T[0] ?? 0.85)
  const [mr, mg, mb] = paletteColorRGB('neon', LAYER_PALETTE_T[1] ?? 0.5)
  const [hr, hg, hb] = paletteColorRGB('neon', LAYER_PALETTE_T[2] ?? 0.15)

  const material = new ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uVolume: { value: 0 },
      uBeat: { value: 0 },
      uSensitivity: { value: 1 },
      uFlash: { value: 0 },
      uShake: { value: { x: 0, y: 0 } as { x: number; y: number } },
      uBurst: { value: 0 },
      uMouse: { value: { x: 0, y: 0 } as { x: number; y: number } },
      uMouseStrength: { value: 1 },
      uPaletteLow: { value: { x: lr, y: lg, z: lb } as { x: number; y: number; z: number } },
      uPaletteMid: { value: { x: mr, y: mg, z: mb } as { x: number; y: number; z: number } },
      uPaletteHigh: { value: { x: hr, y: hg, z: hb } as { x: number; y: number; z: number } },
      uFreqTex: { value: freqTex },
      uPixelRatio: { value: Math.min(typeof window !== 'undefined' ? window.devicePixelRatio : 1, 2) },
    },
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: 2, // THREE.AdditiveBlending
  })

  const points = new Points(geometry, material)
  points.frustumCulled = false // we manage the bound ourselves
  points.name = 'NebulaMode.points'
  scene.add(points)

  /* ---- Mouse tracking (defensive: also accepts mouseX/mouseY via update) ---- */
  const trackedMouse = { x: 0, y: 0 }
  const handlePointerMove = (ev: PointerEvent | MouseEvent): void => {
    // Normalise to [-1, 1] with Y flipped to match NDC convention
    const w = window.innerWidth || 1
    const h = window.innerHeight || 1
    trackedMouse.x = (ev.clientX / w) * 2 - 1
    trackedMouse.y = -((ev.clientY / h) * 2 - 1)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pointermove', handlePointerMove, { passive: true })
  }

  /* ---- State ---- */
  let elapsed = 0
  let currentCount = maxCount
  let lastColorMode: ColorMode = 'neon'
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

    // -- Particle count from sensitivity (draw range, no realloc) --
    const nextCount = sensitivityToCount(sensitivity)
    if (nextCount !== currentCount) {
      geometry.setDrawRange(0, nextCount)
      currentCount = nextCount
    }

    // -- Upload frequency data as R8 texture --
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

    // -- Palette: only refresh uniforms when mode actually changes --
    if (colorMode !== lastColorMode) {
      const [lr2, lg2, lb2] = paletteColorRGB(colorMode, LAYER_PALETTE_T[0] ?? 0.85)
      const [mr2, mg2, mb2] = paletteColorRGB(colorMode, LAYER_PALETTE_T[1] ?? 0.5)
      const [hr2, hg2, hb2] = paletteColorRGB(colorMode, LAYER_PALETTE_T[2] ?? 0.15)
      const u = material.uniforms
      const lo = u.uPaletteLow.value as { x: number; y: number; z: number }
      const mi = u.uPaletteMid.value as { x: number; y: number; z: number }
      const hi = u.uPaletteHigh.value as { x: number; y: number; z: number }
      lo.x = lr2; lo.y = lg2; lo.z = lb2
      mi.x = mr2; mi.y = mg2; mi.z = mb2
      hi.x = hr2; hi.y = hg2; hi.z = hb2
      lastColorMode = colorMode
    }

    // -- Mouse: prefer explicit args, fall back to tracked pointer --
    const mx = mouseX !== 0 || mouseY !== 0 ? mouseX : trackedMouse.x
    const my = mouseX !== 0 || mouseY !== 0 ? mouseY : trackedMouse.y

    // -- Beat effects with safe defaults --
    const fx = effects ?? DEFAULT_EFFECTS
    const beatValue = beat ? Math.max(0, Math.min(1, beatIntensity)) : 0

    // -- Push uniforms --
    const u = material.uniforms
    const uTime = u.uTime as { value: number }
    const uVolume = u.uVolume as { value: number }
    const uBeat = u.uBeat as { value: number }
    const uSens = u.uSensitivity as { value: number }
    const uFlash = u.uFlash as { value: number }
    const uShake = u.uShake.value as { x: number; y: number }
    const uBurst = u.uBurst as { value: number }
    const uMouse = u.uMouse.value as { x: number; y: number }

    uTime.value = elapsed
    uVolume.value = volume
    uBeat.value = beatValue
    uSens.value = Math.max(0, Math.min(1, sensitivity))
    uFlash.value = fx.flash
    uShake.x = fx.shake.x
    uShake.y = fx.shake.y
    uBurst.value = fx.burst
    uMouse.x = mx
    uMouse.y = my
  }

  /* ---- Dispose ---- */
  const dispose = (): void => {
    if (disposed) return
    disposed = true

    if (typeof window !== 'undefined') {
      window.removeEventListener('pointermove', handlePointerMove)
    }

    scene.remove(points)
    geometry.dispose()
    material.dispose()
    freqTex.dispose()
  }

  return { update, dispose }
}

/* -------- Shaders (kept at end to keep the public API visually first) -------- */

const VERTEX_SHADER = /* glsl */ `
  attribute float aRadius;
  attribute float aLayer;
  attribute float aSeed;
  attribute float aFreqIndex;
  attribute float aSpinSpeed;
  attribute float aSizeBase;
  attribute float aColorMix;

  uniform float uTime;
  uniform float uVolume;
  uniform float uBeat;
  uniform float uSensitivity;
  uniform float uFlash;
  uniform vec2  uShake;
  uniform float uBurst;
  uniform vec2  uMouse;
  uniform float uMouseStrength;
  uniform vec3  uPaletteLow;
  uniform vec3  uPaletteMid;
  uniform vec3  uPaletteHigh;
  uniform sampler2D uFreqTex;
  uniform float uPixelRatio;

  varying vec3  vColor;
  varying float vAlpha;

  // Rotate a 3D vector around the Y axis by angle a
  vec3 rotateY(vec3 v, float a) {
    float c = cos(a);
    float s = sin(a);
    return vec3(c * v.x + s * v.z, v.y, -s * v.x + c * v.z);
  }

  void main() {
    // Per-particle frequency sample - R8 texture normalised to [0, 1]
    float freq = texture2D(uFreqTex, vec2(aFreqIndex, 0.5)).r;

    // Slowly evolving per-particle phase for organic breathing motion
    float phase = uTime * 0.4 + aSeed * 6.28318530718;

    // Layer-specific orbital speed (outer = slowest, inner = fastest)
    float layerSpeed = 0.04 + aLayer * 0.08;
    float spin = uTime * (layerSpeed + aSpinSpeed * 0.04) + aSeed * 12.566;

    // Base position is a unit-sphere sample baked into geometry
    vec3 base = position;
    vec3 rotated = rotateY(base, spin);

    // Tilt slightly so the nebula doesn't read as a flat disc
    float tilt = uTime * 0.02 + aSeed * 0.3;
    float ct = cos(tilt);
    float st = sin(tilt);
    vec3 tilted = vec3(rotated.x, ct * rotated.y - st * rotated.z, st * rotated.y + ct * rotated.z);

    // Radius pulsation: base radius + frequency + volume + per-particle wobble
    float wobble = sin(phase) * 0.04 + cos(phase * 1.7) * 0.03;
    float radius = aRadius * (1.0 + freq * 0.35 + uVolume * 0.15 + wobble);

    // Beat pulse - radial expansion scaled by layer (outer breathes most)
    radius *= (1.0 + uBeat * 0.45 * (0.4 + aLayer * 0.3));

    // Burst - sharp radial impulse from useBeatEffects
    radius *= (1.0 + uBurst * 0.7);

    vec3 worldPos = tilted * radius;

    // Camera-shake offset (per-frame jitter injected by useBeatEffects)
    worldPos.xy += uShake;

    // Mouse repulsion - project mouse to world space, push nearby particles outward
    vec3 mouseWorld = vec3(uMouse.x * 4.0, uMouse.y * 3.0, 0.0);
    vec3 toMouse = worldPos - mouseWorld;
    float mouseDist = length(toMouse);
    float mouseRadius = 1.6;
    if (mouseDist < mouseRadius && mouseDist > 0.0001) {
      float falloff = 1.0 - mouseDist / mouseRadius;
      // smoothstep-like curve gives a soft edge to the repulsion field
      float strength = falloff * falloff * (3.0 - 2.0 * falloff);
      worldPos += normalize(toMouse) * strength * uMouseStrength * 0.9;
    }

    vec4 mvPos = modelViewMatrix * vec4(worldPos, 1.0);
    gl_Position = projectionMatrix * mvPos;

    // Point size - perspective + audio + sensitivity driven
    float audioBoost = 1.0 + freq * 1.6 + uBeat * 0.6;
    float distFactor = 320.0 / max(0.001, -mvPos.z);
    gl_PointSize = aSizeBase * distFactor * uPixelRatio * audioBoost * (0.75 + uSensitivity * 0.5);

    // Layer color - pick from 3 palette uniforms and modulate by audio
    vec3 layerColor;
    if (aLayer < 0.5) {
      layerColor = uPaletteLow;
    } else if (aLayer < 1.5) {
      layerColor = uPaletteMid;
    } else {
      layerColor = uPaletteHigh;
    }

    float colorBoost = 0.65 + freq * 0.7 + aColorMix * 0.3;
    vColor = layerColor * colorBoost;

    // Flash adds a uniform white burst on top
    vColor += vec3(uFlash);

    // Alpha - inner layer more solid, outer more diffuse
    float layerAlpha = 0.45 + aLayer * 0.2;
    vAlpha = layerAlpha * (0.6 + freq * 0.6 + uBeat * 0.2);
  }
`

const FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  varying vec3  vColor;
  varying float vAlpha;

  void main() {
    // Soft circular particle - no external texture, computed in-shader
    vec2 uv = gl_PointCoord - vec2(0.5);
    float d = length(uv);
    if (d > 0.5) discard;

    // Radial falloff (smooth glow edge)
    float edge = 1.0 - d * 2.0;
    float alpha = edge * edge;

    // Hot core - extra brightness in the centre
    float core = pow(edge, 5.0);

    vec3 col = vColor + core * 0.55;

    gl_FragColor = vec4(col, alpha * vAlpha);
  }
`
