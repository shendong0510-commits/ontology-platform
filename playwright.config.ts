import { defineConfig } from '@playwright/test';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Ports } from './scripts/ports.mjs';

const root = resolve(__dirname);
const python = resolve(root, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
const ports: Ports = JSON.parse(execFileSync(process.execPath, [resolve(root, 'scripts/ports.mjs')], { encoding: 'utf8' }));
const baseURL = 'http://127.0.0.1:' + ports.backend;

export default defineConfig({
  testDir: './tests/browser',
  outputDir: './test-results/browser',
  workers: 1,
  use: { baseURL, browserName: 'chromium', locale: 'zh-CN', trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 900 } } },
    { name: 'compact', use: { viewport: { width: 1280, height: 720 } } },
  ],
  webServer: {
    command: '"' + python + '" -B "' + resolve(root, 'tests/browser/serve.py') + '"',
    cwd: root,
    url: baseURL + '/api/health',
    reuseExistingServer: false,
    timeout: 45000,
  },
});
