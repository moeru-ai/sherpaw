import type { WebAssemblyModule } from '@sherpaw/shared'

import { beforeEach, expect, it, vi } from 'vitest'

import { createOnlineRecognizer, OnlineRecognizerTypes } from './asr'
import { createStreamingRecognizer, createStreamingSession } from './streaming'

vi.mock('./asr', async original => ({
  ...await original<typeof import('./asr')>(),
  createOnlineRecognizer: vi.fn(),
}))

const module = {} as WebAssemblyModule
function nativeFixture() {
  let ready = false
  let result: Record<string, unknown> = { text: '' }
  function createStream() {
    return {
      handle: 1,
      acceptWaveform: vi.fn((_rate: number, _samples: Float32Array) => { ready = true }),
      setOption: vi.fn(),
      inputFinished: vi.fn(),
      free: vi.fn(),
    }
  }
  const stream = createStream()
  /** The streams that the recognizer created, in order; the first one is `stream`. */
  const streams: Array<typeof stream> = []
  const native = {
    config: { featConfig: { sampleRate: 16000 }, rule2MinTrailingSilence: 0.8 },
    createStream: vi.fn(() => {
      streams.push(streams.length ? createStream() : stream)
      return streams.at(-1)!
    }),
    isReady: () => ready,
    decode: vi.fn(() => { ready = false }),
    getResult: () => result,
    isEndpoint: vi.fn(() => false),
    reset: vi.fn(),
    free: vi.fn(),
  }
  vi.mocked(createOnlineRecognizer).mockReturnValue(native as unknown as ReturnType<typeof createOnlineRecognizer>)
  return { native, stream, streams, setText: (text: string) => {
    result = { text }
  }, setResult: (next: Record<string, unknown>) => {
    result = next
  } }
}

beforeEach(() => vi.clearAllMocks())

it('waits for suspended inference before finishing or freeing the native stream', async () => {
  const { native, stream, setText } = nativeFixture()
  let resume!: () => void
  const suspended = new Promise<void>((resolve) => {
    resume = resolve
  })
  const backend = {
    decode: vi.fn(async () => {
      await suspended
      native.decode()
      setText('final words')
    }),
    dispose: vi.fn(async () => {}),
  }
  const session = await createStreamingRecognizer(module, { type: OnlineRecognizerTypes.Paraformer }, backend)
  const accepting = session.accept(new Float32Array(320))
  await vi.waitFor(() => expect(backend.decode).toHaveBeenCalledOnce())
  const finishing = session.finish()
  const disposing = session.dispose()
  expect(session.dispose()).toBe(disposing)
  expect(stream.inputFinished).not.toHaveBeenCalled()
  expect(stream.free).not.toHaveBeenCalled()
  resume()
  expect(await accepting).toBe('final words')
  expect(await finishing).toBe('final words')
  await disposing
  expect(stream.setOption).toHaveBeenCalledWith('is_final', '1')
  expect(stream.acceptWaveform).toHaveBeenCalledOnce()
  expect(stream.free).toHaveBeenCalledOnce()
  expect(native.free).toHaveBeenCalledOnce()
  expect(backend.dispose).toHaveBeenCalledOnce()
  await expect(session.accept(new Float32Array())).rejects.toThrow('disposed')
})

it('keeps endpoint text and flushes the transducer tail exactly once', async () => {
  const { native, stream, setText } = nativeFixture()
  const session = await createStreamingRecognizer(module)
  setText('first')
  native.isEndpoint.mockReturnValueOnce(true)
  expect(await session.accept(new Float32Array(320))).toBe('first')
  expect(native.reset).toHaveBeenCalledOnce()
  setText('last')
  expect(await session.finish()).toBe('first last')
  expect(await session.finish()).toBe('first last')
  expect(stream.acceptWaveform.mock.calls.at(-1)).toEqual([16000, new Float32Array(16000)])
  expect(stream.inputFinished).toHaveBeenCalledOnce()
  expect(native.decode).toHaveBeenCalledTimes(2)
  // 320 samples of audio and the 1 s of silence that `finish` adds.
  expect(session.received()).toBe(320 + 16000)
  await session.dispose()
})

it('rejects a failed decode without publishing a result and still releases resources', async () => {
  const { native, stream } = nativeFixture()
  const getResult = vi.spyOn(native, 'getResult')
  const backend = {
    decode: vi.fn(async () => { throw new Error('GPU failed') }),
    dispose: vi.fn(async () => {}),
  }
  const session = await createStreamingRecognizer(module, undefined, backend)
  await expect(session.accept(new Float32Array(320))).rejects.toThrow('GPU failed')
  await expect(session.finish()).rejects.toThrow('GPU failed')
  expect(getResult).not.toHaveBeenCalled()
  await session.dispose()
  expect(stream.free).toHaveBeenCalledOnce()
  expect(native.free).toHaveBeenCalledOnce()
  expect(backend.dispose).toHaveBeenCalledOnce()
})

