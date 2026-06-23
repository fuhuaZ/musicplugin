<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import ThreeVisualizer from './components/ThreeVisualizer.vue'
import SourcePanel, { type SourceTab } from './components/SourcePanel.vue'
import ControlBar from './components/ControlBar.vue'
import { useAudioAnalyzer } from './composables/useAudioAnalyzer'
import type { ColorMode } from './utils/colors'

const {
  isPlaying,
  currentTime,
  duration,
  frequencyData,
  waveformData,
  volume,
  beat,
  beatIntensity,
  sourceType,
  fileName,
  isMicActive,
  error,
  loadFile,
  startMic,
  stopMic,
  togglePlay,
  seek,
  update,
  getAnalyser,
} = useAudioAnalyzer()

// Stable adapter object — update/getAnalyser are stable closures from the
// composable, so this reference is created once and never re-allocated.
const audioAnalyzerHandle = { update, getAnalyser }

const sensitivity = ref<number>(3)
const colorMode = ref<ColorMode>('neon')
const vizMode = ref<'nebula' | 'terrain' | 'tunnel'>('nebula')

const mouseX = ref(0)
const mouseY = ref(0)

const isActive = computed<boolean>(() => sourceType.value !== 'idle')

const handleFile = async (file: File): Promise<void> => {
  try {
    await loadFile(file)
  } catch (_e) {
    // Error already surfaced via the error ref consumed by SourcePanel
  }
}

const handleToggleMic = async (): Promise<void> => {
  if (isMicActive.value) {
    stopMic()
  } else {
    try {
      await startMic()
    } catch (_e) {
      // error ref handles UI
    }
  }
}

const handleSelectTab = async (tab: SourceTab): Promise<void> => {
  if (tab === 'file' && isMicActive.value) {
    stopMic()
  }
  if (tab === 'mic' && sourceType.value === 'file' && isPlaying.value) {
    // pause the file before activating the mic
    await togglePlay()
  }
}

const handleSeek = (time: number): void => {
  seek(time)
}

const handleSensitivity = (value: number): void => {
  sensitivity.value = value
}

const handleColorMode = (mode: ColorMode): void => {
  colorMode.value = mode
}

const handleVizMode = (mode: 'nebula' | 'terrain' | 'tunnel'): void => {
  vizMode.value = mode
}

onMounted(() => {
  // Title entrance uses CSS animation; no JS init needed.
})
</script>

<template>
  <div class="app">
    <div class="scanline-overlay" aria-hidden="true" />

    <header class="app__header">
      <div class="brand">
        <div class="brand__mark" aria-hidden="true">
          <span class="brand__core" />
          <span class="brand__ring" />
        </div>
        <div class="brand__text">
          <h1 class="brand__title">
            <span>S</span><span>O</span><span>N</span><span>I</span><span>C</span>
            <span class="brand__title-spacer" />
            <span>P</span><span>U</span><span>L</span><span>S</span><span>E</span>
          </h1>
          <p class="brand__sub mono-label">
            real-time · web audio · visualizer
          </p>
        </div>
      </div>

      <div class="hud mono-label" aria-hidden="true">
        <span class="hud__dot" />
        <span>system online</span>
        <span class="hud__sep">·</span>
        <span>fft 2048</span>
        <span class="hud__sep">·</span>
        <span>vol {{ (volume * 100).toFixed(0) }}%</span>
      </div>
    </header>

    <main class="app__main">
      <section class="app__visualizer" @mousemove="(e: MouseEvent) => { mouseX = e.offsetX; mouseY = e.offsetY }">
        <ThreeVisualizer
          :frequency-data="frequencyData"
          :waveform-data="waveformData"
          :volume="volume"
          :beat="beat"
          :beat-intensity="beatIntensity"
          :sensitivity="sensitivity"
          :color-mode="colorMode"
          :mode="vizMode"
          :is-active="isActive"
          :mouse-x="mouseX"
          :mouse-y="mouseY"
          :audio-analyzer="audioAnalyzerHandle"
        />
      </section>

      <aside class="app__sidebar">
        <SourcePanel
          :source-type="sourceType"
          :is-mic-active="isMicActive"
          :file-name="fileName"
          :error="error"
          @select-tab="handleSelectTab"
          @pick-file="handleFile"
          @toggle-mic="handleToggleMic"
        />
        <ControlBar
          :is-playing="isPlaying"
          :current-time="currentTime"
          :duration="duration"
          :sensitivity="sensitivity"
          :color-mode="colorMode"
          :mode="vizMode"
          :source-type="sourceType"
          @toggle-play="togglePlay"
          @seek="handleSeek"
          @update:sensitivity="handleSensitivity"
          @update:colorMode="handleColorMode"
          @update:mode="handleVizMode"
        />
      </aside>
    </main>

    <footer class="app__footer mono-label">
      <span>built with vue 3 + web audio api</span>
      <span class="app__footer-sep">/</span>
      <span>sonic-pulse v0.1</span>
    </footer>
  </div>
