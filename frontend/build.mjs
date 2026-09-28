import { build } from 'esbuild';
import { compile } from 'svelte/compiler';
import { readFile, mkdir, writeFile } from 'node:fs/promises';

// The bundle ships inside the drone-traj Python package, which serves it.
const out = '../python/drone_traj/static';
await mkdir(out, { recursive: true });
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  outdir: out,
  entryNames: 'app',
  format: 'esm',
  target: 'es2022',
  minify: true,
  sourcemap: true,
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
await writeFile(
  `${out}/index.html`,
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#ffffff"><title>drone-traj · Flight planner</title><link rel="stylesheet" href="/app.css"></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`,
);
console.log('Built the operator UI into python/drone_traj/static');
