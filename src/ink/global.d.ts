/**
 * Global type declarations for the ink rendering layer.
 */

// Extend globalThis with animation frame polyfills used by the ink renderer
declare global {
  var requestAnimationFrame: ((callback: (time: number) => void) => number) | undefined
  var cancelAnimationFrame: ((id: number) => void) | undefined
}

export {}
