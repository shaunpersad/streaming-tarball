import { defineConfig } from 'vitest/config';
import { runtimes } from './vitest.projects.js';

// Runs the built package, not the sources, in every runtime. Build first with `npm run build`.
export default defineConfig({
  test: {
    projects: runtimes(['scripts/smoke/**/*.smoke.mjs']),
  },
});
