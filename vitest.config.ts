import { defineConfig } from 'vitest/config';
import { runtimes } from './vitest.projects.js';

export default defineConfig({
  test: {
    projects: runtimes(['test/**/*.test.ts']),
  },
});
