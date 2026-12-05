import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const python = resolve(root, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
const npm = process.env.npm_execpath;
const fast = process.argv.includes('--fast');
const env = {
  ...process.env,
  ONTOLOGY_PORT_OFFSET: process.env.ONTOLOGY_PORT_OFFSET ?? '600',
  PYTHONDONTWRITEBYTECODE: '1',
  PYTHONIOENCODING: 'utf-8',
};
const fastTests = [
  'tests/kernel/test_package_dependencies.py',
  'tests/kernel/test_trusted_batch.py',
  'tests/test_app.py',
  'tests/rest/binding/test_content_and_text_contracts.py::test_local_registry_names_digests_duplicates_and_version_pins',
  'tests/rest/governance/test_publication.py::test_direct_publish_binds_checked_input_and_serializes_replays',
];

function run(program, args) {
  return new Promise((resolveExit, reject) => {
    const child = spawn(program, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolveExit();
      else reject(new Error(signal ? '进程收到 ' + signal : '退出码 ' + code));
    });
  });
}

const py = (...args) => run(python, ['-B', '-m', ...args]);
const web = (command, args = []) => run(process.execPath, [npm, 'run', command, '--workspace', 'web', ...args]);

async function fullPytest(scratch) {
  const entries = await readdir(join(root, 'tests'), { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && /^(?:test_.*|.*_test)\.py$/u.test(entry.name))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
  if (!files.length) throw new Error('tests 目录没有发现测试文件');
  const limit = Math.max(1, Number.parseInt(process.env.ONTOLOGY_PYTEST_JOBS ?? '', 10) || 4);
  const jobs = Math.min(availableParallelism(), files.length, limit);
  const groups = Array.from({ length: jobs }, () => []);
  files.forEach((file, index) => groups[index % jobs].push(file));
  console.log('pytest 并行进程数 ' + jobs);
  const results = await Promise.allSettled(groups.map((group, index) =>
    py('pytest', '-q', '--durations=20', '--basetemp', join(scratch, 'pytest-' + index), ...group)));
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length) throw new Error(failed.length + ' 组 pytest 失败');
}

async function main() {
  if (!existsSync(python)) throw new Error('缺少项目虚拟环境。请先运行 uv sync --frozen --python 3.12');
  if (!npm) throw new Error('请用 npm run check 或 npm run check:fast 启动');
  const temp = await realpath(tmpdir());
  const scratch = await mkdtemp(join(temp, 'ontology-check-'));
  if (dirname(await realpath(scratch)) !== temp) throw new Error('临时目录位置无效');
  const results = [];
  const steps = [
    ['ruff check', () => py('ruff', 'check')],
    ['ruff format --check', () => py('ruff', 'format', '--check')],
    ['mypy', () => py('mypy')],
    [fast ? 'pytest 快速用例' : 'pytest 全量', () => fast
      ? py('pytest', '-q', '--basetemp', join(scratch, 'pytest'), ...fastTests)
      : fullPytest(scratch)],
    ['前端 typecheck', () => web('typecheck')],
    ['前端 lint', () => web('lint')],
    ['Prettier', () => web('format:check')],
  ];
  if (!fast) steps.push(['前端 build', () =>
    web('build', ['--', '--configLoader', 'runner', '--outDir', join(scratch, 'dist')])]);

  const totalStart = performance.now();
  try {
    for (const [name, step] of steps) {
      console.log('\n检查 ' + name);
      const start = performance.now();
      let status = '通过';
      try {
        await step();
      } catch (error) {
        status = '失败';
        throw new Error(name + ' ' + error.message);
      } finally {
        results.push([name, status, (performance.now() - start) / 1000]);
      }
    }
  } finally {
    console.log('\n检查结果');
    for (const [name, status, seconds] of results) {
      console.log(name + ' · ' + status + ' · ' + seconds.toFixed(2) + ' 秒');
    }
    console.log('总计 ' + ((performance.now() - totalStart) / 1000).toFixed(2) + ' 秒');
    await rm(scratch, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