it('cleans up the recognizer and backend when native stream creation fails', async () => {
  const { native, stream } = nativeFixture()
  stream.handle = 0
  const backend = { decode: vi.fn(), dispose: vi.fn(async () => {}) }
  await expect(createStreamingRecognizer(module, undefined, backend)).rejects.toThrow('Failed to create the online stream')
  expect(native.free).toHaveBeenCalledOnce()
  expect(backend.dispose).toHaveBeenCalledOnce()
})

it('keeps token times across endpoints and reports none without timestamps', async () => {
  const { native, setResult } = nativeFixture()
  const session = await createStreamingRecognizer(module)
  // Times count from the stream start: start_time is where the current segment begins.
  setResult({ text: '你好', tokens: [' 你', ' 好'], timestamps: [0.4, 0.6], start_time: 0 })
  native.isEndpoint.mockReturnValueOnce(true)
  await session.accept(new Float32Array(320))
  setResult({ text: 'hello', tokens: [' hel', 'lo'], timestamps: [0.2, 0.32], start_time: 3 })
  await session.accept(new Float32Array(320))
  expect(session.tokens()).toEqual([{ text: ' 你', time: 0.4 }, { text: ' 好', time: 0.6 }, { text: ' hel', time: 3.2 }, { text: 'lo', time: 3.32 }])
  setResult({ text: 'hello' })
  await session.accept(new Float32Array(320))
  expect(session.tokens()).toEqual([{ text: ' 你', time: 0.4 }, { text: ' 好', time: 0.6 }])
  await session.dispose()
})

it('reports the probability of each token when the result has ys_probs', async () => {
  const { setResult } = nativeFixture()
  const session = await createStreamingRecognizer(module)
  setResult({ text: '你好', tokens: [' 你', ' 好'], timestamps: [0.4, 0.6], ys_probs: [Math.log(0.9), Math.log(0.25)], start_time: 0 })
  await session.accept(new Float32Array(320))
  expect(session.tokens()).toEqual([
    { text: ' 你', time: 0.4, probability: expect.closeTo(0.9) },
    { text: ' 好', time: 0.6, probability: expect.closeTo(0.25) },
  ])
  await session.dispose()
})

it('resets the stream after a segment with words by default, so that the next words keep the encoder state', async () => {
  const { native, stream, streams, setResult } = nativeFixture()
  const session = await createStreamingRecognizer(module)
  setResult({ text: 'first', tokens: [' fir', 'st'], timestamps: [0.4, 0.6], start_time: 0 })
  native.isEndpoint.mockReturnValueOnce(true)
  await session.accept(new Float32Array(32000))
  expect(native.reset).toHaveBeenCalledOnce()
  expect(native.reset).toHaveBeenCalledWith(stream)
  expect(stream.free).not.toHaveBeenCalled()
  expect(streams).toHaveLength(1)
  await session.dispose()
})

it('with restart new-stream, starts a new stream after a segment with words and feeds it the latest rule-2 seconds again', async () => {
  const { native, stream, streams, setResult } = nativeFixture()
  const session = await createStreamingRecognizer(module, { restart: 'new-stream' })
  const audio = Float32Array.from({ length: 32000 }, (_, i) => i)
  setResult({ text: 'first', tokens: [' fir', 'st'], timestamps: [0.4, 0.6], start_time: 0 })
  native.isEndpoint.mockReturnValueOnce(true)
  await session.accept(audio)
  expect(native.reset).not.toHaveBeenCalled()
  expect(stream.free).toHaveBeenCalledOnce()
  // rule2MinTrailingSilence is 0.8 s: the new stream starts 1.2 s into the recording.
  expect(streams[1]!.acceptWaveform).toHaveBeenCalledWith(16000, audio.subarray(19200))
  setResult({ text: 'hello', tokens: [' hel', 'lo'], timestamps: [0.9, 1.0], start_time: 0 })
  expect(await session.accept(new Float32Array(16000))).toBe('first hello')
  expect(session.tokens()).toEqual([{ text: ' fir', time: 0.4 }, { text: 'st', time: 0.6 }, { text: ' hel', time: 2.1 }, { text: 'lo', time: 2.2 }])
  expect(session.received()).toBe(48000)
  await session.dispose()
  expect(streams[1]!.free).toHaveBeenCalledOnce()
})

