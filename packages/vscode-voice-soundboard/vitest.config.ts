import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: ['src/test/**/*.test.ts'],
    alias: {
      vscode: fileURLToPath(new URL('./src/test/__mocks__/vscode.ts', import.meta.url)),
    },
  },
});
