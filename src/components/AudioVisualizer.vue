<script setup lang="ts">
import { ref, watch, onMounted, onBeforeUnmount, shallowRef } from 'vue'
import { paletteColor, paletteAccent, paletteGlow, type ColorMode } from '../utils/colors'

interface Props {
  frequencyData: Uint8Array
  waveformData: Uint8Array
  volume: number
  sensitivity: number
  colorMode: ColorMode
  mode: 'nebula' | 'terrain' | 'tunnel'
  isActive: boolean
}

const props = defineProps<Props>()

const containerRef = ref<HTMLDivElement | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)
const ctxRef = shallowRef<CanvasRenderingContext2D | null>(null)

// Cached smoothed arrays — refilled per frame to avoid GC churn
let smoothedFreq: Float32Array = new Float32Array(0)
let smoothedWave: Float32Array = new Float32Array(0)

let dpr = 1
let cssWidth = 0
let cssHeight = 0
let rafId: number | null = null
let resizeObserver: ResizeObserver | null = null

const sizeCanvas = (): void => {
  const canvas = canvasRef.value
  const container = containerRef.value
  if (!canvas || !container) return

  dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 2.5))
  const rect = container.getBoundingClientRect()
  cssWidth = Math.max(1, Math.floor(rect.width))
  cssHeight = Math.max(1, Math.floor(rect.height))

  // Only set the drawing buffer size, NOT canvas.style.
  // CSS (width:100%; height:100%) controls layout size.
  // Setting inline style.width/height here would create a ResizeObserver
  // feedback loop: buffer → intrinsic size inflates grid/flex item
  // (min-size:auto) → container grows → observer re-fires → runaway.
  canvas.width = Math.floor(cssWidth * dpr)
  canvas.height = Math.floor(cssHeight * dpr)

  const ctx = canvas.getContext('2d', { alpha: true })
  if (ctx) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctxRef.value = ctx
  }
}

const ensureBuffers = (size: number): void => {
  if (smoothedFreq.length !== size) {
    smoothedFreq = new Float32Array(size)
  }
}

const ensureWaveBuffers = (size: number): void => {
  if (smoothedWave.length !== size) {
    smoothedWave = new Float32Array(size)
  }
}

const drawBars = (ctx: CanvasRenderingContext2D, freq: Uint8Array, dt: number): void => {
  const w = cssWidth
  const h = cssHeight
  const bins = freq.length
  if (bins === 0) return

  // Pick a target bar count that fits the width responsively
  const targetBars = Math.max(24, Math.min(128, Math.floor(w / 8)))
  const step = Math.max(1, Math.floor(bins / targetBars))
  const barCount = Math.floor(bins / step)
  ensureBuffers(barCount)

  const sensitivityMul = 0.5 + (props.sensitivity - 1) * 0.5 // 0.5 .. 2.5
  // Smoothing coefficient — higher = snappier, lower = lazier
  const k = 1 - Math.pow(0.001, dt)

  // Build smoothed bar values
  for (let i = 0; i < barCount; i += 1) {
    let sum = 0
    for (let j = 0; j < step; j += 1) {
      sum += freq[i * step + j] as number
    }
    const target = (sum / step / 255) * sensitivityMul
    const cur = smoothedFreq[i] as number
    smoothedFreq[i] = cur + (target - cur) * k
  }

  // Background vignette per frame
  ctx.clearRect(0, 0, w, h)

  const gap = 2
  const totalGap = gap * (barCount - 1)
  const barW = Math.max(2, (w - totalGap) / barCount)
  const maxH = h * 0.85

  for (let i = 0; i < barCount; i += 1) {
    const v = Math.min(1, smoothedFreq[i] as number)
    const barH = Math.max(2, v * maxH)
    const x = i * (barW + gap)
    const y = h - barH

    // Vertical gradient
    const grad = ctx.createLinearGradient(0, h, 0, y)
    grad.addColorStop(0, paletteColor(props.colorMode, 0.0))
    grad.addColorStop(0.55, paletteColor(props.colorMode, 0.5))
    grad.addColorStop(1, paletteColor(props.colorMode, 1.0))
    ctx.fillStyle = grad
    ctx.shadowColor = paletteGlow(props.colorMode)
    ctx.shadowBlur = 14
    ctx.fillRect(x, y, barW, barH)

    // Mirror cap (top reflection)
    ctx.shadowBlur = 0
    const capH = Math.min(6, barH * 0.15)
    const capGrad = ctx.createLinearGradient(0, y - capH, 0, y)
    capGrad.addColorStop(0, 'rgba(255,255,255,0)')
    capGrad.addColorStop(1, paletteColor(props.colorMode, 1.0))
    ctx.fillStyle = capGrad
    ctx.globalAlpha = 0.85
    ctx.fillRect(x, y - capH, barW, capH)
    ctx.globalAlpha = 1
  }
  ctx.shadowBlur = 0
}

