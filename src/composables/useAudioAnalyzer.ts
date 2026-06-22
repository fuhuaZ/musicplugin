import { ref, shallowRef, readonly, onScopeDispose, type Ref, type ShallowRef, type DeepReadonly } from 'vue'

/* ============================================================
   useAudioAnalyzer — Web Audio API composable
   - Lazy AudioContext (created on first call to bypass autoplay policy)
   - Cached file audio + MediaElementSource (createMediaElementSource
     may only be called once per HTMLMediaElement)
   - File and microphone sources are mutually exclusive
   - No internal RAF loop: the host calls update() once per frame
   - Exposes frequency + waveform + volume + spectral-flux beat detection
   ============================================================ */

export type AudioSourceType = 'idle' | 'file' | 'mic'

const FFT_SIZE = 2048
const SMOOTHING = 0.8

export interface UseAudioAnalyzerReturn {
  /** Whether the file source is currently playing */
  isPlaying: DeepReadonly<Ref<boolean>>
  /** Current playback position in seconds (file source) */
  currentTime: DeepReadonly<Ref<number>>
  /** Total duration in seconds (file source) */
  duration: DeepReadonly<Ref<number>>
  /** Byte frequency spectrum (0-255 per bin) */
  frequencyData: DeepReadonly<ShallowRef<Uint8Array>>
  /** Byte time-domain waveform (0-255, 128 = silence) */
  waveformData: DeepReadonly<ShallowRef<Uint8Array>>
  /** Average volume 0-1 (RMS-style average across bins) */
  volume: DeepReadonly<Ref<number>>
  /** Whether a beat was detected in the latest update() tick (200ms cooldown) */
  beat: DeepReadonly<Ref<boolean>>
  /** Normalised spectral flux intensity of the latest beat (0-1) */
  beatIntensity: DeepReadonly<Ref<number>>
  /** Currently active source type */
  sourceType: DeepReadonly<Ref<AudioSourceType>>
  /** Display name of the loaded file */
  fileName: DeepReadonly<Ref<string>>
  /** Whether the mic stream is open */
  isMicActive: DeepReadonly<Ref<boolean>>
  /** Last user-facing error message */
  error: DeepReadonly<Ref<string | null>>

  loadFile: (file: File) => Promise<void>
  startMic: () => Promise<void>
  stopMic: () => void
  play: () => Promise<void>
  pause: () => void
  togglePlay: () => Promise<void>
  seek: (time: number) => void
  dispose: () => void
  /** Pull a single frame from the analyser. Call from the host render loop. */
  update: () => void
  /** Direct access to the internal AnalyserNode (null before first source is created). */
  getAnalyser: () => AnalyserNode | null
}

