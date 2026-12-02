import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm', 'cjs'],
  /**
   * ES2021 runs in every supported runtime: Node.js 18, workerd, Chrome 85, Firefox 79, and Safari 14.1.
   * The web streams the extractor uses set the browser floor higher. The README lists it.
   */
  target: 'es2021',
  // No Node.js or browser globals are assumed, so one build serves Node.js, workerd, and browsers.
  platform: 'neutral',
  dts: true,
  sourcemap: true,
  clean: true,
});
