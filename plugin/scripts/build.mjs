import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, '..');
const uiDir = path.join(pluginRoot, 'ui');
const distDir = path.join(pluginRoot, 'dist');

fs.mkdirSync(distDir, { recursive: true });

// 1. Bundle browser UI JS (single-file inline for strict MCP App CSP)
const uiBundle = await esbuild.build({
  entryPoints: [path.join(uiDir, 'app.js')],
  bundle: true,
  write: false,
  format: 'iife',
  target: ['es2022'],
  minify: true
});

const jsCode = uiBundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const cssCode = fs.readFileSync(path.join(uiDir, 'styles.css'), 'utf8');
const template = fs.readFileSync(path.join(uiDir, 'template.html'), 'utf8');

const htmlOut = template
  .replace('/*__INLINE_CSS__*/', () => cssCode)
  .replace('/*__INLINE_JS__*/', () => jsCode);

const panelHtmlPath = path.join(distDir, 'panel.html');
fs.writeFileSync(panelHtmlPath, htmlOut, 'utf8');
const htmlKb = (Buffer.byteLength(htmlOut, 'utf8') / 1024).toFixed(1);
console.log(`Built ${panelHtmlPath} (${htmlKb} KB)`);

// 2. Bundle MCP stdio server into self-contained dist/mcp-server.mjs
await esbuild.build({
  entryPoints: [path.join(pluginRoot, 'server', 'mcp-server.mjs')],
  outfile: path.join(distDir, 'mcp-server.mjs'),
  bundle: true,
  platform: 'node',
  target: ['node22'],
  format: 'esm',
  packages: 'bundle',
  external: ['node:*'],
  banner: {
    js: `import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);`
  }
});

const serverStat = fs.statSync(path.join(distDir, 'mcp-server.mjs'));
console.log(`Built ${path.join(distDir, 'mcp-server.mjs')} (${(serverStat.size / 1024).toFixed(1)} KB)`);
