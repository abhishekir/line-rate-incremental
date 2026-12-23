import { defineConfig } from 'vitest/config';

// Relative asset paths so `dist/` can be hosted from any subdirectory.
export default defineConfig({
  base: './',
  // Some tests play whole generations with the bot: about 4 s each on an idle machine.
  test: { testTimeout: 20_000 },
});
