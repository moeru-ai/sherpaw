// cspell:ignore fbank preemphasis povey

/** Samples of one 25 ms frame at 16 kHz. */
const FRAME_LENGTH = 400
/** Samples between frames: 10 ms. */
const FRAME_SHIFT = 160
const FFT_SIZE = 512
const MEL_BINS = 80
const PREEMPHASIS = 0.97
const FLOAT_EPSILON = 1.1920928955078125e-7

/** Kaldi's Povey window: a Hann window to the power of 0.85. */
const WINDOW = Float64Array.from({ length: FRAME_LENGTH }, (_, i) => (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FRAME_LENGTH - 1))) ** 0.85)

const melScale = (frequency: number) => 1127 * Math.log(1 + frequency / 700)

/** Kaldi mel banks: 80 triangles, equally spaced on the mel scale from 20 Hz to 8 kHz, over FFT bins 0–255. */
const MEL_BANKS: Array<{ first: number, weights: Float64Array }> = (() => {
  const low = melScale(20)
  const delta = (melScale(8000) - low) / (MEL_BINS + 1)
  const binWidth = 16000 / FFT_SIZE

  return Array.from({ length: MEL_BINS }, (_, bin) => {
    const left = low + bin * delta
    const center = left + delta
    const right = center + delta
    const weights: number[] = []
    let first = -1

    for (let i = 0; i < FFT_SIZE / 2; i++) {
      const mel = melScale(binWidth * i)

      if (mel > left && mel < right) {
        first = first < 0 ? i : first
        weights.push(mel <= center ? (mel - left) / (center - left) : (right - mel) / (right - center))
      }
    }

    return { first, weights: Float64Array.from(weights) }
  })
})()

const BIT_REVERSED = Uint16Array.from({ length: FFT_SIZE }, (_, i) => {
  let reversed = 0

  for (let bit = 0, value = i; bit < 9; bit++, value >>= 1)
    reversed = (reversed << 1) | (value & 1)

  return reversed
})

/** In-place radix-2 FFT of 512 points. */
function fft(real: Float64Array, imaginary: Float64Array): void {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = BIT_REVERSED[i]!

    if (j > i) {
      [real[i], real[j]] = [real[j]!, real[i]!]
      ;[imaginary[i], imaginary[j]] = [imaginary[j]!, imaginary[i]!]
    }
  }

  for (let size = 2; size <= FFT_SIZE; size *= 2) {
    const step = -2 * Math.PI / size

    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let k = 0; k < size / 2; k++) {
        const cos = Math.cos(step * k)
        const sin = Math.sin(step * k)
        const a = start + k
        const b = a + size / 2
        const tr = real[b]! * cos - imaginary[b]! * sin
        const ti = real[b]! * sin + imaginary[b]! * cos

        real[b] = real[a]! - tr
        imaginary[b] = imaginary[a]! - ti
        real[a] = real[a]! + tr
        imaginary[a] = imaginary[a]! + ti
      }
    }
  }
}

/** One frame of 80 log mel energies, as kaldi-native-fbank computes it without dither and energy. */
function frameFbank(frame: Float64Array): Float32Array {
  const real = new Float64Array(FFT_SIZE)
  const imaginary = new Float64Array(FFT_SIZE)
  let mean = 0

  for (let i = 0; i < FRAME_LENGTH; i++)
    mean += frame[i]!

  mean /= FRAME_LENGTH

  for (let i = 0; i < FRAME_LENGTH; i++)
    real[i] = frame[i]! - mean

  for (let i = FRAME_LENGTH - 1; i > 0; i--)
    real[i] = real[i]! - PREEMPHASIS * real[i - 1]!

  real[0] = real[0]! - PREEMPHASIS * real[0]!

  for (let i = 0; i < FRAME_LENGTH; i++)
    real[i] = real[i]! * WINDOW[i]!

  fft(real, imaginary)

  const out = new Float32Array(MEL_BINS)

  MEL_BANKS.forEach(({ first, weights }, bin) => {
    let energy = 0

    for (let i = 0; i < weights.length; i++)
      energy += weights[i]! * (real[first + i]! ** 2 + imaginary[first + i]! ** 2)

    out[bin] = Math.log(Math.max(energy, FLOAT_EPSILON))
  })

  return out
}

/** Streams 80-dimensional Kaldi fbank frames (25 ms, 10 ms shift, edges snipped) from 16 kHz int16-scale samples. */
export function createKaldiFbank() {
  let pending = new Float64Array(0)

  return {
    /** Adds samples and returns the frames that became complete. */
    accept(samples: Float32Array | Float64Array): Float32Array[] {
      const joined = new Float64Array(pending.length + samples.length)

      joined.set(pending)
      joined.set(samples, pending.length)

      const frames: Float32Array[] = []
      let start = 0

      for (; start + FRAME_LENGTH <= joined.length; start += FRAME_SHIFT)
        frames.push(frameFbank(joined.subarray(start, start + FRAME_LENGTH)))

      pending = joined.slice(start)
      return frames
    },
    reset() {
      pending = new Float64Array(0)
    },
  }
}
