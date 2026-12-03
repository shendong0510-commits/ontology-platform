import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { readPorts } from '../scripts/ports.mjs';

const root = resolve(import.meta.dirname, '..');
const ports = readPorts();
const dependencyRoot = realpathSync(resolve(root, 'node_modules'));
const backend = `http://127.0.0.1:${ports.backend}`;
const viteHosts = new Set([`127.0.0.1:${ports.vite}`, `localhost:${ports.vite}`]);
const guardedMcpHeaders = [
  'origin', 'authorization', 'x-profile-id', 'content-type',
  'mcp-session-id', 'mcp-protocol-version', 'content-length',
];

export default defineConfig({
  root: resolve(root, 'web'),
  cacheDir: resolve(root, '.cache/vite'),
  plugins: [react()],
  resolve: { alias: { '@': resolve(root, 'web/src') } },
  server: {
    host: '127.0.0.1',
    port: ports.vite,
    strictPort: true,
    // node_modules 可能是指向项目外的目录联接，单独放行依赖目录，其余路径仍受限。
    fs: { allow: [root, dependencyRoot] },
    proxy: {
      // 本机会话用页面来源与 Host 核对身份请求，开发代理需保留浏览器访问的端口。
      '/api/local/session': { target: backend, changeOrigin: false },
      '/api': backend,
      '^/mcp/consume(?:\\?|$)': {
        target: backend,
        changeOrigin: true,
        bypass(request) {
          const host = request.headers.host ?? '';
          const headers = request.headersDistinct;
          // Node may combine or discard duplicate headers before forwarding.
          if (!viteHosts.has(host) || headers.host?.length !== 1 ||
              guardedMcpHeaders.some(name => (headers[name]?.length ?? 0) > 1)) return false;
          const origin = headers.origin?.[0];
          if (origin !== undefined) {
            if (origin !== `http://${host}`) return false;
            request.headers.origin = backend;
          }
        },
      },
    },
  },
});
