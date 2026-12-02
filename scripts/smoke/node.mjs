import * as lib from '../../dist/index.js';
import { runSmoke } from './run.mjs';

const passed = await runSmoke(lib);
console.log(`ESM on Node.js ${process.version}: ${passed.length} checks passed.`);
