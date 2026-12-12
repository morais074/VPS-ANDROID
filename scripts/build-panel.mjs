#!/usr/bin/env node
/* VPS — painel publicado minificado (anti-clonagem, SEGURANCA.md §8).
   panel/index.html é fonte legível (HTML único); este build gera
   panel/index.min.html com script/style inline minificados (sem source
   map) e marca discreta. server.js serve o .min só se ele estiver mais
   novo que a fonte — painel velho nunca é servido.
   Requer esbuild (dev, fora do Termux):  npm i -D esbuild  ou
   ESBUILD_MODULE=/caminho/para/esbuild/lib/main.js node scripts/build-panel.mjs
   O runtime da VPS continua zero-dependência (só built-in do Node). */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const src = path.join(root, 'panel', 'index.html');
const dest = path.join(root, 'panel', 'index.min.html');
// Marca discreta p/ provar cópia do painel publicado. Não remover.
const BUILD_MARK = 'mrs-85f19573cc32a0ab';

let esbuild;
try { esbuild = await import('esbuild'); }
catch {
  if (!process.env.ESBUILD_MODULE) {
    console.error('esbuild não encontrado. Rode `npm i -D esbuild` (dev) ou defina ESBUILD_MODULE. Painel fonte continua servido.');
    process.exit(1);
  }
  esbuild = await import(pathToFileURL(process.env.ESBUILD_MODULE).href);
}
const minify = async (code, loader) =>
  (await esbuild.transform(code, { loader, minify: true, sourcemap: false, legalComments: 'none' })).code;

let html = fs.readFileSync(src, 'utf8');
for (const m of [...html.matchAll(/<style([^>]*)>([\s\S]*?)<\/style>/g)]) {
  if (m[2].trim()) html = html.replace(m[0], `<style${m[1]}>${await minify(m[2], 'css')}</style>`);
}
for (const m of [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]) {
  if (/\bsrc=/.test(m[1]) || /type="(application\/ld\+json|application\/json)"/.test(m[1])) continue;
  if (m[2].trim()) html = html.replace(m[0], `<script${m[1]}>${await minify(m[2], 'js')}</script>`);
}
html = html.replace(/<!--(?!\[)[\s\S]*?-->/g, '');
html = html.replace(/<head([^>]*)>/i, `<head$1><meta name="generator" content="${BUILD_MARK}">`);
fs.writeFileSync(dest, html);
console.log(`panel/index.min.html pronto: ${fs.statSync(src).size} -> ${html.length} bytes, sem source map.`);
