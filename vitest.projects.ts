import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { playwright } from '@vitest/browser-playwright';
import type { TestProjectInlineConfiguration } from 'vitest/config';

/**
 * The runtimes the package supports. Every test file runs once in each: Node.js, workerd, and three browser engines.
 */
export function runtimes(include: string[]): TestProjectInlineConfiguration[] {
  // A regression that hangs fails its test instead of stalling the run.
  const shared = { include, testTimeout: 15_000 };
  return [
    {
      test: { ...shared, name: 'node', environment: 'node' },
    },
    {
      plugins: [
        cloudflareTest({
          miniflare: {
            compatibilityDate: '2026-08-01',
          },
        }),
      ],
      test: { ...shared, name: 'workerd' },
    },
    {
      test: {
        ...shared,
        name: 'browser',
        browser: {
          enabled: true,
          headless: true,
          provider: playwright(),
          instances: [{ browser: 'chromium' }, { browser: 'firefox' }, { browser: 'webkit' }],
        },
      },
    },
  ];
}