const drawCircular = (ctx: CanvasRenderingContext2D, freq: Uint8Array, wave: Uint8Array, dt: number): void => {
  const w = cssWidth
  const h = cssHeight
  const bins = freq.length
  const waveBins = wave.length
  if (bins === 0 || waveBins === 0) return

  ctx.clearRect(0, 0, w, h)

  const cx = w / 2
  const cy = h / 2
  const minDim = Math.min(w, h)
  const baseRadius = minDim * 0.22
  const sensitivityMul = 0.5 + (props.sensitivity - 1) * 0.5
  const k = 1 - Math.pow(0.001, dt)
  const barCount = 128
  ensureBuffers(barCount)

  // Build smoothed bar magnitudes
  const step = Math.max(1, Math.floor(bins / barCount))
  for (let i = 0; i < barCount; i += 1) {
    let sum = 0
    for (let j = 0; j < step; j += 1) {
      sum += freq[i * step + j] as number
    }
    const target = (sum / step / 255) * sensitivityMul
    smoothedFreq[i] = (smoothedFreq[i] as number) + (target - (smoothedFreq[i] as number)) * k
  }

  // Pulsing inner core tied to volume
  const pulse = 0.6 + props.volume * 1.4
  const coreRadius = baseRadius * (0.9 + props.volume * 0.7)

  // Radial background glow
  const bg = ctx.createRadialGradient(cx, cy, 0, cx, cy, minDim * 0.5)
  bg.addColorStop(0, paletteGlow(props.colorMode))
  bg.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = bg
  ctx.beginPath()
  ctx.arc(cx, cy, minDim * 0.5, 0, Math.PI * 2)
  ctx.fill()

  // Spectrum bars around the circle
  ctx.save()
  ctx.translate(cx, cy)
  for (let i = 0; i < barCount; i += 1) {
    const v = Math.min(1, smoothedFreq[i] as number)
    const angle = (i / barCount) * Math.PI * 2 - Math.PI / 2
    const len = baseRadius + v * (minDim * 0.32)
    const inner = baseRadius + 4

    const x1 = Math.cos(angle) * inner
    const y1 = Math.sin(angle) * inner
    const x2 = Math.cos(angle) * len
    const y2 = Math.sin(angle) * len

    const grad = ctx.createLinearGradient(x1, y1, x2, y2)
    grad.addColorStop(0, paletteColor(props.colorMode, 0.0))
    grad.addColorStop(1, paletteColor(props.colorMode, 1.0))
    ctx.strokeStyle = grad
    ctx.lineWidth = Math.max(2, (minDim / 320) * 2.2)
    ctx.lineCap = 'round'
    ctx.shadowColor = paletteGlow(props.colorMode)
    ctx.shadowBlur = 12
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(x2, y2)
    ctx.stroke()
  }
  ctx.shadowBlur = 0
  ctx.restore()

  // Waveform orbit
  ensureWaveBuffers(256)
  const waveSamples = 256
  const waveStep = Math.max(1, Math.floor(waveBins / waveSamples))
  for (let i = 0; i < waveSamples; i += 1) {
    const sample = (wave[i * waveStep] as number - 128) / 128
    const target = sample
    smoothedWave[i] = (smoothedWave[i] as number) + (target - (smoothedWave[i] as number)) * k
  }
  ctx.save()
  ctx.translate(cx, cy)
  ctx.beginPath()
  for (let i = 0; i <= waveSamples; i += 1) {
    const idx = i % waveSamples
    const r = baseRadius * 0.55 + (smoothedWave[idx] as number) * 16
    const angle = (idx / waveSamples) * Math.PI * 2 - Math.PI / 2
    const x = Math.cos(angle) * r
    const y = Math.sin(angle) * r
    if (i === 0) ctx.moveTo(x, y)
    else ctx.lineTo(x, y)
  }
  ctx.closePath()
  ctx.strokeStyle = paletteAccent(props.colorMode)
  ctx.lineWidth = 1.5
  ctx.shadowColor = paletteGlow(props.colorMode)
  ctx.shadowBlur = 10
  ctx.stroke()
  ctx.shadowBlur = 0
  ctx.restore()

  // Core orb
  const coreGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreRadius)
  coreGrad.addColorStop(0, '#ffffff')
  coreGrad.addColorStop(0.4, paletteColor(props.colorMode, 1.0))
  coreGrad.addColorStop(1, paletteColor(props.colorMode, 0.0))
  ctx.fillStyle = coreGrad
  ctx.shadowColor = paletteGlow(props.colorMode)
  ctx.shadowBlur = 24 * pulse
  ctx.beginPath()
  ctx.arc(cx, cy, coreRadius, 0, Math.PI * 2)
  ctx.fill()
  ctx.shadowBlur = 0
}

