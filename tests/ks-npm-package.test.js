// tests/ks-npm-package.test.js — npm 安装形态回归门（公仓 issue #1）
//
// package.json 的 files 白名单此前只有 cli/ + mcp/，npm pack 产出的安装包
// 不携带 plugins/afk/——源码树里 ks workflow run 一切正常（桥接测试走源码
// 入口，看不见打包差异），装出来的 CLI 一跑 workflow run 就退出 1：
// bundled afk engine skill is missing（workflow run 只在包内找这个入口）。
// 本文件用 npm 实际生成的包做两道门：files 白名单覆盖断言 + 干净目录
// 真装真跑端到端（pack → install → init → workflow run）。
const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, readdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const repoRoot = join(__dirname, '..');
const expectedVersion = require(join(repoRoot, 'package.json')).version;

function npm(args, cwd) {
  return spawnSync('npm', args, { encoding: 'utf8', cwd: cwd || repoRoot });
}

test('npm pack files 白名单必须覆盖 workflow run 的 bundled afk 引擎', () => {
  const packed = npm(['pack', '--dry-run', '--json']);
  assert.equal(packed.status, 0, packed.stderr);
  const manifest = JSON.parse(packed.stdout)[0];
  const files = manifest.files.map((file) => file.path);
  assert.equal(manifest.name, 'kaleidosphere');
  assert.ok(files.includes('cli/ks.js'), 'CLI 入口必须在包内');
  assert.ok(
    files.includes('plugins/afk/skills/afk-flow/SKILL.md'),
    'bundled afk 引擎技能入口必须随 npm 包分发——workflow run 只在包内找它'
  );
});

test('npm 安装形态端到端：干净目录装包 → workflow run 退出 0 且 handoff 可用', { timeout: 120000 }, () => {
  const d = mkdtempSync(join(tmpdir(), 'ks-npm-e2e-'));
  const prefix = join(d, 'prefix');

  const pack = npm(['pack', '--pack-destination', d]);
  assert.equal(pack.status, 0, pack.stderr);
  const tgz = readdirSync(d).find((name) => /^kaleidosphere-\d+\.\d+\.\d+\.tgz$/.test(name));
  assert.ok(tgz, 'npm pack 应产出 kaleidosphere-<version>.tgz');

  const install = npm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', prefix, join(d, tgz)], d);
  assert.equal(install.status, 0, install.stderr);

  const cli = join(prefix, 'node_modules', 'kaleidosphere', 'cli', 'ks.js');
  assert.ok(existsSync(cli), '安装后 CLI 入口必须存在');
  assert.equal(spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8' }).stdout.trim(), expectedVersion);

  const home = join(d, 'state');
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.equal(run(['init', '--home', home]).status, 0);
  assert.equal(run(['workspace', 'add', '--home', home, '--id', 'work', '--path', join(d, 'work')]).status, 0);
  const created = JSON.parse(run(['project', 'create', '--home', home, '--workspace', 'work', '--name', 'demo-app', '--json']).stdout);

  const handoff = JSON.parse(run(['workflow', 'run', '--home', home, '--project-id', created.project.id, '--task', 'demo task']).stdout);
  assert.equal(handoff.autoStart, false, '不自动开流（blueprint 约束）');
  assert.equal(handoff.handoff, 'one-shot');
  assert.equal(handoff.engine.name, 'afk');
  assert.ok(existsSync(handoff.skillEntry), '安装形态下 afk-flow SKILL.md 必须真实存在');
  assert.match(handoff.prompt, /afk-flow/);
});
