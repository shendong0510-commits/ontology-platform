import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));

// 端口只在 server/local/ports.py 定义一次，Node 侧通过它读取。
export function readPorts() {
  const python = resolve(root, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
  const result = spawnSync(python, ['-B', resolve(root, 'server/local/ports.py')], {
    cwd: root,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error?.code === 'ENOENT') {
    throw new Error('缺少项目虚拟环境 .venv，请先运行 uv sync --frozen --python 3.12');
  }
  if (result.error) throw new Error(`无法读取端口配置：${result.error.message}`);
  if (result.status !== 0) throw new Error(result.stderr.trim() || `端口配置解析失败，退出码 ${result.status}`);
  return JSON.parse(result.stdout);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(readPorts()));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
