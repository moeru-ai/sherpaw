import { defineConfig } from 'vitest/config'

export default defineConfig(() => {
  return {
    test: {
      projects: [
        'packages/asr/vitest.config.ts',
        'packages/asr/vitest.node.config.ts',
        'packages/kws/vitest.config.ts',
        'packages/kws/vitest.node.config.ts',
        'packages/preloader',
        'packages/speaker-diarization/vitest.node.config.ts',
        'packages/speaker-identification',
        'packages/vad',
        'packages/vad/vitest.node.config.ts',
        'packages/vad-asr',
        'packages/vitest-plugin-fakemic',
        'packages/xsai-transcription',
      ],
    },
  }
})
