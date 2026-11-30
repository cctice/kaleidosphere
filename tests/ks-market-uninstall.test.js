// tests/ks-market-uninstall.test.js — 市场卸载生命周期门（维护包三十三轮）
//
// 痛点：install/upgrade（八轮）之后装出去的插件没有下架动线——不想要的插件
// 只能人肉 rm -rf home/plugins/<name>/，installed.json 的账还挂着（upgrade 仍
// 认它装着、list 联动标记失真）。本轮 uninstall 补上：
//   ① 目录+账一起销：home/plugins/<name>/ 删除、installed.json 条目清除，
//     plugin list 不再出现（bundled 插件不受影响）；
//   ② 只销市场管的账：未装即卸拒绝（宁红勿默）、手工放置无账的目录拒绝且
//     分毫不动（点名指路，不替人猜）；
//   ③ 悬空账自愈：目录被手删而账还在 → 账照销、dirMissing 如实记；
//   ④ 卸后可重装（名字不被挡），生命周期闭环。
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const test = require('node:test');

const cliPath = join(__dirname, '..', 'cli', 'ks.js');

function runKs(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
}

const runJson = (args) => JSON.parse(runKs(args).stdout);

function artifactPath(market, name, version) {
  return join(market, 'plugins', name, 'resources', `${name}-${version}.tgz`);
}

function shaOf(file) {
  return `sha256:${createHash('sha256').update(readFileSync(file)).digest('hex')}`;
}

function buildPluginArtifact(market, name, version) {
  const stage = mkdtempSync(join(tmpdir(), 'ks-pkg-'));
  const pkg = join(stage, 'package');
  mkdirSync(join(pkg, 'skills', `${name}-flow`), { recursive: true });
  writeFileSync(join(pkg, 'skills', `${name}-flow`, 'SKILL.md'), `# ${name} flow\n`);
  writeFileSync(join(pkg, 'plugin.json'), JSON.stringify({ name, version, skills: './skills/' }));
  mkdirSync(join(market, 'plugins', name, 'resources'), { recursive: true });
  const out = artifactPath(market, name, version);
  const tar = spawnSync('tar', ['-czf', out, 'package'], { cwd: stage, env: { ...process.env, COPYFILE_DISABLE: '1' } });
  assert.equal(tar.status, 0, `fixture tar 失败: ${tar.stderr}`);
  return out;
}

/** 本地市场 + 一个已装好的 home（装完即卸的起点） */
function installedFixture() {
  const market = mkdtempSync(join(tmpdir(), 'ks-mkt-'));
  buildPluginArtifact(market, 'demo-engine', '1.0.0');
  mkdirSync(join(market, '.claude-plugin'), { recursive: true });
  writeFileSync(join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name: 'fixture-market',
    owner: { name: 'cctice' },
    plugins: [
      { name: 'demo-engine', version: '1.0.0', source: './plugins/demo-engine', category: 'developer-tools', integrity: shaOf(artifactPath(market, 'demo-engine', '1.0.0')) },
    ],
  }));
  const home = mkdtempSync(join(tmpdir(), 'ks-home-'));
  runJson(['market', 'install', 'demo-engine', '--home', home, '--source', market]);
  return { market, home };
}

test('uninstall：目录+账一起销，plugin list 不再出现，bundled 不受牵连', () => {
  const { home } = installedFixture();
  const result = runJson(['market', 'uninstall', 'demo-engine', '--home', home]);

  assert.equal(result.name, 'demo-engine');
  assert.equal(result.version, '1.0.0', '报出销掉的版本');
  assert.equal(result.dirRemoved, true);
  assert.ok(!existsSync(join(home, 'plugins', 'demo-engine')), '插件目录已删');
  const state = JSON.parse(readFileSync(join(home, 'state', 'installed.json'), 'utf8'));
  assert.equal(state['demo-engine'], undefined, 'installed.json 账已销');

  const listed = runJson(['plugin', 'list', '--home', home]);
  assert.equal(listed.plugins.find((plugin) => plugin.name === 'demo-engine'), undefined, 'plugin list 不再出现');
  assert.ok(listed.plugins.some((plugin) => plugin.source === 'bundled'), 'bundled 插件不受市场卸载牵连');
});

test('宁红勿默：未装即卸拒绝；缺名字指路 usage', () => {
  const home = mkdtempSync(join(tmpdir(), 'ks-home-'));
  const run = runKs(['market', 'uninstall', 'ghost-plugin', '--home', home]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /not market-installed/);
  assert.match(run.stderr, /nothing to uninstall/);

  const noName = runKs(['market', 'uninstall']);
  assert.equal(noName.status, 1);
  assert.match(noName.stderr, /usage: ks market uninstall <name>/);
});

test('手工放置无账的目录拒绝卸载且分毫不动（不替人猜）', () => {
  const home = mkdtempSync(join(tmpdir(), 'ks-home-'));
  mkdirSync(join(home, 'plugins', 'hand-made', 'skills', 'flow'), { recursive: true });
  writeFileSync(join(home, 'plugins', 'hand-made', 'plugin.json'), JSON.stringify({ name: 'hand-made', version: '0.0.1', skills: './skills/' }));
  writeFileSync(join(home, 'plugins', 'hand-made', 'skills', 'flow', 'SKILL.md'), '# hand flow\n');

  const run = runKs(['market', 'uninstall', 'hand-made', '--home', home]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /not market-installed/);
  assert.match(run.stderr, /手工放置/);
  assert.ok(existsSync(join(home, 'plugins', 'hand-made', 'plugin.json')), '目录分毫不动');
});

test('悬空账自愈：目录被手删而账还在 → 账照销、dirMissing 如实记', () => {
  const { home } = installedFixture();
  rmSync(join(home, 'plugins', 'demo-engine'), { recursive: true, force: true });
  // 此态 plugin list 已看不见（发现按 plugin.json），账却挂着——upgrade 仍认它装着

  const result = runJson(['market', 'uninstall', 'demo-engine', '--home', home]);
  assert.equal(result.dirMissing, true, '如实记目录已不在');
  assert.equal(result.dirRemoved, false);
  const state = JSON.parse(readFileSync(join(home, 'state', 'installed.json'), 'utf8'));
  assert.equal(state['demo-engine'], undefined, '悬空账销掉');
});

test('卸后可重装：名字不被挡，生命周期闭环', () => {
  const { market, home } = installedFixture();
  runJson(['market', 'uninstall', 'demo-engine', '--home', home]);

  const again = runJson(['market', 'install', 'demo-engine', '--home', home, '--source', market]);
  assert.equal(again.version, '1.0.0', '卸载不挡名，重装即回');
  assert.ok(existsSync(join(home, 'plugins', 'demo-engine', 'plugin.json')));
  const upgrade = runJson(['market', 'upgrade', 'demo-engine', '--home', home, '--source', market]);
  assert.equal(upgrade.upToDate, true, '重装后 upgrade 账实恢复');
});
