/** Settings of the FireRedVAD streaming post-processor. Frames are 10 ms. */
export interface FireRedVadPostprocessOptions {
  /** Frames in the moving average of the probability. Default 5. */
  smoothWindow?: number
  /** Smoothed probability from which a frame counts as speech. Default 0.4. */
  threshold?: number
  /** Frames before the detected start that the segment includes. Default 5. */
  padStart?: number
  /** Speech frames that start a segment. Default 8. */
  minSpeech?: number
  /** Frames after which a long segment is cut. Default 2000. */
  maxSpeech?: number
  /** Silence frames that end a segment. Default 20. */
  minSilence?: number
}

/** A segment boundary in frames. `end` is the frame after the last speech frame, without the closing silence. */
export type FireRedVadBoundary
  = | { type: 'start', frame: number }
    | { type: 'end', start: number, end: number }

/**
 * The state machine of FireRedVAD's `StreamVadPostprocessor`, frame by frame. Frame numbers count from 0. The
 * official timestamps end after the closing silence; this one reports where the speech ended.
 */
export function createFireRedVadPostprocessor(options: FireRedVadPostprocessOptions = {}) {
  const window = Math.max(1, options.smoothWindow ?? 5)
  const threshold = options.threshold ?? 0.4
  const padStart = Math.max(window, options.padStart ?? 5)
  const minSpeech = options.minSpeech ?? 8
  const maxSpeech = options.maxSpeech ?? 2000
  const minSilence = options.minSilence ?? 20
  let recent: number[] = []
  let sum = 0
  let frame = 0
  let state: 'silence' | 'possible-speech' | 'speech' | 'possible-silence' = 'silence'
  let speechCount = 0
  let silenceCount = 0
  let hitMaxSpeech = false
  let lastStart = -1
  /** Like the official `last_speech_end_frame`: the frame after the closing silence. A new segment starts after it. */
  let lastEnd = 0

  function end(speechEnd: number): FireRedVadBoundary {
    const boundary: FireRedVadBoundary = { type: 'end', start: lastStart, end: speechEnd }

    lastEnd = frame + 1
    lastStart = -1
    return boundary
  }

  return {
    /** Adds the probability of the next frame and returns the boundaries that it completes. */
    accept(probability: number): FireRedVadBoundary[] {
      const out: FireRedVadBoundary[] = []

      recent.push(probability)
      sum += probability

      if (recent.length > window)
        sum -= recent.shift()!

      const speech = sum / recent.length >= threshold

      if (hitMaxSpeech) {
        lastStart = frame
        hitMaxSpeech = false
        out.push({ type: 'start', frame })
      }

      if (state === 'silence') {
        if (speech) {
          state = 'possible-speech'
          speechCount++
        }
        else {
          silenceCount++
          speechCount = 0
        }
      }
      else if (state === 'possible-speech') {
        if (speech) {
          speechCount++

          if (speechCount >= minSpeech) {
            state = 'speech'
            lastStart = Math.max(0, frame - speechCount + 1 - padStart, lastEnd)
            silenceCount = 0
            out.push({ type: 'start', frame: lastStart })
          }
        }
        else {
          state = 'silence'
          silenceCount = 1
          speechCount = 0
        }
      }
      else {
        speechCount++

        if (speech) {
          state = 'speech'
          silenceCount = 0

          if (speechCount >= maxSpeech) {
            hitMaxSpeech = true
            speechCount = 0
            out.push(end(frame + 1))
          }
        }
        else if (state === 'speech') {
          state = 'possible-silence'
          silenceCount++
        }
        else {
          silenceCount++

          if (silenceCount >= minSilence) {
            state = 'silence'
            speechCount = 0
            out.push(end(frame + 1 - silenceCount))
          }
        }
      }

      frame++
      return out
    },
    reset() {
      recent = []
      sum = 0
      frame = 0
      state = 'silence'
      speechCount = 0
      silenceCount = 0
      hitMaxSpeech = false
      lastStart = -1
      lastEnd = 0
    },
  }
}
