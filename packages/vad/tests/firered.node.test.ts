// cspell:ignore fbank
import type { Buffer } from 'node:buffer'

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

import { createFireRedVad, createFireRedVadPostprocessor, createKaldiFbank } from '../src/firered'

interface Reference {
  syntheticFbank: { frames: number[], values: number[][], count: number }
  speech: { seconds: number, probs: number[], segments: number[][] }
}

const modelUrl = new URL('../../../models/firered-vad/firered-vad.onnx', import.meta.url)
const speechUrl = new URL('./fixtures/0-four-speakers-zh.wav', import.meta.url)

async function reference(): Promise<Reference> {
  return JSON.parse(await readFile(new URL('./reference/firered-vad.json', import.meta.url), 'utf8')) as Reference
}

/** The deterministic int16-scale signal of tests/scripts/firered-export.py. */
function synthetic(samples: number): Float64Array {
  const out = new Float64Array(samples)
  let seed = 12345

  for (let n = 0; n < samples; n++) {
    // Math.imul keeps the product exact; a plain product exceeds 2^53.
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7FFFFFFF
    const t = n / 16000
    const value = 3000 * Math.sin(2 * Math.PI * 220 * t) * (0.5 + 0.5 * Math.sin(2 * Math.PI * 3 * t)) + 1000 * Math.sin(2 * Math.PI * 1234 * t) + (seed / 2147483648 - 0.5) * 400

    out[n] = Math.round(value)
  }

  return out
}

function readWav(wav: Buffer): Float32Array {
  let pcm: Buffer | undefined

  for (let offset = 12; offset + 8 <= wav.length;) {
    const size = wav.readUInt32LE(offset + 4)

    if (wav.toString('ascii', offset, offset + 4) === 'data')
      pcm = wav.subarray(offset + 8, offset + 8 + size)

    offset += 8 + size + size % 2
  }

  return Float32Array.from({ length: pcm!.length / 2 }, (_, i) => pcm!.readInt16LE(i * 2) / 32768)
}

describe('kaldi fbank', () => {
  it('matches kaldi-native-fbank, also when the samples arrive in pieces', async () => {
    const { syntheticFbank } = await reference()
    const audio = synthetic(16000)
    const whole = createKaldiFbank().accept(audio)
    const streaming = createKaldiFbank()
    const pieces = [audio.subarray(0, 1000), audio.subarray(1000, 1001), audio.subarray(1001, 9000), audio.subarray(9000)].flatMap(piece => streaming.accept(piece))

    expect(whole).toHaveLength(syntheticFbank.count)
    expect(pieces).toHaveLength(syntheticFbank.count)
    syntheticFbank.frames.forEach((frame, index) => {
      syntheticFbank.values[index]!.forEach((value, bin) => {
        expect(whole[frame]![bin]).toBeCloseTo(value, 2)
        expect(pieces[frame]![bin]).toBe(whole[frame]![bin])
      })
    })
  })
})

describe('fireRedVAD post-processor', () => {
  it('starts after the minimum speech with the padding and ends at the last speech frame', () => {
    const postprocessor = createFireRedVadPostprocessor({ smoothWindow: 1, threshold: 0.5, padStart: 2, minSpeech: 3, minSilence: 4 })
    const probabilities = [0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]
    const boundaries = probabilities.flatMap(probability => postprocessor.accept(probability))

    expect(boundaries).toEqual([
      { type: 'start', frame: 3 },
      { type: 'end', start: 3, end: 11 },
    ])
  })

  it('ignores speech shorter than the minimum and cuts long segments', () => {
    const postprocessor = createFireRedVadPostprocessor({ smoothWindow: 1, threshold: 0.5, padStart: 0, minSpeech: 3, maxSpeech: 5, minSilence: 2 })
    const boundaries = [1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 0, 0].flatMap(probability => postprocessor.accept(probability))

    expect(boundaries).toEqual([
      { type: 'start', frame: 2 },
      { type: 'end', start: 2, end: 8 },
      { type: 'start', frame: 8 },
      { type: 'end', start: 8, end: 10 },
    ])
  })
})

describe.skipIf(!existsSync(modelUrl) || !existsSync(speechUrl))('fireRedVAD model', () => {
  it('reproduces the PyTorch probabilities and the official segments in 100 ms chunks', async () => {
    const { speech } = await reference()
    const audio = readWav(await readFile(speechUrl)).subarray(0, 16000 * speech.seconds)
    const vad = await createFireRedVad({ model: await readFile(modelUrl) })
    const probabilities: number[] = []
    const ends: Array<{ start: number, end: number }> = []

    try {
      for (let t = 0; t < audio.length; t += 1600) {
        const result = await vad.accept(audio.subarray(t, t + 1600))

        probabilities.push(...result.probabilities)
        result.events.forEach(event => event.type === 'end' && ends.push(event))
      }
    }
    finally {
      await vad.dispose()
    }

    expect(probabilities).toHaveLength(speech.probs.length)
    expect(Math.max(...probabilities.map((p, i) => Math.abs(p - speech.probs[i]!)))).toBeLessThan(1e-3)
    // The official end includes the 20 frames of closing silence.
    expect(ends.map(({ start, end }) => [Math.round(start * 100), Math.round(end * 100) + 20])).toEqual(speech.segments)
  })
})