it('with restart new-stream, keeps the stream and resets it when the last word falls in the seconds a new stream would get again', async () => {
  const { native, streams, setResult } = nativeFixture()
  const session = await createStreamingRecognizer(module, { restart: 'new-stream' })
  // A rule-3 endpoint inside speech: the last word is 0.2 s before the end of 2 s of audio.
  setResult({ text: 'long', tokens: [' lo', 'ng'], timestamps: [0.4, 1.8], start_time: 0 })
  native.isEndpoint.mockReturnValueOnce(true)
  await session.accept(new Float32Array(32000))
  expect(native.reset).toHaveBeenCalledOnce()
  expect(streams).toHaveLength(1)
  await session.dispose()
})

it('with restart new-stream, resets the stream after an empty segment', async () => {
  const { native, streams } = nativeFixture()
  const session = await createStreamingRecognizer(module, { restart: 'new-stream' })
  native.isEndpoint.mockReturnValueOnce(true)
  await session.accept(new Float32Array(32000))
  expect(native.reset).toHaveBeenCalledOnce()
  expect(streams).toHaveLength(1)
  await session.dispose()
})

it('ends the stream at skip, keeps its words, and starts a new stream at the time after the skipped samples', async () => {
  const { native, stream, streams, setResult } = nativeFixture()
  const session = await createStreamingRecognizer(module)
  setResult({ text: 'first', tokens: [' fir', 'st'], timestamps: [0.4, 0.6], start_time: 0 })
  await session.accept(new Float32Array(16000))
  expect(await session.skip(48000)).toBe('first')
  // 0.5 s of silence ends the input, without endpoint handling and without moving the time axis.
  expect(stream.acceptWaveform.mock.calls.at(-1)).toEqual([16000, new Float32Array(8000)])
  expect(stream.inputFinished).toHaveBeenCalledOnce()
  expect(native.isEndpoint).toHaveBeenCalledOnce()
  expect(stream.free).toHaveBeenCalledOnce()
  expect(session.received()).toBe(64000)
  // The next stream starts 4 s into the recording.
  setResult({ text: 'second', tokens: [' sec', 'ond'], timestamps: [0.2, 0.5], start_time: 0 })
  expect(await session.accept(new Float32Array(16000))).toBe('first second')
  expect(streams).toHaveLength(2)
  expect(session.tokens()).toEqual([{ text: ' fir', time: 0.4 }, { text: 'st', time: 0.6 }, { text: ' sec', time: 4.2 }, { text: 'ond', time: 4.5 }])
  expect(session.received()).toBe(80000)
  await session.dispose()
  expect(streams[1]!.free).toHaveBeenCalledOnce()
})

it('skips without a stream or with an unused one, and finishes after a skip without new audio', async () => {
  const { stream, streams, setResult } = nativeFixture()
  const session = await createStreamingRecognizer(module)
  await session.skip(16000)
  await session.skip(16000)
  // The first stream had no audio: nothing to end.
  expect(stream.acceptWaveform).not.toHaveBeenCalled()
  expect(stream.free).toHaveBeenCalledOnce()
  setResult({ text: 'late', tokens: [' late'], timestamps: [0.3], start_time: 0 })
  await session.accept(new Float32Array(1600))
  expect(session.tokens()).toEqual([{ text: ' late', time: 2.3 }])
  await session.skip(1600)
  expect(await session.finish()).toBe('late')
  expect(session.received()).toBe(35200)
  await session.dispose()
  expect(streams).toHaveLength(2)
  expect(streams[1]!.free).toHaveBeenCalledOnce()
  await expect(session.skip(1)).rejects.toThrow('disposed')
})

it('runs a session on a recognizer of another binding and leaves it to the caller when no stream can be made', async () => {
  const { native, stream, setText } = nativeFixture()
  const release = vi.fn(async () => {})
  const session = createStreamingSession(native, { release })
  setText('native words')
  expect(await session.accept(new Float32Array(320))).toBe('native words')
  expect(await session.finish()).toBe('native words')
  await session.dispose()
  expect(stream.free).toHaveBeenCalledOnce()
  expect(native.free).toHaveBeenCalledOnce()
  expect(release).toHaveBeenCalledOnce()
  expect(createOnlineRecognizer).not.toHaveBeenCalled()

  const failing = nativeFixture()
  failing.stream.handle = 0
  expect(() => createStreamingSession(failing.native)).toThrow('Failed to create the online stream')
  expect(failing.native.free).not.toHaveBeenCalled()
})
