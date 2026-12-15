import type { WebAssemblyModule } from '@sherpaw/shared'

import type { OnlineRecognizer, OnlineRecognizerConfig, OnlineRecognizerType, OnlineStream } from './asr'
import type { TimedToken } from './tokens'

import { createOnlineRecognizer, OnlineRecognizerTypes } from './asr'

/** Seconds of silence that end a stream at `skip`. */
const SKIP_SILENCE = 0.5

/** Optional execution backend. Ownership transfers to createStreamingRecognizer, including on initialization failure. */
export interface StreamingBackend {
  decode: (recognizer: OnlineRecognizer, stream: OnlineStream) => Promise<void>
  dispose: () => Promise<void>
}

export interface StreamingRecognizer {
  /** Mono PCM at the configured sample rate. Keep samples unchanged until this promise resolves. */
  accept: (samples: Float32Array) => Promise<string>
  /**
   * Passes over `samples` samples that the caller does not decode, such as silence between speech. The current stream
   * ends as at `finish` and keeps its text; the next `accept` starts a new stream at the time after the skipped samples.
   * A caller that skips decides where segments end and can turn endpoint detection off.
   */
  skip: (samples: number) => Promise<string>
  finish: () => Promise<string>
  /**
   * The tokens of the text after the last `accept` or `finish`, in order. Empty for models without
   * timestamps, such as Paraformer.
   */
  tokens: () => readonly TimedToken[]
  /**
   * Samples taken so far at the configured sample rate, including the silence that `finish` adds and the samples that
   * `skip` passed over. Token times count from the first of them.
   */
  received: () => number
  dispose: () => Promise<void>
}

/**
 * Tokens of one result with times from the first accepted sample, and their probabilities when the result has
 * `ys_probs` (log probabilities) for every token. Results without timestamps give none. `origin` is the time of the
 * stream's first sample.
 */
function timedTokens(result: { tokens?: string[], timestamps?: number[], ys_probs?: number[], start_time?: number }, origin: number): TimedToken[] {
  const { tokens = [], timestamps = [], ys_probs: logProbabilities = [], start_time: start = 0 } = result
  if (timestamps.length !== tokens.length)
    return []
  const scored = logProbabilities.length === tokens.length
  return tokens.map((text, i) => {
    const time = origin + start + timestamps[i]!
    return scored ? { text, time, probability: Math.exp(logProbabilities[i]!) } : { text, time }
  })
}

/**
 * One recording, using the existing Sherpa recognizer/stream bindings.
 * Calls are serialized so asynchronous inference cannot overlap finish or disposal.
 * The caller owns the module and model files; use a dedicated module for WebGPU.
 */
