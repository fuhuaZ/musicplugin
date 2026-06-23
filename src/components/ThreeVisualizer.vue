<script setup lang="ts">
import { ref, watch, onBeforeUnmount, shallowRef } from 'vue'
import { useThreeScene, type AudioAnalyzerLike } from '../composables/useThreeScene'
import { createNebula } from './modes/NebulaMode'
import { createTerrain } from './modes/TerrainMode'
import { createTunnel } from './modes/TunnelMode'
import type { ColorMode } from '../utils/colors'

type VizMode = 'nebula' | 'terrain' | 'tunnel'

interface Props {
  frequencyData: Uint8Array
  waveformData: Uint8Array
  volume: number
  beat: boolean
  beatIntensity: number
  sensitivity: number
  colorMode: ColorMode
  mode: VizMode
  isActive: boolean
  mouseX: number
  mouseY: number
}

const props = defineProps<Props>()

const canvasRef = ref<HTMLCanvasElement | null>(null)

// Mirror props into refs for mode renderers that expect ref access
const volumeMirror = ref(0)
const beatMirror = ref(false)
const beatIntensityMirror = ref(0)
const frequencyMirror = shallowRef<Uint8Array>(new Uint8Array(0))
const waveformMirror = shallowRef<Uint8Array>(new Uint8Array(0))

watch(() => props.volume, (v) => { volumeMirror.value = v }, { immediate: true })
watch(() => props.beat, (v) => { beatMirror.value = v }, { immediate: true })
watch(() => props.beatIntensity, (v) => { beatIntensityMirror.value = v }, { immediate: true })
watch(() => props.frequencyData, (v) => { frequencyMirror.value = v }, { immediate: true })
watch(() => props.waveformData, (v) => { waveformMirror.value = v }, { immediate: true })

// Audio analyzer adapter — data flows in via props, no real AnalyserNode needed
const audioAnalyzer: AudioAnalyzerLike & {
  frequencyData: typeof frequencyMirror
  waveformData: typeof waveformMirror
  volume: typeof volumeMirror
  beat: typeof beatMirror
  beatIntensity: typeof beatIntensityMirror
} = {
  update: () => { /* noop: data from props */ },
  getAnalyser: () => null,
  frequencyData: frequencyMirror,
  waveformData: waveformMirror,
  volume: volumeMirror,
  beat: beatMirror,
  beatIntensity: beatIntensityMirror,
}

const { scene, camera, renderer, startLoop, stopLoop, setRenderCallback } = useThreeScene(
  canvasRef,
  audioAnalyzer,
)

// Mode handles
let nebulaHandle: ReturnType<typeof createNebula> | null = null
let terrainHandle: ReturnType<typeof createTerrain> | null = null
let tunnelHandle: ReturnType<typeof createTunnel> | null = null
let currentMode: VizMode | null = null

const disposeCurrentMode = (): void => {
  if (nebulaHandle) { nebulaHandle.dispose(); nebulaHandle = null }
  if (terrainHandle) { terrainHandle.dispose(); terrainHandle = null }
  if (tunnelHandle) { tunnelHandle.dispose(); tunnelHandle = null }
  currentMode = null
  setRenderCallback(null)
}

const createCurrentMode = (): void => {
  const r = renderer.value
  if (!r) return

  switch (props.mode) {
    case 'nebula':
      nebulaHandle = createNebula(scene, audioAnalyzer)
      currentMode = 'nebula'
      break
    case 'terrain':
      terrainHandle = createTerrain(scene, r, camera, audioAnalyzer)
      currentMode = 'terrain'
      break
    case 'tunnel':
      tunnelHandle = createTunnel(scene, camera, audioAnalyzer)
      currentMode = 'tunnel'
      break
  }

  setRenderCallback((dt, elapsed) => {
    switch (currentMode) {
      case 'nebula':
        if (nebulaHandle) {
          nebulaHandle.update(
            props.frequencyData,
            props.waveformData,
            props.volume,
            props.beat,
            props.beatIntensity,
            props.sensitivity,
            props.colorMode,
            dt,
            props.mouseX,
            props.mouseY,
          )
        }
        break
      case 'terrain':
        if (terrainHandle) terrainHandle.update(dt, elapsed)
        break
      case 'tunnel':
        if (tunnelHandle) tunnelHandle.update(dt, elapsed)
        break
    }
  })

  if (props.isActive) startLoop()
}

// Mode switching: stop → dispose → create → start
watch(() => props.mode, () => {
  stopLoop()
  disposeCurrentMode()
  createCurrentMode()
})

// Initial creation once renderer is ready
watch(renderer, (r) => {
  if (r && currentMode === null) createCurrentMode()
}, { immediate: true })

// Active state toggle
watch(() => props.isActive, (active) => {
  if (active) startLoop()
  else stopLoop()
}, { immediate: true })

const getCanvas = (): HTMLCanvasElement | null => canvasRef.value

defineExpose({ getCanvas })

onBeforeUnmount(() => {
  stopLoop()
  disposeCurrentMode()
})
</script>

<template>
  <div class="three-visualizer">
    <canvas ref="canvasRef" class="three-visualizer__canvas" />
    <div v-if="!isActive" class="three-visualizer__hint">
      <span class="mono-label">awaiting signal</span>
      <p>Upload an audio file or enable the microphone to start.</p>
    </div>
  </div>
</template>

<style scoped>
.three-visualizer {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 320px;
  border-radius: var(--radius-lg);
  overflow: hidden;
  background: radial-gradient(ellipse at center, rgba(0, 240, 255, 0.04), transparent 70%);
  border: 1px solid var(--border-soft);
}

.three-visualizer__canvas {
  display: block;
  width: 100%;
  height: 100%;
}

.three-visualizer__hint {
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

.three-visualizer__hint p {
  font-family: var(--font-mono);
  font-size: 13px;
  max-width: 280px;
  line-height: 1.5;
  margin: 0;
  color: var(--text-faint);
}
</style>
