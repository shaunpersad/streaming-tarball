import { expect, it } from 'vitest';
import * as lib from '../../dist/index.js';
import { runSmoke } from './run.mjs';

it('runs the built package', async () => {
  const passed = await runSmoke(lib);
  expect(passed).toHaveLength(7);
});
