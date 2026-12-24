import { defineConfig } from 'vite';

// The runner image's fleet-host-cred: one self-contained file for plain Node 22.
export default defineConfig({
  build: {
    ssr: true,
    outDir: 'out/cred',
    emptyOutDir: true,
    target: 'node22',
    minify: false,
    rollupOptions: {
      input: { 'fleet-host-cred': 'src/host/credClientMain.ts' },
      output: { entryFileNames: '[name].mjs', format: 'es', inlineDynamicImports: true }
    }
  },
  ssr: { noExternal: true, target: 'node' }
});