</template>

<style scoped>
.app {
  max-height: 100vh;
  display: flex;
  flex-direction: column;
  padding: var(--gap-5);
  gap: var(--gap-5);
  position: relative;
  isolation: isolate;
}

@media (max-width: 640px) {
  .app { padding: var(--gap-4); gap: var(--gap-4); }
}

.app__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--gap-4);
  flex-wrap: wrap;
}

.brand {
  display: flex;
  align-items: center;
  gap: var(--gap-4);
}

.brand__mark {
  position: relative;
  width: 44px;
  height: 44px;
  display: grid;
  place-items: center;
}

.brand__core {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--neon-cyan);
  box-shadow: var(--glow-cyan);
  position: relative;
  z-index: 2;
}

.brand__ring {
  position: absolute;
  inset: 0;
  border-radius: 50%;
  border: 1px solid var(--neon-magenta);
  box-shadow: var(--glow-magenta);
  animation: spin-slow 9s linear infinite;
}

.brand__ring::before {
  content: '';
  position: absolute;
  inset: -4px;
  border-radius: 50%;
  border: 1px dashed rgba(157, 77, 255, 0.5);
}

.brand__text { display: flex; flex-direction: column; gap: 4px; }

.brand__title {
  margin: 0;
  font-family: var(--font-display);
  font-weight: 900;
  font-size: clamp(22px, 4vw, 32px);
  letter-spacing: 0.18em;
  color: var(--text-primary);
  display: flex;
  align-items: center;
  text-shadow: 0 0 18px rgba(0, 240, 255, 0.3);
}

.brand__title span {
  display: inline-block;
  opacity: 0;
  transform: translateY(8px);
  animation: title-in 0.6s var(--ease-out) forwards;
  background: linear-gradient(180deg, #ffffff 0%, #b8e8ff 100%);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
}

.brand__title span:nth-child(1) { animation-delay: 0.05s; }
.brand__title span:nth-child(2) { animation-delay: 0.10s; }
.brand__title span:nth-child(3) { animation-delay: 0.15s; }
.brand__title span:nth-child(4) { animation-delay: 0.20s; }
.brand__title span:nth-child(5) { animation-delay: 0.25s; }
.brand__title span:nth-child(7) { animation-delay: 0.35s; }
.brand__title span:nth-child(8) { animation-delay: 0.40s; }
.brand__title span:nth-child(9) { animation-delay: 0.45s; }
.brand__title span:nth-child(10) { animation-delay: 0.50s; }
.brand__title span:nth-child(11) { animation-delay: 0.55s; }

.brand__title-spacer {
  width: 0.6em;
}

@keyframes title-in {
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.brand__sub {
  font-size: 10px;
  color: var(--text-muted);
  letter-spacing: 0.3em;
}

.hud {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border: 1px solid var(--border-soft);
  border-radius: 999px;
  background: rgba(10, 12, 22, 0.6);
  color: var(--text-muted);
  font-size: 10px;
  letter-spacing: 0.2em;
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.hud__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--neon-lime);
  box-shadow: var(--glow-lime);
  animation: pulse-hud 1.6s ease-in-out infinite;
}

.hud__sep { opacity: 0.4; }

.app__main {
  flex: 1;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(320px, 380px);
  gap: var(--gap-5);
  min-height: 0;
}

@media (max-width: 960px) {
  .app__main {
    grid-template-columns: 1fr;
  }
}

.app__visualizer {
  position: relative;
  min-height: 480px;
  display: flex;
  /* overflow:hidden implicitly clamps min-width/min-height to 0,
     preventing canvas intrinsic size from inflating the grid item. */
  min-width: 0;
  overflow: hidden;
}

.app__visualizer > * { width: 100%; }

.app__sidebar {
  display: flex;
  flex-direction: column;
  gap: var(--gap-4);
  min-width: 0;
}

.app__footer {
  display: flex;
  align-items: center;
  gap: 10px;
  justify-content: center;
  font-size: 10px;
  color: var(--text-faint);
  letter-spacing: 0.25em;
  padding: var(--gap-3) 0;
}

.app__footer-sep { opacity: 0.4; }
</style>

<style>
/* Fullscreen: hide surrounding UI when ThreeVisualizer is fullscreen */
.app:has(.three-visualizer:fullscreen) .app__header,
.app:has(.three-visualizer:fullscreen) .app__sidebar,
.app:has(.three-visualizer:fullscreen) .app__footer {
  display: none;
}

.app:has(.three-visualizer:fullscreen) .app__main {
  grid-template-columns: 1fr;
}
</style>
