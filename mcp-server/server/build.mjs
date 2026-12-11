// Bundles the server with the studio modules it reuses (from the pinned upstream checkout) into dist/server.js.
import * as esbuild from 'esbuild';
import path from 'node:path';

const STUDIO = path.resolve(process.env.STUDIO_SRC || '../upstream/src');
const studioAlias = {
  name: 'studio',
  setup(b) {
    // Vite-only import.meta.glob in services/presets.ts: use the node stand-in.
    b.onResolve({ filter: /services\/presets$/ }, () => ({ path: path.resolve('presets-node.js') }));
    b.onResolve({ filter: /^@studio\// }, async (a) => b.resolve(`./${a.path.slice('@studio/'.length)}`, { resolveDir: STUDIO, kind: a.kind }));
    // vue and pinia come from the studio's own lockfile.
    b.onResolve({ filter: /^(vue|pinia)$/ }, async (a) => (a.pluginData === 'studio' ? undefined
      : b.resolve(a.path, { resolveDir: STUDIO, kind: a.kind, pluginData: 'studio' })));
  },
};
await esbuild.build({
  entryPoints: ['server.js'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  outfile: 'dist/server.js',
  plugins: [studioAlias],
  external: ['@resvg/resvg-js'], // native addon, copied into the runtime image
  define: { 'process.env.NODE_ENV': '"production"', __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false' },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'info',
});
