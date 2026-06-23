<script setup lang="ts">
import { computed } from 'vue'
import type { ColorMode } from '../utils/colors'

interface Props {
  isPlaying: boolean
  currentTime: number
  duration: number
  sensitivity: number
  colorMode: ColorMode
  mode: 'nebula' | 'terrain' | 'tunnel'
  sourceType: 'idle' | 'file' | 'mic'
}

const props = defineProps<Props>()

const emit = defineEmits<{
  (e: 'toggle-play'): void
  (e: 'seek', time: number): void
  (e: 'update:sensitivity', value: number): void
  (e: 'update:colorMode', value: ColorMode): void
  (e: 'update:mode', value: 'nebula' | 'terrain' | 'tunnel'): void
}>()

const formatTime = (seconds: number): string => {
  if (!isFinite(seconds) || seconds < 0) return '00:00'
  const total = Math.floor(seconds)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`
}

const progressValue = computed<number>(() => {
  if (props.duration <= 0) return 0
  return (props.currentTime / props.duration) * 100
})

const onSeek = (event: Event): void => {
  const target = event.target as HTMLInputElement
  const pct = Number(target.value)
  if (!isFinite(pct) || props.duration <= 0) return
  emit('seek', (pct / 100) * props.duration)
}

const onSensitivity = (event: Event): void => {
  const target = event.target as HTMLInputElement
  emit('update:sensitivity', Number(target.value))
}

const isMic = computed<boolean>(() => props.sourceType === 'mic')
const transportDisabled = computed<boolean>(() => isMic.value || props.duration <= 0)

interface PaletteOpt { id: ColorMode; label: string; swatch: string }
const colorModes: PaletteOpt[] = [
  { id: 'neon', label: 'neon', swatch: 'linear-gradient(135deg, #00f0ff, #ff00aa)' },
  { id: 'fire', label: 'fire', swatch: 'linear-gradient(135deg, #ffae00, #ff005c)' },
  { id: 'ocean', label: 'ocean', swatch: 'linear-gradient(135deg, #00d6ff, #39ff14)' },
]

interface ModeOpt { id: 'nebula' | 'terrain' | 'tunnel'; label: string }
const modeOptions: ModeOpt[] = [
  { id: 'nebula', label: 'nebula' },
  { id: 'terrain', label: 'terrain' },
  { id: 'tunnel', label: 'tunnel' },
]
</script>

<template>
  <section class="control-bar glass">
    <div class="row row--transport">
      <button
        type="button"
        :class="['play', { 'play--playing': isPlaying }]"
        :disabled="transportDisabled"
        :aria-label="isPlaying ? 'pause' : 'play'"
        @click="emit('toggle-play')"
      >
        <span v-if="isPlaying" class="play__icon">❚❚</span>
        <span v-else class="play__icon">▶</span>
      </button>

      <div class="progress">
        <input
          type="range"
          min="0"
          max="100"
          step="0.1"
          :value="progressValue"
          :disabled="transportDisabled"
          @input="onSeek"
          aria-label="seek"
        />
        <div class="progress__time mono-label">
          <span>{{ formatTime(currentTime) }}</span>
          <span class="progress__sep">/</span>
          <span>{{ formatTime(duration) }}</span>
        </div>
      </div>
    </div>

    <div class="row row--params">
      <div class="param">
        <label class="param__label mono-label" for="sensitivity">
          sensitivity · {{ sensitivity }}
        </label>
        <input
          id="sensitivity"
          type="range"
          min="1"
          max="5"
          step="1"
          :value="sensitivity"
          @input="onSensitivity"
        />
      </div>

      <div class="param param--palette">
        <span class="param__label mono-label">palette</span>
        <div class="palette" role="radiogroup" aria-label="color palette">
          <button
            v-for="opt in colorModes"
            :key="opt.id"
            type="button"
            role="radio"
            :aria-checked="colorMode === opt.id"
            :class="['swatch', { 'swatch--active': colorMode === opt.id }]"
            :title="opt.label"
            @click="emit('update:colorMode', opt.id)"
          >
            <span class="swatch__chip" :style="{ background: opt.swatch }" />
            <span class="swatch__label">{{ opt.label }}</span>
          </button>
        </div>
      </div>

      <div class="param param--mode">
        <span class="param__label mono-label">layout</span>
        <div class="mode-toggle" role="radiogroup" aria-label="visualization layout">
          <button
            v-for="opt in modeOptions"
            :key="opt.id"
            type="button"
            role="radio"
            :aria-checked="mode === opt.id"
            :class="['mode-btn', { 'mode-btn--active': mode === opt.id }]"
            @click="emit('update:mode', opt.id)"
          >
            {{ opt.label }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.control-bar {
  padding: var(--gap-4) var(--gap-5);
  display: flex;
  flex-direction: column;
  gap: var(--gap-4);
  position: relative;
  overflow: hidden;
}
.control-bar::before {
  content: '';
  position: absolute;
  inset: 0 0 auto 0;
  height: 1px;
  background: linear-gradient(90deg, transparent, var(--neon-magenta), transparent);
  opacity: 0.6;
}
.row {
  display: flex;
  align-items: center;
  gap: var(--gap-4);
  flex-wrap: wrap;
}
.row--transport { gap: var(--gap-3); }
.play {
  width: 52px;
  height: 52px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
  color: var(--neon-cyan);
  border: 1px solid var(--neon-cyan);
  background: rgba(0, 240, 255, 0.06);
  transition: box-shadow 0.25s var(--ease-out), transform 0.2s var(--ease-out), background 0.25s var(--ease-out);
  flex-shrink: 0;
}
.play:hover:not(:disabled) {
  background: rgba(0, 240, 255, 0.14);
  box-shadow: var(--glow-cyan);
  transform: scale(1.04);
}
.play--playing {
  color: var(--neon-magenta);
  border-color: var(--neon-magenta);
  background: rgba(255, 0, 170, 0.08);
  box-shadow: var(--glow-magenta);
}
.play__icon { line-height: 1; display: inline-block; }
.progress {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 200px;
}
.progress__time { display: flex; gap: 4px; color: var(--text-muted); }
.progress__sep { opacity: 0.5; }
.row--params {
  display: flex;
  flex-wrap: wrap;
  gap: var(--gap-4);
  align-items: end;
}
.row--params > .param { flex: 0 0 auto; }
.row--params > .param:first-child { flex: 1 1 140px; min-width: 120px; }
.param {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.param__label {
  font-size: 10px;
  color: var(--text-faint);
  letter-spacing: 0.2em;
}
.palette { display: inline-flex; gap: 8px; flex-wrap: wrap; }
.swatch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px 6px 6px;
  border: 1px solid var(--border-soft);
  border-radius: 999px;
  background: rgba(10, 12, 22, 0.5);
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--text-muted);
  transition: border-color 0.2s var(--ease-out), color 0.2s var(--ease-out), box-shadow 0.2s var(--ease-out);
}
.swatch:hover { color: var(--text-primary); border-color: var(--neon-cyan); }
.swatch--active {
  color: var(--text-primary);
  border-color: var(--neon-cyan);
  box-shadow: var(--glow-cyan);
}
.swatch__chip {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  display: inline-block;
  box-shadow: 0 0 8px rgba(0, 240, 255, 0.35);
}
.mode-toggle {
  display: inline-flex;
  border: 1px solid var(--border-soft);
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: rgba(10, 12, 22, 0.5);
}
.mode-btn {
  padding: 8px 14px;
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.15em;
  text-transform: uppercase;
  color: var(--text-muted);
  border-right: 1px solid var(--border-soft);
  transition: background 0.2s var(--ease-out), color 0.2s var(--ease-out);
}
.mode-btn:last-child { border-right: none; }
.mode-btn:hover { color: var(--text-primary); background: rgba(0, 240, 255, 0.05); }
.mode-btn--active {
  color: var(--bg-base);
  background: linear-gradient(135deg, var(--neon-cyan), var(--neon-magenta));
}
</style>
