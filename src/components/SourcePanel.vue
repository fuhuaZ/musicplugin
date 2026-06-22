<script setup lang="ts">
import { ref } from 'vue'

export type SourceTab = 'file' | 'mic'

interface Props {
  sourceType: 'idle' | 'file' | 'mic'
  isMicActive: boolean
  fileName: string
  error: string | null
}

const props = defineProps<Props>()

const emit = defineEmits<{
  (e: 'select-tab', tab: SourceTab): void
  (e: 'pick-file', file: File): void
  (e: 'toggle-mic'): void
}>()

const fileInputRef = ref<HTMLInputElement | null>(null)
const isDragOver = ref(false)

const openFilePicker = (): void => {
  fileInputRef.value?.click()
}

const handleFile = (file: File | null | undefined): void => {
  if (!file) return
  if (!file.type.startsWith('audio/')) {
    // Still emit so parent can show its own error; we just don't block
  }
  emit('pick-file', file)
}

const onFileChange = (event: Event): void => {
  const target = event.target as HTMLInputElement
  handleFile(target.files?.[0])
  if (target) target.value = ''
}

const onDrop = (event: DragEvent): void => {
  event.preventDefault()
  isDragOver.value = false
  handleFile(event.dataTransfer?.files?.[0])
}

const onDragOver = (event: DragEvent): void => {
  event.preventDefault()
  isDragOver.value = true
}

const onDragLeave = (): void => {
  isDragOver.value = false
}

const isFileTab = (): boolean => props.sourceType !== 'mic' || !props.isMicActive
</script>

<template>
  <section class="source-panel glass">
    <header class="source-panel__head">
      <h2 class="mono-label">signal source</h2>
      <div class="source-panel__tabs" role="tablist">
        <button
          type="button"
          role="tab"
          :aria-selected="isFileTab()"
          :class="['tab', { 'tab--active': isFileTab() }]"
          @click="emit('select-tab', 'file')"
        >
          <span class="tab__icon">📁</span>
          <span>file</span>
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="!isFileTab()"
          :class="['tab', { 'tab--active': !isFileTab() }]"
          @click="emit('select-tab', 'mic')"
        >
          <span class="tab__icon">🎤</span>
          <span>mic</span>
        </button>
      </div>
    </header>

    <div v-if="isFileTab()" class="source-panel__body">
      <div
        :class="['dropzone', { 'dropzone--over': isDragOver, 'dropzone--loaded': fileName }]"
        @click="openFilePicker"
        @keydown.enter="openFilePicker"
        @dragover="onDragOver"
        @dragleave="onDragLeave"
        @drop="onDrop"
        tabindex="0"
        role="button"
      >
        <input
          ref="fileInputRef"
          type="file"
          accept="audio/*"
          @change="onFileChange"
        />
        <div v-if="!fileName" class="dropzone__empty">
          <div class="dropzone__icon">⤓</div>
          <p class="dropzone__title">Drop an audio file</p>
          <p class="dropzone__hint">or click to browse · mp3 / wav / ogg / flac</p>
        </div>
        <div v-else class="dropzone__loaded">
          <div class="dropzone__icon dropzone__icon--ok">♫</div>
          <p class="dropzone__title">{{ fileName }}</p>
          <p class="dropzone__hint">click to choose a different file</p>
        </div>
      </div>
    </div>

    <div v-else class="source-panel__body">
      <button
        type="button"
        :class="['mic-button', { 'mic-button--active': isMicActive }]"
        @click="emit('toggle-mic')"
      >
        <span v-if="isMicActive" class="mic-button__dot" />
        <span class="mic-button__label">
          {{ isMicActive ? 'mic live · tap to stop' : 'enable microphone' }}
        </span>
        <span class="mic-button__icon">{{ isMicActive ? '◼' : '◉' }}</span>
      </button>
      <p class="mic-hint">
        Your browser will ask for microphone permission. We never store or
        transmit audio — analysis runs entirely in this tab.
      </p>
    </div>

    <p v-if="error" class="source-panel__error" role="alert">
      ⚠ {{ error }}
    </p>
  </section>
</template>

<style scoped>
.source-panel {
  padding: var(--gap-5);
  display: flex;
  flex-direction: column;
  gap: var(--gap-4);
  position: relative;
  overflow: hidden;
}