export function useAudioAnalyzer(): UseAudioAnalyzerReturn {
  // ---- Reactive state ----
  const isPlaying = ref(false)
  const currentTime = ref(0)
  const duration = ref(0)
  const sourceType = ref<AudioSourceType>('idle')
  const fileName = ref('')
  const isMicActive = ref(false)
  const error = ref<string | null>(null)
  const volume = ref(0)

  // shallowRef for typed arrays — avoids deep reactivity overhead on hot path
  const frequencyData = shallowRef<Uint8Array>(new Uint8Array(0))
  const waveformData = shallowRef<Uint8Array>(new Uint8Array(0))

  // Beat detection state (spectral flux + adaptive threshold)
  const beat = ref(false)
  const beatIntensity = ref(0)
  // Previous frequency snapshot for spectral flux computation
  let prevFreq: Uint8Array | null = null
  // Exponential moving average of flux (mean & variance), α = 0.1 → EMA factor 0.9
  let fluxMean = 0
  let fluxVar = 0
  // Timestamp (ms) of the last accepted beat; used for the 200ms cooldown
  let lastBeatTime = 0
  // Number of update() ticks processed since creation — used to warm up the
  // adaptive threshold before allowing beats to fire.
  let framesSeen = 0

  // ---- Native handles ----
  let audioContext: AudioContext | null = null
  let analyser: AnalyserNode | null = null

  // File source: cached for the lifetime of the composable
  let fileAudio: HTMLAudioElement | null = null
  let fileSourceNode: MediaElementAudioSourceNode | null = null

  // Mic source
  let micStream: MediaStream | null = null
  let micSourceNode: MediaStreamAudioSourceNode | null = null

  // ---- Helpers ----
  const ensureContext = (): AudioContext => {
    if (audioContext) return audioContext

    const Ctor = window.AudioContext
    if (!Ctor) {
      throw new Error('Web Audio API is not supported in this browser.')
    }
    const ctx = new Ctor()
    const an = ctx.createAnalyser()
    an.fftSize = FFT_SIZE
    an.smoothingTimeConstant = SMOOTHING
    an.minDecibels = -90
    an.maxDecibels = -10
    an.connect(ctx.destination)

    audioContext = ctx
    analyser = an

    // Pre-size data buffers for first paint
    frequencyData.value = new Uint8Array(an.frequencyBinCount)
    waveformData.value = new Uint8Array(an.fftSize)

    return ctx
  }

  const disconnectAll = (): void => {
    if (fileSourceNode) {
      try { fileSourceNode.disconnect() } catch (_e) { /* node may already be detached */ }
    }
    if (micSourceNode) {
      try { micSourceNode.disconnect() } catch (_e) { /* node may already be detached */ }
    }
  }

  const connectSource = (node: AudioNode): void => {
    if (!analyser) return
    node.connect(analyser)
  }

  // ---- Single-frame update (called from the host render loop) ----
  //
  // Pulls one analyser frame, refreshes frequencyData / waveformData / volume,
  // runs spectral-flux beat detection, and mirrors file playback time.
  // Intentionally does NOT schedule another frame — the caller owns the loop.
  const update = (): void => {
    if (!analyser) return

    const freq = new Uint8Array(analyser.frequencyBinCount)
    analyser.getByteFrequencyData(freq)
    frequencyData.value = freq

    const wave = new Uint8Array(analyser.fftSize)
    analyser.getByteTimeDomainData(wave)
    waveformData.value = wave

    // Volume = mean of frequency bins normalised to 0..1
    let sum = 0
    const len = freq.length
    for (let i = 0; i < len; i += 1) sum += freq[i] as number
    volume.value = len > 0 ? sum / (len * 255) : 0

    // ---- Spectral flux beat detection ----
    // Flux = sum of positive per-bin energy differences vs. the previous frame.
    let flux = 0
    if (prevFreq && prevFreq.length === len) {
      for (let i = 0; i < len; i += 1) {
        const diff = (freq[i] as number) - (prevFreq[i] as number)
        if (diff > 0) flux += diff * diff
      }
    }
    // Normalise flux to a roughly 0..1 range for a stable threshold model.
    // Upper bound ≈ len * 255 * 255 when every bin jumps from 0→255.
    const fluxNorm = len > 0 ? flux / (len * 255 * 255) : 0

    // Adaptive statistics via exponential moving average (α = 0.1 ⇒ factor 0.9).
    // Mean update: mean ← mean + α * (x − mean)
    // Variance update (Welford-style EMA): var ← (1−α) * (var + α * (x−mean)²)
    const alpha = 0.1
    const delta = fluxNorm - fluxMean
    fluxMean += alpha * delta
    fluxVar = (1 - alpha) * (fluxVar + alpha * delta * delta)

    const threshold = fluxMean + 1.5 * Math.sqrt(Math.max(0, fluxVar))
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    framesSeen += 1

    // Allow a short warm-up so the EMA settles before firing beats, and
    // enforce a 200ms cooldown to avoid double-triggers on the same onset.
    const warmedUp = framesSeen > 8
    const cooledDown = now - lastBeatTime >= 200
    if (warmedUp && cooledDown && fluxNorm > threshold && threshold > 0) {
      beat.value = true
      beatIntensity.value = fluxNorm > 1 ? 1 : fluxNorm
      lastBeatTime = now
    } else {
      // Beat flag is pulse-style: asserted only for the frame that crossed
      // the threshold, then immediately relaxed for the next tick.
      beat.value = false
      // Decay intensity gradually so downstream visuals fade out cleanly.
      beatIntensity.value *= 0.8
    }

    // Snapshot current spectrum for next frame's flux calculation
    prevFreq = freq

    // Mirror file currentTime for UI
    if (sourceType.value === 'file' && fileAudio) {
      currentTime.value = fileAudio.currentTime
    }
  }

  const getAnalyser = (): AnalyserNode | null => analyser

  // ---- File source ----
  const loadFile = async (file: File): Promise<void> => {
    try {
      error.value = null
      const ctx = ensureContext()
      if (ctx.state === 'suspended') {
        await ctx.resume()
      }

      // If mic was active, stop its tracks (keeps node alive for potential reuse)
      stopMicTracks()

      // Lazily create the cached <audio> element
      if (!fileAudio) {
        const el = new Audio()
        el.crossOrigin = 'anonymous'
        el.preload = 'auto'
        // Important: do NOT set autoplay
        fileAudio = el
      } else if (!fileAudio.paused) {
        fileAudio.pause()
      }

      // Lazily create the MediaElementSource — only once per element
      if (!fileSourceNode) {
        fileSourceNode = ctx.createMediaElementSource(fileAudio)
      }

      // Swap source blob
      if (fileAudio.src.startsWith('blob:')) {
        URL.revokeObjectURL(fileAudio.src)
      }
      const url = URL.createObjectURL(file)
      fileAudio.src = url

      // Rewire: disconnect everything, then connect file source to analyser
      disconnectAll()
      connectSource(fileSourceNode)

      fileName.value = file.name
      sourceType.value = 'file'
      isPlaying.value = false
      currentTime.value = 0
      duration.value = 0

      // Wait for metadata
      await new Promise<void>((resolve, reject) => {
        const el = fileAudio
        if (!el) {
          reject(new Error('audio element unavailable'))
          return
        }
        const onLoaded = (): void => {
          el.removeEventListener('loadedmetadata', onLoaded)
          el.removeEventListener('error', onError)
          resolve()
        }
        const onError = (): void => {
          el.removeEventListener('loadedmetadata', onLoaded)
          el.removeEventListener('error', onError)
          reject(new Error('Failed to decode audio file.'))
        }
        el.addEventListener('loadedmetadata', onLoaded, { once: true })
        el.addEventListener('error', onError, { once: true })
      })

      duration.value = fileAudio ? fileAudio.duration : 0

      // Reset on natural end
      fileAudio.onended = (): void => {
        isPlaying.value = false
        if (fileAudio) currentTime.value = fileAudio.currentTime
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error loading file'
      error.value = msg
      throw err instanceof Error ? err : new Error(msg)
    }
  }

  // ---- Microphone source ----
  const stopMicTracks = (): void => {
    if (micStream) {
      micStream.getTracks().forEach((t) => t.stop())
      micStream = null
    }
  }

  const startMic = async (): Promise<void> => {
    try {
      error.value = null
      const ctx = ensureContext()
      if (ctx.state === 'suspended') {
        await ctx.resume()
      }

      // Pause any playing file
      if (fileAudio && !fileAudio.paused) {
        fileAudio.pause()
      }
      isPlaying.value = false

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Microphone API not available in this browser.')
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      })
      micStream = stream

      // Create / reuse the source node for the mic
      if (!micSourceNode) {
        micSourceNode = ctx.createMediaStreamSource(stream)
      } else {
        // Re-bind to the new stream by recreating (stream is the only thing that changed)
        micSourceNode = ctx.createMediaStreamSource(stream)
      }

      disconnectAll()
      connectSource(micSourceNode)

      sourceType.value = 'mic'
      isMicActive.value = true
      fileName.value = ''
      duration.value = 0
      currentTime.value = 0
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to access microphone'
      error.value = msg
      throw err instanceof Error ? err : new Error(msg)
    }
  }

  const stopMic = (): void => {
    stopMicTracks()
    if (micSourceNode) {
      try { micSourceNode.disconnect() } catch (_e) { /* ignore */ }
    }
    isMicActive.value = false
    if (sourceType.value === 'mic') {
      sourceType.value = 'idle'
    }
  }

  // ---- Transport ----
  const play = async (): Promise<void> => {
    if (sourceType.value !== 'file' || !fileAudio) return
    const ctx = ensureContext()
    if (ctx.state === 'suspended') {
      await ctx.resume()
    }
    try {
      await fileAudio.play()
      isPlaying.value = true
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Playback failed'
      error.value = msg
    }
  }

  const pause = (): void => {
    if (sourceType.value === 'file' && fileAudio && !fileAudio.paused) {
      fileAudio.pause()
    }
    isPlaying.value = false
  }

  const togglePlay = async (): Promise<void> => {
    if (isPlaying.value) {
      pause()
    } else {
      await play()
    }
  }

  const seek = (time: number): void => {
    if (sourceType.value !== 'file' || !fileAudio) return
    const clamped = Math.max(0, Math.min(time, duration.value || 0))
    fileAudio.currentTime = clamped
    currentTime.value = clamped
  }

  // ---- Teardown ----
  const dispose = (): void => {
    stopMic()
    if (fileAudio) {
      try {
        fileAudio.pause()
        if (fileAudio.src.startsWith('blob:')) {
          URL.revokeObjectURL(fileAudio.src)
        }
        fileAudio.src = ''
        fileAudio.onended = null
      } catch (_e) { /* ignore */ }
      fileAudio = null
    }
    if (fileSourceNode) {
      try { fileSourceNode.disconnect() } catch (_e) { /* ignore */ }
      fileSourceNode = null
    }
    if (micSourceNode) {
      try { micSourceNode.disconnect() } catch (_e) { /* ignore */ }
      micSourceNode = null
    }
    if (analyser) {
      try { analyser.disconnect() } catch (_e) { /* ignore */ }
      analyser = null
    }
    if (audioContext) {
      audioContext.close().catch(() => { /* swallow */ })
      audioContext = null
    }
    isPlaying.value = false
    currentTime.value = 0
    duration.value = 0
    volume.value = 0
    sourceType.value = 'idle'
    fileName.value = ''
    isMicActive.value = false
    error.value = null
    frequencyData.value = new Uint8Array(0)
    waveformData.value = new Uint8Array(0)
    // Reset beat-detection state so a fresh source starts clean
    beat.value = false
    beatIntensity.value = 0
    prevFreq = null
    fluxMean = 0
    fluxVar = 0
    lastBeatTime = 0
    framesSeen = 0
  }

  onScopeDispose(() => {
    dispose()
  })

  return {
    isPlaying: readonly(isPlaying),
    currentTime: readonly(currentTime),
    duration: readonly(duration),
    frequencyData: readonly(frequencyData) as DeepReadonly<ShallowRef<Uint8Array>>,
    waveformData: readonly(waveformData) as DeepReadonly<ShallowRef<Uint8Array>>,
    volume: readonly(volume),
    beat: readonly(beat),
    beatIntensity: readonly(beatIntensity),
    sourceType: readonly(sourceType),
    fileName: readonly(fileName),
    isMicActive: readonly(isMicActive),
    error: readonly(error),
    loadFile,
    startMic,
    stopMic,
    play,
    pause,
    togglePlay,
    seek,
    dispose,
    update,
    getAnalyser,
  }
}
