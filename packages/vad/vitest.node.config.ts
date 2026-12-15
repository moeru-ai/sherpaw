import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'vad-node',
    environment: 'node',
    include: ['tests/**/*.node.test.ts'],
    testTimeout: 120000,
  },
})
