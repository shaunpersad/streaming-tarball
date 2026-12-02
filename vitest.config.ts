import { defineConfig } from 'vitest/config';
import { runtimes } from './vitest.projects.js';

export default defineConfig({
  test: {
    projects: runtimes(['test/**/*.test.ts']),
    // Coverage runs on the node project only. The workerd and browser projects run the same tests.
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      reporter: ['text'],
      thresholds: { 100: true },
    },
  },
});