let lastTime = 0
const render = (time: number): void => {
  const ctx = ctxRef.value
  if (!ctx) {
    rafId = requestAnimationFrame(render)
    return
  }
  const dt = lastTime === 0 ? 0.016 : Math.min(0.1, (time - lastTime) / 1000)
  lastTime = time

  if (props.mode === 'bars') {
    drawBars(ctx, props.frequencyData, dt)
  } else {
    drawCircular(ctx, props.frequencyData, props.waveformData, dt)
  }

  rafId = requestAnimationFrame(render)
}

const startLoop = (): void => {
  if (rafId !== null) return
  lastTime = 0
  rafId = requestAnimationFrame(render)
}

const stopLoop = (): void => {
  if (rafId !== null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
  const ctx = ctxRef.value
  if (ctx) ctx.clearRect(0, 0, cssWidth, cssHeight)
}

onMounted(() => {
  sizeCanvas()
  startLoop()
  if (containerRef.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      sizeCanvas()
    })
    resizeObserver.observe(containerRef.value)
  }
})

onBeforeUnmount(() => {
  stopLoop()
  if (resizeObserver) {
    resizeObserver.disconnect()
    resizeObserver = null
  }
})

watch(() => props.mode, () => {
  // Force a clean frame on mode switch
  const ctx = ctxRef.value
  if (ctx) ctx.clearRect(0, 0, cssWidth, cssHeight)
})

watch(() => props.isActive, (active) => {
  if (active) {
    startLoop()
  } else {
    // Keep last frame visible; don't stop the loop entirely
  }
})
</script>

<template>
  <div ref="containerRef" class="visualizer">
    <canvas ref="canvasRef" class="visualizer__canvas" />
    <div v-if="!isActive" class="visualizer__hint">
      <span class="mono-label">awaiting signal</span>
      <p>Upload an audio file or enable the microphone to start.</p>
    </div>
  </div>
</template>

<style scoped>
.visualizer {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 320px;
  border-radius: var(--radius-lg);
  overflow: hidden;
  background:
    radial-gradient(ellipse at center, rgba(0, 240, 255, 0.04), transparent 70%),
    linear-gradient(180deg, rgba(10, 12, 22, 0.6), rgba(5, 6, 14, 0.8));
  border: 1px solid var(--border-soft);
  box-shadow: inset 0 0 60px rgba(0, 240, 255, 0.05);
}

.visualizer__canvas {
  display: block;
  width: 100%;
  height: 100%;
}

.visualizer__hint {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--gap-2);
  pointer-events: none;
  color: var(--text-muted);
  text-align: center;
  padding: var(--gap-5);
}

.visualizer__hint p {
  font-family: var(--font-mono);
  font-size: 13px;
  max-width: 280px;
  line-height: 1.5;
  margin: 0;
  color: var(--text-faint);
}
</style>
