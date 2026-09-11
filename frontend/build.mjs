import { build } from 'esbuild';
import { compile } from 'svelte/compiler';
import { readFile, mkdir, writeFile } from 'node:fs/promises';

await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  outdir: 'dist',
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
  'dist/index.html',
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#101b28"><title>drone-traj · Flight workspace</title><link rel="stylesheet" href="/app.css"></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`,
);
console.log('Built local flight viewer in frontend/dist');
