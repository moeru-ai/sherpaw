// cspell:ignore fbank dfsmn
import type { FireRedVadPostprocessOptions } from './postprocess'

import { createKaldiFbank } from './fbank'
import { createFireRedVadPostprocessor } from './postprocess'

export type { FireRedVadBoundary, FireRedVadPostprocessOptions } from './postprocess'

export { createKaldiFbank } from './fbank'
export { createFireRedVadPostprocessor } from './postprocess'

const BLOCKS = 8
const PROJECTION = 128
const CACHE_LENGTH = 19
/** Seconds per frame. */
const FRAME = 0.01

/** Options for loading FireRedVAD. */
export interface FireRedVadOptions extends FireRedVadPostprocessOptions {
  /** `firered-vad.onnx` from `models/firered-vad/build.sh`: the streaming DFSMN model with CMVN folded in. */
  model: Uint8Array | ArrayBuffer
  /** Paths to the onnxruntime-web JavaScript and WASM runtime files. */
  ortWasmPaths?: { mjs: string, wasm: string }
}

/** A speech boundary in seconds from the first sample. `end` is where the speech ended, before the closing silence. */
export type FireRedVadEvent
  = | { type: 'start', time: number }
    | { type: 'end', start: number, end: number }

/** What one call of `accept` found. */
export interface FireRedVadResult {
  /** Segment boundaries that became known. */
  events: FireRedVadEvent[]
  /** The speech probability of each new 10 ms frame, before smoothing. */
  probabilities: Float32Array
}

/** A loaded FireRedVAD that follows 16 kHz audio. */
export interface FireRedVad {
  /** Adds 16 kHz samples in [-1, 1]. */
  accept: (samples: Float32Array) => Promise<FireRedVadResult>
  /** Forgets the audio so far. */
  reset: () => void
  /** Releases the ONNX session. */
  dispose: () => Promise<void>
}

/**
 * Loads the FireRedVAD streaming model (FireRedTeam, Apache-2.0) in onnxruntime-web on one WASM thread. Features are
 * Kaldi fbank in JS; the official post-processor turns probabilities into segments. It sets the global
 * `ort.env.wasm` options.
 */
export async function createFireRedVad(options: FireRedVadOptions): Promise<FireRedVad> {
  const ort = await import('onnxruntime-web/wasm')

  ort.env.wasm.numThreads = 1

  if (options.ortWasmPaths)
    ort.env.wasm.wasmPaths = options.ortWasmPaths

  const session = await ort.InferenceSession.create(options.model instanceof Uint8Array ? options.model : new Uint8Array(options.model), { executionProviders: ['wasm'] })
  const fbank = createKaldiFbank()
  const postprocessor = createFireRedVadPostprocessor(options)
  const emptyCaches = () => Array.from({ length: BLOCKS }, () => new Float32Array(PROJECTION * CACHE_LENGTH))
  let caches = emptyCaches()
  let queue = Promise.resolve()

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(operation)

    queue = result.then(() => {}, () => {})
    return result
  }

  return {
    accept: samples => enqueue(async () => {
      // The model was trained on int16-scale samples.
      const frames = fbank.accept(Float32Array.from(samples, sample => sample * 32768))

      if (!frames.length)
        return { events: [], probabilities: new Float32Array(0) }

      const feat = new Float32Array(frames.length * 80)

      frames.forEach((frame, index) => feat.set(frame, index * 80))

      const inputs: Record<string, InstanceType<typeof ort.Tensor>> = { feat: new ort.Tensor('float32', feat, [1, frames.length, 80]) }

      caches.forEach((cache, index) => inputs[`cache_${index}`] = new ort.Tensor('float32', cache, [1, PROJECTION, CACHE_LENGTH]))

      const result = await session.run(inputs)

      caches = caches.map((_, index) => result[`new_cache_${index}`]!.data as Float32Array)

      const events: FireRedVadEvent[] = []
      const probabilities = result.probs!.data as Float32Array

      for (const probability of probabilities) {
        for (const boundary of postprocessor.accept(probability)) {
          events.push(boundary.type === 'start'
            ? { type: 'start', time: boundary.frame * FRAME }
            : { type: 'end', start: boundary.start * FRAME, end: boundary.end * FRAME })
        }
      }

      return { events, probabilities }
    }),
    reset() {
      fbank.reset()
      postprocessor.reset()
      caches = emptyCaches()
    },
    dispose: () => enqueue(async () => session.release()),
  }
}
