import { build } from 'esbuild';
import { compile } from 'svelte/compiler';
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

// The bundle ships inside the drone-traj Python package, which serves it.
const out = '../python/drone_traj/static';
await rm(`${out}/assets`, { recursive: true, force: true });
await rm(`${out}/cesium`, { recursive: true, force: true });
await mkdir(out, { recursive: true });

// The map renderer is served by the app itself, not a CDN, so blockers and
// proxies cannot stop it. Its version must match the one `src/cesium.ts` loads.
const { version } = JSON.parse(await readFile('node_modules/cesium/package.json', 'utf8'));
if (!(await readFile('src/cesium.ts', 'utf8')).includes(`CESIUM_VERSION = '${version}'`))
  throw new Error(`src/cesium.ts must load the installed Cesium ${version}.`);
for (const part of ['Cesium.js', 'Assets', 'ThirdParty', 'Widgets', 'Workers'])
  await cp(`node_modules/cesium/Build/Cesium/${part}`, `${out}/cesium/${version}/${part}`, {
    recursive: true,
  });
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  outdir: out,
  entryNames: 'app',
  format: 'esm',
  target: 'es2022',
  minify: true,
  sourcemap: true,
  // Fonts are emitted next to the bundle and served from /assets.
  loader: { '.woff2': 'file' },
  assetNames: 'assets/[name]-[hash]',
  publicPath: '/',
  conditions: ['svelte', 'browser', 'production'],
  plugins: [
    {
      name: 'svelte',
      setup(build) {
        build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
          const source = await readFile(path, 'utf8');
          const result = compile(source, { filename: path, generate: 'client', css: 'injected' });
          for (const warning of result.warnings) console.warn(`${path}: ${warning.message}`);
          return { contents: result.js.code, loader: 'js' };
        });
      },
    },
  ],
});
await copyFile('src/assets/logo.svg', `${out}/favicon.svg`);
await writeFile(
  `${out}/index.html`,
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#f5f5f7"><title>drone-traj</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/app.css"></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`,
);
console.log('Built the operator UI into python/drone_traj/static');
