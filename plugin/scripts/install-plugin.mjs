import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginSrcRoot = path.resolve(__dirname, '..');
const coreSrcDir = path.resolve(pluginSrcRoot, '..', 'src').replace(/\\/g, '/');
const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-usage-panel');

// 1. Build UI and bundled MCP server
execFileSync(process.execPath, [path.join(__dirname, 'build.mjs')], {
  stdio: 'inherit'
});

// 2. Stage files into ~/.gemini/config/plugins/agy-usage-panel
fs.mkdirSync(path.join(targetDir, 'assets'), { recursive: true });
fs.mkdirSync(path.join(targetDir, 'dist'), { recursive: true });

fs.copyFileSync(path.join(pluginSrcRoot, 'plugin.json'), path.join(targetDir, 'plugin.json'));
fs.copyFileSync(
  path.join(pluginSrcRoot, 'assets', 'logo.svg'),
  path.join(targetDir, 'assets', 'logo.svg')
);
fs.copyFileSync(
  path.join(pluginSrcRoot, 'dist', 'panel.html'),
  path.join(targetDir, 'dist', 'panel.html')
);
fs.copyFileSync(
  path.join(pluginSrcRoot, 'dist', 'mcp-server.mjs'),
  path.join(targetDir, 'dist', 'mcp-server.mjs')
);

const mcpConfig = {
  mcpServers: {
    monitor: {
      command: 'node',
      args: ['${PLUGIN_ROOT}/dist/mcp-server.mjs'],
      env: {
        AGY_USAGE_CORE_DIR: coreSrcDir
      }
    }
  }
};

fs.writeFileSync(
  path.join(targetDir, 'mcp_config.json'),
  JSON.stringify(mcpConfig, null, 2) + '\n',
  'utf8'
);

console.log(`Installed plugin agy-usage-panel to ${targetDir}`);