.source-panel::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 1px;
  background: linear-gradient(90deg, transparent, var(--neon-cyan), transparent);
  opacity: 0.6;
}

.source-panel__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--gap-3);
  flex-wrap: wrap;
}

.source-panel__tabs {
  display: flex;
  gap: 4px;
  padding: 4px;
  background: rgba(10, 12, 22, 0.6);
  border: 1px solid var(--border-soft);
  border-radius: 999px;
}

.tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  font-family: var(--font-mono);
  font-size: 12px;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--text-muted);
  border-radius: 999px;
  transition: color 0.2s var(--ease-out), background 0.2s var(--ease-out);
}

.tab:hover {
  color: var(--text-primary);
}

.tab--active {
  color: var(--bg-base);
  background: linear-gradient(135deg, var(--neon-cyan), var(--neon-magenta));
  box-shadow: 0 0 12px rgba(0, 240, 255, 0.4);
}

.tab__icon {
  font-size: 14px;
}

.source-panel__body {
  display: flex;
  flex-direction: column;
  gap: var(--gap-3);
}

.dropzone {
  position: relative;
  border: 1px dashed var(--border-glow);
  border-radius: var(--radius-md);
  padding: var(--gap-5);
  text-align: center;
  cursor: pointer;
  background: rgba(10, 12, 22, 0.35);
  transition: border-color 0.2s var(--ease-out), background 0.2s var(--ease-out), transform 0.2s var(--ease-out);
  outline: none;
}

.dropzone:hover,
.dropzone:focus-visible {
  border-color: var(--neon-cyan);
  background: rgba(0, 240, 255, 0.05);
  box-shadow: var(--glow-cyan);
}

.dropzone--over {
  border-color: var(--neon-magenta);
  background: rgba(255, 0, 170, 0.07);
  box-shadow: var(--glow-magenta);
  transform: scale(1.01);
}

.dropzone--loaded {
  border-style: solid;
  border-color: var(--neon-lime);
  background: rgba(57, 255, 20, 0.05);
  box-shadow: var(--glow-lime);
}

.dropzone__empty,
.dropzone__loaded {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  pointer-events: none;
}

.dropzone__icon {
  font-size: 28px;
  color: var(--neon-cyan);
  text-shadow: var(--glow-cyan);
  margin-bottom: 4px;
}

.dropzone__icon--ok {
  color: var(--neon-lime);
  text-shadow: var(--glow-lime);
}

.dropzone__title {
  margin: 0;
  font-family: var(--font-display);
  font-weight: 700;
  font-size: 14px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-primary);
  word-break: break-all;
}

.dropzone__hint {
  margin: 0;
  font-size: 11px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--text-faint);
}

.mic-button {
  display: flex;
  align-items: center;
  gap: var(--gap-3);
  padding: var(--gap-4) var(--gap-4);
  border: 1px solid var(--border-glow);
  border-radius: var(--radius-md);
  background: rgba(0, 240, 255, 0.04);
  font-family: var(--font-mono);
  font-size: 14px;
  color: var(--text-primary);
  letter-spacing: 0.05em;
  text-transform: uppercase;
  transition: background 0.2s var(--ease-out), border-color 0.2s var(--ease-out), box-shadow 0.2s var(--ease-out);
}

.mic-button:hover {
  background: rgba(0, 240, 255, 0.08);
  box-shadow: var(--glow-cyan);
}

.mic-button--active {
  border-color: var(--neon-magenta);
  background: rgba(255, 0, 170, 0.08);
  box-shadow: var(--glow-magenta);
  animation: pulse-hud 2s ease-in-out infinite;
}

.mic-button__dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--neon-magenta);
  box-shadow: 0 0 10px var(--neon-magenta);
  animation: pulse-hud 1.4s ease-in-out infinite;
  flex-shrink: 0;
}

.mic-button__label {
  flex: 1;
  text-align: left;
}

.mic-button__icon {
  font-size: 16px;
  opacity: 0.7;
}

.mic-hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-faint);
  letter-spacing: 0.04em;
}

.source-panel__error {
  margin: 0;
  padding: 10px 12px;
  font-size: 12px;
  font-family: var(--font-mono);
  color: #ff7aa2;
  background: rgba(255, 0, 170, 0.08);
  border: 1px solid rgba(255, 0, 170, 0.35);
  border-radius: var(--radius-sm);
}
</style>
