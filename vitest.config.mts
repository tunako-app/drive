import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';
import { ensureDevEnv } from './dev/env.mjs';

// Same generator as `npm run dev:env`: the tests read the S3 credentials from the environment.
Object.assign(process.env, { ...ensureDevEnv(), ...process.env });

// SWC (not esbuild) so `emitDecoratorMetadata` works: Nest resolves constructor injection from it.
export default defineConfig({
  plugins: [
    swc.vite({
      jsc: {
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
        target: 'es2022',
      },
    }),
  ],
  test: {
    include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
    testTimeout: 30000,
    hookTimeout: 60000,
    // One real stack (Postgres, NATS, OpenFGA, SeaweedFS), each file owns its own database and bucket.
    fileParallelism: false,
  },
});