export async function createStreamingRecognizer(
  module: WebAssemblyModule,
  config?: OnlineRecognizerConfig & { type?: OnlineRecognizerType },
  backend?: StreamingBackend,
): Promise<StreamingRecognizer> {
  let recognizer: OnlineRecognizer | undefined
  /** The current stream; none after `skip` until the next `accept`. */
  let stream: OnlineStream | undefined
  try {
    recognizer = createOnlineRecognizer(module, config)
    stream = recognizer.createStream()
    if (!stream.handle)
      throw new Error('Failed to create the online stream')
  }
  catch (error) {
    recognizer?.free()
    await backend?.dispose()
    throw error
  }
  const native = recognizer
  const sampleRate = native.config.featConfig?.sampleRate ?? 16000
  const completed: string[] = []
  const completedTokens: TimedToken[] = []
  let partialTokens: TimedToken[] = []
  /** The text of the current segment. */
  let partial = ''
  let received = 0
  /** Samples that the current stream has taken, including audio that it got again after an endpoint. */
  let streamSamples = 0
  /** Seconds from the first accepted sample to the first sample of the current stream. */
  let origin = 0
  /** The latest `rule2MinTrailingSilence` seconds of accepted audio, for the stream after an endpoint. */
  let recent = new Float32Array(0)
  const keep = Math.round((native.config.rule2MinTrailingSilence ?? 1.2) * sampleRate)
  let text = ''
  let finished = false
  let failure: unknown
  let pending = Promise.resolve()
  let disposal: Promise<void> | undefined

  function remember(samples: Float32Array) {
    const next = new Float32Array(Math.min(keep, recent.length + samples.length))
    const fromSamples = Math.min(samples.length, next.length)
    next.set(recent.subarray(recent.length - (next.length - fromSamples)))
    next.set(samples.subarray(samples.length - fromSamples), next.length - fromSamples)
    recent = next
  }

  /**
   * Starts the segment after an endpoint. sherpa-onnx `reset` keeps the encoder state, and after speech and a long
   * silence or noise the 8-language zipformer2 then lost the next first clause (3 of 8 Japanese turns of a fake
   * microphone file); a new stream after a segment with words starts from the initial state. The new
   * stream gets the latest `rule2MinTrailingSilence` seconds again, because the old stream had not decoded all of them
   * yet. After an endpoint of rule 2 these seconds hold no word of the ended segment. When they do (rule 3 ends a
   * segment inside speech) or the words have no times, the stream is reset as before. After an empty segment (rule 1,
   * which comes every few seconds of silence) the stream is reset too: new streams there decoded 34% more audio of the
   * same file and did not lower the error rate.
   */
  function nextSegment(active: OnlineStream, ended: string, last: TimedToken | undefined) {
    const start = (received - recent.length) / sampleRate
    const next = ended && last && last.time < start ? native.createStream() : undefined

    if (!next?.handle) {
      native.reset(active)
      return
    }
    active.free()
    stream = next
    origin = start
    streamSamples = recent.length
    next.acceptWaveform(sampleRate, recent)
  }

  /** Moves the text and tokens of the current segment to the completed ones. */
  function complete() {
    if (partial)
      completed.push(partial)
    completedTokens.push(...partialTokens)
    partial = ''
    partialTokens = []
  }

  function enqueue(action: () => Promise<string>) {
    if (disposal)
      return Promise.reject(new Error('Recognizer is disposed'))
    const result = pending.then(() => {
      if (failure)
        throw failure
      return action()
    })
    pending = result.then(() => {}, (error) => {
      failure = error
    })
    return result
  }

  /** Decodes what `active` can decode. `endpoints`: whether an endpoint ends the segment. */
  async function drain(active: OnlineStream, endpoints: boolean) {
    while (native.isReady(active)) {
      if (backend)
        await backend.decode(native, active)
      else
        native.decode(active)
    }
    const result = native.getResult(active)
    partial = result.text as string
    partialTokens = timedTokens(result, origin)
    text = [...completed, partial].filter(Boolean).join(' ')
    if (endpoints && native.isEndpoint(active)) {
      const ended = partial
      const last = partialTokens.at(-1)
      complete()
      nextSegment(active, ended, last)
    }
    return text
  }

  /** Ends the input of `active`: Paraformer's final flag, or `seconds` of silence for the other families. */
  function endInput(active: OnlineStream, seconds: number) {
    const silence = config?.type === OnlineRecognizerTypes.Paraformer ? 0 : Math.round(seconds * sampleRate)
    if (silence)
      active.acceptWaveform(sampleRate, new Float32Array(silence))
    else
      active.setOption('is_final', '1')
    active.inputFinished()
    return silence
  }

  return {
    /** Triggering workflow: audio input -> OnlineStream.acceptWaveform -> decode and endpoint accumulation. */
    accept: samples => enqueue(async () => {
      if (finished)
        throw new Error('Input is already finished')
      if (!stream) {
        const next = native.createStream()
        if (!next.handle)
          throw new Error('Failed to create the online stream')
        stream = next
        origin = received / sampleRate
        streamSamples = 0
      }
      const active = stream
      active.acceptWaveform(sampleRate, samples)
      received += samples.length
      streamSamples += samples.length
      remember(samples)
      return drain(active, true)
    }),
    /** Triggering workflow: caller's speech gate closes -> end of the current stream -> the time axis moves on. */
    skip: count => enqueue(async () => {
      if (finished)
        throw new Error('Input is already finished')
      if (stream && streamSamples) {
        const active = stream
        endInput(active, SKIP_SILENCE)
        await drain(active, false)
        complete()
      }
      stream?.free()
      stream = undefined
      recent = new Float32Array(0)
      received += count
      return text
    }),
    /** Triggering workflow: recording Stop -> family-specific final context -> final transcript. */
    finish: () => enqueue(async () => {
      if (finished)
        return text
      finished = true
      if (!stream)
        return text
      const active = stream
      received += endInput(active, 1)
      return drain(active, false)
    }),
    tokens: () => [...completedTokens, ...partialTokens],
    received: () => received,
    /** Triggering workflow: recording release -> pending inference completes -> native and backend cleanup. */
    dispose() {
      disposal ??= pending.then(async () => {
        try {
          stream?.free()
          native.free()
        }
        finally {
          await backend?.dispose()
        }
      })
      return disposal
    },
  }
}
