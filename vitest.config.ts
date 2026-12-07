import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
  },
  resolve: {
    // The unit tests run in Node; the TCP socket API only exists in the Workers runtime.
    alias: { 'cloudflare:sockets': new URL('./test/stubs/sockets.ts', import.meta.url).pathname },
  },
});
