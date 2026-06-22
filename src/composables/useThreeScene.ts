import {
  Scene,
  WebGLRenderer,
  PerspectiveCamera,
  Mesh,
  Texture,
  type Object3D,
} from 'three'
import {
  onBeforeUnmount,
  shallowRef,
  watch,
  type Ref,
  type ShallowRef,
} from 'vue'

/* ============================================================
   useThreeScene — Three.js core lifecycle composable
   - Owns Scene, PerspectiveCamera, WebGLRenderer
   - Unified RAF loop driving audio update + render callback
   - ResizeObserver keeps renderer/camera in sync with container
   - Recursive dispose of all GPU resources on unmount
   - Handles webglcontextlost / webglcontextrestored
   ============================================================ */

/** Minimal contract expected from useAudioAnalyzer */
export interface AudioAnalyzerLike {
  update: () => void
  getAnalyser: () => AnalyserNode | null
}

/** Per-frame render callback injected by visualization modes */
export type RenderCallback = (delta: number, elapsed: number) => void

export interface UseThreeSceneReturn {
  /** Root scene graph */
  scene: Scene
  /** Perspective camera (fov 60, near 0.1, far 1000) */
  camera: PerspectiveCamera
  /** Reactive renderer ref — null until canvas is bound */
  renderer: ShallowRef<WebGLRenderer | null>
  /** Start the unified RAF loop */
  startLoop: () => void
  /** Cancel the unified RAF loop */
  stopLoop: () => void
  /** Register/replace the per-frame visualization callback */
  setRenderCallback: (cb: RenderCallback | null) => void
}

/**
 * Create and manage the Three.js core objects bound to a canvas.
 *
 * The renderer is created lazily once `canvasRef` resolves to a real
 * HTMLCanvasElement (supports both immediate and post-mount binding).
 */
export function useThreeScene(
  canvasRef: Ref<HTMLCanvasElement | null>,
  audioAnalyzer: AudioAnalyzerLike,
): UseThreeSceneReturn {
  // ---- Core objects (scene/camera do not depend on canvas) ----
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 1000)
  camera.position.set(0, 2, 5)

  const renderer = shallowRef<WebGLRenderer | null>(null)

  let resizeObserver: ResizeObserver | null = null
  let rafId: number | null = null
  let renderCallback: RenderCallback | null = null
  let disposed = false
  let lastTime = 0
  let clock = 0
  let contextLostHandler: ((e: Event) => void) | null = null
  let contextRestoredHandler: (() => void) | null = null

  // ---- Render loop (single RAF source of truth) ----
  const loop = (time: number): void => {
    if (disposed) return
    rafId = requestAnimationFrame(loop)

    audioAnalyzer.update()

    const delta = lastTime === 0 ? 0 : (time - lastTime) / 1000
    lastTime = time
    clock += delta

    if (renderCallback) renderCallback(delta, clock)

    const r = renderer.value
    if (r) r.render(scene, camera)
  }

  const startLoop = (): void => {
    if (rafId !== null || disposed) return
    lastTime = 0
    rafId = requestAnimationFrame(loop)
  }

  const stopLoop = (): void => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
  }

  const setRenderCallback = (cb: RenderCallback | null): void => {
    renderCallback = cb
  }

  // ---- Recursive GPU resource disposal ----
  const disposeObject = (obj: Object3D): void => {
    obj.traverse((child) => {
      const mesh = child as Mesh
      if (mesh.geometry) {
        mesh.geometry.dispose()
      }
      if (mesh.material) {
        const materials = Array.isArray(mesh.material)
          ? mesh.material
          : [mesh.material]
        for (const mat of materials) {
          const props = mat as unknown as Record<string, unknown>
          for (const key in props) {
            const val = props[key]
            if (val instanceof Texture) {
              val.dispose()
            }
          }
          mat.dispose()
        }
      }
    })
  }

  // ---- Renderer init (deferred until canvas available) ----
  const initRenderer = (canvas: HTMLCanvasElement): void => {
    if (renderer.value || disposed) return

    const gl = new WebGLRenderer({ canvas, alpha: true, antialias: true })
    gl.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.value = gl

    const container = canvas.parentElement
    if (container) {
      const w = container.clientWidth
      const h = container.clientHeight
      gl.setSize(w, h)
      camera.aspect = w > 0 && h > 0 ? w / h : 1
      camera.updateProjectionMatrix()

      resizeObserver = new ResizeObserver((entries) => {
        const r = renderer.value
        if (!r || disposed) return
        for (const entry of entries) {
          const width = entry.contentRect.width
          const height = entry.contentRect.height
          if (width === 0 || height === 0) continue
          r.setSize(width, height)
          camera.aspect = width / height
          camera.updateProjectionMatrix()
        }
      })
      resizeObserver.observe(container)
    }

    contextLostHandler = (e: Event): void => {
      e.preventDefault()
      stopLoop()
    }
    contextRestoredHandler = (): void => {
      startLoop()
    }
    canvas.addEventListener('webglcontextlost', contextLostHandler)
    canvas.addEventListener('webglcontextrestored', contextRestoredHandler)
  }

  // Watch canvasRef — supports both immediate and late binding
  watch(
    canvasRef,
    (canvas) => {
      if (canvas) initRenderer(canvas)
    },
    { immediate: true },
  )

  // ---- Teardown ----
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    stopLoop()

    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }

    const canvas = canvasRef.value
    if (canvas) {
      if (contextLostHandler) {
        canvas.removeEventListener('webglcontextlost', contextLostHandler)
      }
      if (contextRestoredHandler) {
        canvas.removeEventListener('webglcontextrestored', contextRestoredHandler)
      }
    }
    contextLostHandler = null
    contextRestoredHandler = null

    disposeObject(scene)
    scene.clear()

    const r = renderer.value
    if (r) {
      r.dispose()
      renderer.value = null
    }

    renderCallback = null
  }

  onBeforeUnmount(() => {
    dispose()
  })

  return {
    scene,
    camera,
    renderer,
    startLoop,
    stopLoop,
    setRenderCallback,
  }
}
