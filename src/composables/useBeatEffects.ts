import { ref, readonly, onScopeDispose, type Ref, type DeepReadonly } from 'vue'

/* ============================================================
   useBeatEffects — Beat-driven visual effects composable
   - Consumes beat + beatIntensity refs from useAudioAnalyzer
   - Produces flash / shake / burst reactive state for the render loop
   - Purely reactive: no DOM or Three.js access
   - Host calls update() once per frame to drive the decay animations
   ============================================================ */

/** Flash linear decay duration in seconds (1 → 0) */
const FLASH_DECAY_SECONDS = 0.3
/** Shake angular velocity in rad/s. Period = 2π/60 ≈ 0.105s → ~2.86 cycles in 0.3s */
const SHAKE_OMEGA = 60
/** Shake total duration in seconds (2-3 oscillation cycles, capped under 0.5s) */
const SHAKE_DURATION_SECONDS = 0.3
/** Burst exponential decay factor applied per update() frame */
const BURST_DECAY_PER_FRAME = 0.92
/** Hard ceiling: no effect may persist beyond this duration */
const MAX_EFFECT_SECONDS = 0.5
/** Below this magnitude, burst is considered fully decayed */
const BURST_EPSILON = 0.001

export interface UseBeatEffectsReturn {
  /** White-flash intensity 0→1→0 (linear decay over 0.3s) */
  flash: DeepReadonly<Ref<number>>
  /** Screen-shake offset {x, y} driven by a damped sine oscillation */
  shake: DeepReadonly<Ref<{ x: number; y: number }>>
  /** Particle-burst intensity 0→beatIntensity→0 (exponential decay 0.92/frame) */
  burst: DeepReadonly<Ref<number>>
  /** Advance one frame. Call from the host render loop. */
  update: () => void
}

export function useBeatEffects(audioCtx: {
  beat: DeepReadonly<Ref<boolean>>
  beatIntensity: DeepReadonly<Ref<number>>
}): UseBeatEffectsReturn {
  // ---- Reactive output state ----
  const flash = ref(0)
  const shake = ref<{ x: number; y: number }>({ x: 0, y: 0 })
  const burst = ref(0)

  // ---- Internal bookkeeping ----
  /** Previous-frame beat flag for rising-edge detection */
  let prevBeat = false
  /** Whether the flash effect is currently active */
  let flashActive = false
  /** Timestamp (s) when the flash was triggered */
  let flashTriggerTime = 0
  /** Whether the shake effect is currently active */
  let shakeActive = false
  /** Timestamp (s) when the shake was triggered */
  let shakeTriggerTime = 0
  /** Shake amplitude captured at trigger time (= beatIntensity * 5) */
  let shakeAmplitude = 0
  /** Whether the burst effect is currently active */
  let burstActive = false
  /** Timestamp (s) when the burst was triggered */
  let burstTriggerTime = 0

  const nowSeconds = (): number =>
    typeof performance !== 'undefined'
      ? performance.now() / 1000
      : Date.now() / 1000

  const update = (): void => {
    const now = nowSeconds()

    // ---- Rising-edge beat detection ----
    // useAudioAnalyzer asserts beat for exactly one frame per onset, so
    // a false→true transition marks a fresh beat pulse.
    const currentBeat = audioCtx.beat.value
    if (currentBeat && !prevBeat) {
      const intensity = audioCtx.beatIntensity.value

      // Flash: snap to 1, decay linearly over FLASH_DECAY_SECONDS
      flash.value = 1
      flashTriggerTime = now
      flashActive = true

      // Shake: capture amplitude, begin damped oscillation
      shakeAmplitude = intensity * 5
      shakeTriggerTime = now
      shakeActive = shakeAmplitude > 0

      // Burst: snap to beatIntensity, decay exponentially per frame
      burst.value = intensity
      burstTriggerTime = now
      burstActive = true
    }
    prevBeat = currentBeat

    // ---- Flash: linear decay 1 → 0 over 0.3s ----
    if (flashActive) {
      const elapsed = now - flashTriggerTime
      if (elapsed >= FLASH_DECAY_SECONDS || elapsed >= MAX_EFFECT_SECONDS) {
        flash.value = 0
        flashActive = false
      } else {
        flash.value = 1 - elapsed / FLASH_DECAY_SECONDS
      }
    }

    // ---- Shake: damped sine/cosine oscillation ----
    // envelope(t) = 1 - t/duration  (linear fade)
    // x(t) = amplitude * envelope * sin(ω * t)
    // y(t) = amplitude * envelope * cos(ω * t)
    if (shakeActive) {
      const elapsed = now - shakeTriggerTime
      if (elapsed >= SHAKE_DURATION_SECONDS || elapsed >= MAX_EFFECT_SECONDS) {
        shake.value = { x: 0, y: 0 }
        shakeActive = false
      } else {
        const envelope = 1 - elapsed / SHAKE_DURATION_SECONDS
        const angle = elapsed * SHAKE_OMEGA
        shake.value = {
          x: shakeAmplitude * envelope * Math.sin(angle),
          y: shakeAmplitude * envelope * Math.cos(angle),
        }
      }
    }

    // ---- Burst: exponential decay (0.92 per frame) ----
    if (burstActive) {
      const elapsed = now - burstTriggerTime
      if (elapsed >= MAX_EFFECT_SECONDS) {
        burst.value = 0
        burstActive = false
      } else {
        burst.value *= BURST_DECAY_PER_FRAME
        if (burst.value < BURST_EPSILON) {
          burst.value = 0
          burstActive = false
        }
      }
    }
  }

  const dispose = (): void => {
    flash.value = 0
    shake.value = { x: 0, y: 0 }
    burst.value = 0
    prevBeat = false
    flashActive = false
    shakeActive = false
    burstActive = false
    shakeAmplitude = 0
  }

  onScopeDispose(() => {
    dispose()
  })

  return {
    flash: readonly(flash),
    shake: readonly(shake),
    burst: readonly(burst),
    update,
  }
}
