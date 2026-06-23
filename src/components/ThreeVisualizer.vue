<script setup lang="ts">
import { ref, watch, onMounted, onBeforeUnmount, shallowRef } from 'vue'
import { useThreeScene, type AudioAnalyzerLike } from '../composables/useThreeScene'
import { useBeatEffects } from '../composables/useBeatEffects'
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
  /** Real audio analyzer instance — drives the RAF data-pull loop */
  audioAnalyzer: AudioAnalyzerLike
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

// Audio analyzer adapter — real update/getAnalyser delegated to the prop so
// useThreeScene's RAF loop pulls live audio frames; mirror refs feed the mode
// consumers (TunnelMode et al.) that read reactive state directly.
const audioAnalyzerAdapter: AudioAnalyzerLike & {
  frequencyData: typeof frequencyMirror
  waveformData: typeof waveformMirror
  volume: typeof volumeMirror
  beat: typeof beatMirror
  beatIntensity: typeof beatIntensityMirror
} = {
  update: () => props.audioAnalyzer.update(),
  getAnalyser: () => props.audioAnalyzer.getAnalyser(),
  frequencyData: frequencyMirror,
  waveformData: waveformMirror,
  volume: volumeMirror,
  beat: beatMirror,
  beatIntensity: beatIntensityMirror,
}

// Beat-driven visual effects (flash / shake / burst) — consumes the mirrored
// beat refs and decays its reactive state once per update() call.
const beatEffects = useBeatEffects({
  beat: beatMirror,
  beatIntensity: beatIntensityMirror,
})

const { scene, camera, renderer, startLoop, stopLoop, setRenderCallback } = useThreeScene(
  canvasRef,
  audioAnalyzerAdapter,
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
      nebulaHandle = createNebula(scene, audioAnalyzerAdapter)
      currentMode = 'nebula'
      break
    case 'terrain':
      terrainHandle = createTerrain(scene, r, camera, audioAnalyzerAdapter)
      currentMode = 'terrain'
      break
    case 'tunnel':
      tunnelHandle = createTunnel(scene, camera, audioAnalyzerAdapter)
      currentMode = 'tunnel'
      break
  }

  setRenderCallback((dt, elapsed) => {
    // Advance beat-driven effects every frame so decay stays in sync with the
    // render loop regardless of the active visualization mode.
    beatEffects.update()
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
            {
              flash: beatEffects.flash.value,
              shake: {
                x: beatEffects.shake.value.x,
                y: beatEffects.shake.value.y,
              },
              burst: beatEffects.burst.value,
            },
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

// Fullscreen
const isFullscreen = ref(false)
const supportsFullscreen = ref(
  typeof document !== 'undefined' &&
  !!document.documentElement.requestFullscreen
)

const toggleFullscreen = (): void => {
  const el = getCanvas()
  if (!el) return
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {})
  } else {
    ;(el as HTMLCanvasElement).requestFullscreen().catch(() => {})
  }
}

const onFullscreenChange = (): void => {
  isFullscreen.value = !!document.fullscreenElement
}

onMounted(() => {
  document.addEventListener('fullscreenchange', onFullscreenChange)
})

onBeforeUnmount(() => {
  document.removeEventListener('fullscreenchange', onFullscreenChange)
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
    <button
      v-if="supportsFullscreen"
      class="three-visualizer__fullscreen-btn"
      :title="isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'"
      @click="toggleFullscreen"
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polyline v-if="!isFullscreen" points="15 3 21 3 21 9" />
        <polyline v-if="!isFullscreen" points="9 21 3 21 3 15" />
        <line v-if="!isFullscreen" x1="21" y1="3" x2="14" y2="10" />
        <line v-if="!isFullscreen" x1="3" y1="21" x2="10" y2="14" />
        <polyline v-if="isFullscreen" points="15 21 21 21 21 15" />
        <polyline v-if="isFullscreen" points="9 3 3 3 3 9" />
        <line v-if="isFullscreen" x1="21" y1="21" x2="14" y2="14" />
        <line v-if="isFullscreen" x1="3" y1="3" x2="10" y2="10" />
      </svg>
    </button>
    <Transition name="fade">
      <div v-if="isFullscreen" class="three-visualizer__esc-hint">
        press <kbd>ESC</kbd> to exit
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.three-visualizer {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 0;
  border-radius: var(--radius-lg);
  overflow: hidden;
  background: radial-gradient(ellipse at center, rgba(0, 240, 255, 0.04), transparent 70%);
  /* Inset box-shadow stands in for `border` so the box model does not lose
     2px to the border on each axis. Without this, the canvas clientWidth/
     clientHeight are 2px smaller than .app__visualizer in box-sizing:
     border-box contexts. The visual edge is identical to a 1px border. */
  box-shadow: inset 0 0 0 1px var(--border-soft);
}

.three-visualizer__canvas {
  display: block;
  width: 100% !important;
  height: 100% !important;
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

/* Fullscreen button */
.three-visualizer__fullscreen-btn {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: 10;
  width: 36px;
  height: 36px;
  border-radius: 8px;
  border: 1px solid var(--border-soft);
  background: rgba(10, 12, 22, 0.6);
  color: var(--text-muted);
  cursor: pointer;
  display: grid;
  place-items: center;
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  transition: background 0.2s, color 0.2s, border-color 0.2s;
}

.three-visualizer__fullscreen-btn:hover {
  background: rgba(10, 12, 22, 0.85);
  color: var(--text-primary);
  border-color: var(--neon-cyan);
}

.three-visualizer__fullscreen-btn:active {
  transform: scale(0.95);
}

/* Fullscreen layout */
.three-visualizer:fullscreen {
  width: 100vw;
  height: 100vh;
  border-radius: 0;
  border: none;
}

.three-visualizer:fullscreen .three-visualizer__fullscreen-btn {
  top: 16px;
  right: 16px;
}

/* ESC hint */
.three-visualizer__esc-hint {
  position: absolute;
  bottom: 20px;
  left: 50%;
  transform: translateX(-50%);
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-faint);
  letter-spacing: 0.15em;
  padding: 6px 14px;
  border-radius: 6px;
  background: rgba(10, 12, 22, 0.5);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  pointer-events: none;
  white-space: nowrap;
}

.three-visualizer__esc-hint kbd {
  display: inline-block;
  padding: 1px 6px;
  border: 1px solid var(--border-soft);
  border-radius: 4px;
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.06);
  margin: 0 2px;
}

/* Transition for ESC hint */
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.3s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
