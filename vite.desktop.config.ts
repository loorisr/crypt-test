import { builtinModules } from 'node:module';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'dist-desktop',
    target: 'node24',
    minify: false,
    lib: { entry: { main: 'desktop/main.ts', preload: 'desktop/preload.ts' }, formats: ['cjs'], fileName: (_f, name) => `${name}.cjs` },
    rollupOptions: { external: ['electron', ...builtinModules.flatMap((m) => [m, `node:${m}`])] },
  },
});
