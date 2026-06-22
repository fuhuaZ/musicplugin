/* ============================================================
   Color palettes for visualizer modes
   Each palette returns a function (t in [0,1]) -> CSS color
   ============================================================ */

import { Color } from 'three'

export type ColorMode = 'neon' | 'fire' | 'ocean'

export interface RGB {
  r: number
  g: number
  b: number
}

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t

const rgb = (r: number, g: number, b: number): string => `rgb(${r | 0}, ${g | 0}, ${b | 0})`

const lerpColor = (c1: RGB, c2: RGB, t: number): string => {
  return rgb(lerp(c1.r, c2.r, t), lerp(c1.g, c2.g, t), lerp(c1.b, c2.b, t))
}

const lerpMulti = (stops: Array<[number, RGB]>, t: number): string => {
  const clamped = Math.max(0, Math.min(1, t))
  for (let i = 0; i < stops.length - 1; i += 1) {
    const [p1, c1] = stops[i]!
    const [p2, c2] = stops[i + 1]!
    if (clamped >= p1 && clamped <= p2) {
      const local = (clamped - p1) / (p2 - p1 || 1)
      return lerpColor(c1, c2, local)
    }
  }
  const last = stops[stops.length - 1]![1]
  return rgb(last.r, last.g, last.b)
}

/* ---------- Palettes ---------- */

const NEON: Array<[number, RGB]> = [
  [0.0, { r: 0, g: 240, b: 255 }],   // cyan
  [0.5, { r: 157, g: 77, b: 255 }],  // violet
  [1.0, { r: 255, g: 0, b: 170 }],   // magenta
]

const FIRE: Array<[number, RGB]> = [
  [0.0, { r: 30, g: 0, b: 60 }],     // deep purple
  [0.35, { r: 255, g: 0, b: 90 }],   // crimson
  [0.7, { r: 255, g: 140, b: 0 }],   // orange
  [1.0, { r: 255, g: 245, b: 180 }], // pale yellow
]

const OCEAN: Array<[number, RGB]> = [
  [0.0, { r: 2, g: 8, b: 40 }],      // abyss
  [0.4, { r: 0, g: 110, b: 180 }],   // deep blue
  [0.75, { r: 0, g: 230, b: 200 }],  // turquoise
  [1.0, { r: 180, g: 255, b: 240 }], // foam
]

const PALETTES: Record<ColorMode, Array<[number, RGB]>> = {
  neon: NEON,
  fire: FIRE,
  ocean: OCEAN,
}

export const paletteColor = (mode: ColorMode, t: number): string => {
  return lerpMulti(PALETTES[mode], t)
}

export const paletteColorRGB = (mode: ColorMode, t: number): [number, number, number] => {
  const stops = PALETTES[mode]
  const clamped = Math.max(0, Math.min(1, t))
  for (let i = 0; i < stops.length - 1; i += 1) {
    const [p1, c1] = stops[i]!
    const [p2, c2] = stops[i + 1]!
    if (clamped >= p1 && clamped <= p2) {
      const local = (clamped - p1) / (p2 - p1 || 1)
      return [
        lerp(c1.r, c2.r, local) / 255,
        lerp(c1.g, c2.g, local) / 255,
        lerp(c1.b, c2.b, local) / 255,
      ]
    }
  }
  const last = stops[stops.length - 1]![1]
  return [last.r / 255, last.g / 255, last.b / 255]
}

export const paletteThreeColor = (mode: ColorMode, t: number): Color => {
  const [r, g, b] = paletteColorRGB(mode, t)
  return new Color(r, g, b)
}

export const paletteAccent = (mode: ColorMode): string => {
  switch (mode) {
    case 'fire':
      return '#ff5cae'
    case 'ocean':
      return '#7ef0ff'
    case 'neon':
    default:
      return '#00f0ff'
  }
}

export const paletteGlow = (mode: ColorMode): string => {
  switch (mode) {
    case 'fire':
      return 'rgba(255, 110, 30, 0.55)'
    case 'ocean':
      return 'rgba(0, 200, 230, 0.5)'
    case 'neon':
    default:
      return 'rgba(0, 240, 255, 0.5)'
  }
}

export const paletteBackground = (mode: ColorMode): string => {
  switch (mode) {
    case 'fire':
      return 'radial-gradient(circle at 50% 60%, rgba(255, 80, 30, 0.18), transparent 60%)'
    case 'ocean':
      return 'radial-gradient(circle at 50% 60%, rgba(0, 120, 180, 0.22), transparent 60%)'
    case 'neon':
    default:
      return 'radial-gradient(circle at 50% 60%, rgba(0, 240, 255, 0.12), transparent 60%)'
  }
}
