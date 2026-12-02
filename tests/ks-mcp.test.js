// tests/ks-mcp.test.js — Zero-dependency MCP stdio server E2E tests (spawned process)
const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const test = require('node:test');

const root = join(__dirname, '..');
const cliPath = join(root, 'cli', 'ks.js');
const mcpPath = join(root, 'mcp', 'server.js');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function runKs(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
}

function setupTempHome(prefix = 'ks-mcp-test-') {
  const home = mkdtempSync(join(tmpdir(), prefix));
  const projectRoot = join(home, 'projects');
  const workspace = join(projectRoot, 'work');
  const sparks = join(projectRoot, 'sparks');
  mkdirSync(sparks, { recursive: true });
  assert.equal(runKs(['init', '--home', home, '--json']).status, 0);
  assert.equal(
    runKs(['workspace', 'add', '--home', home, '--id', 'work', '--path', workspace, '--json']).status,
    0,
  );
  return { home, workspace, sparks };
}

function createNdjsonClient(args = [], env = process.env) {
  const child = spawn(process.execPath, [mcpPath, ...args], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdoutBuf = '';
  let stderrBuf = '';
  const queue = [];
  const waiters = [];

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (waiters.length > 0) {
        waiters.shift()(msg);
      } else {
        queue.push(msg);
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  const exitPromise = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, stderr: stderrBuf }));
  });

  const nextMessage = (timeoutMs = 5000) => {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for MCP response; stderr=${stderrBuf}`)), timeoutMs);
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };

  const sendRaw = (raw) => {
    child.stdin.write(raw);
  };

  const send = (obj) => {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  };

  const request = async (obj) => {
    send(obj);
    return nextMessage();
  };

  const close = async () => {
    child.stdin.end();
    return exitPromise;
  };

  return { child, send, sendRaw, request, nextMessage, close };
}

function encodeContentLength(objOrString) {
  const body = typeof objOrString === 'string' ? objOrString : JSON.stringify(objOrString);
  const bytes = Buffer.byteLength(body, 'utf8');
  return Buffer.from(`Content-Length: ${bytes}\r\n\r\n${body}`, 'utf8');
}

function parseContentLengthMessages(rawBuffer) {
  const messages = [];
  let buf = rawBuffer;
  while (buf.length > 0) {
    const sep = buf.indexOf('\r\n\r\n');
    assert.notEqual(sep, -1, `missing header separator in: ${buf.toString('utf8')}`);
    const header = buf.subarray(0, sep).toString('ascii');
    const match = header.match(/^Content-Length:\s*(\d+)$/i);
    assert.ok(match, `invalid header: ${header}`);
    const length = Number(match[1]);
    const bodyStart = sep + 4;
    const bodyBuf = buf.subarray(bodyStart, bodyStart + length);
    assert.equal(bodyBuf.length, length, 'Content-Length byte length must match payload');
    messages.push(JSON.parse(bodyBuf.toString('utf8')));
    buf = buf.subarray(bodyStart + length);
  }
  return messages;
}

function parseToolPayload(rpcResponse) {
  assert.equal(rpcResponse.jsonrpc, '2.0');
  assert.ok(rpcResponse.result, `expected result, got: ${JSON.stringify(rpcResponse)}`);
  assert.ok(Array.isArray(rpcResponse.result.content));
  assert.equal(rpcResponse.result.content[0].type, 'text');
  return {
    isError: Boolean(rpcResponse.result.isError),
    data: JSON.parse(rpcResponse.result.content[0].text),
  };
}

test('MCP stdio handshake: initialize, silent notifications/initialized, ping, tools/list (7 tools), EOF exit 0', async () => {
  const client = createNdjsonClient();
  try {
    const init = await client.request({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    });
    assert.equal(init.id, 1);
    assert.equal(init.result.protocolVersion, '2024-11-05');
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.deepEqual(init.result.serverInfo, { name: 'kaleidosphere', version: pkg.version });

    // notifications/initialized must be completely silent
    client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    // Follow immediately with ping; if notification emitted anything, id would not match 2
    const pong = await client.request({ jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.equal(pong.id, 2);
    assert.deepEqual(pong.result, {});

    const listed = await client.request({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.equal(listed.id, 3);
    const tools = listed.result.tools;
    assert.equal(tools.length, 7);
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        'ks_spark_list',
        'ks_spark_find',
        'ks_spark_create',
        'ks_spark_inspect',
        'ks_spark_rm',
        'ks_spark_restore',
        'ks_project_list',
      ],
    );
    for (const tool of tools) {
      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 10);
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(typeof tool.inputSchema.properties, 'object');
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.deepEqual(byName.ks_spark_find.inputSchema.required, ['query']);
    assert.deepEqual(byName.ks_spark_create.inputSchema.required, ['title']);
    assert.deepEqual(byName.ks_spark_inspect.inputSchema.required, ['id']);
    assert.deepEqual(byName.ks_spark_rm.inputSchema.required, ['id']);
  } finally {
    const exit = await client.close();
    assert.equal(exit.code, 0, `expected exit 0 on EOF, got ${exit.code}, stderr=${exit.stderr}`);
    assert.equal(exit.stderr, '');
  }
});

test('MCP sparks full lifecycle: create -> list -> find -> tag/scope/limit -> rm -> restore list -> restore', async () => {
  const { home, sparks } = setupTempHome();
  const client = createNdjsonClient();
  try {
    // 1. Create CJK spark with body, tags (deduped), default global scope
    const created1 = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'ks_spark_create',
          arguments: {
            home,
            title: '全局知识库·测试网络拓扑',
            body: 'Tailscale 节点与本地代理端口 2022 拓扑说明。',
            tags: [' 网络 ', '代理', '网络'],
          },
        },
      }),
    );
    assert.equal(created1.isError, false);
    assert.equal(created1.data.ok, true);
    assert.equal(created1.data.spark.title, '全局知识库·测试网络拓扑');
    assert.equal(created1.data.spark.scope, 'global');
    assert.deepEqual(created1.data.spark.tags, ['网络', '代理']);
    assert.ok(created1.data.spark.path.includes('全局知识库-测试网络拓扑.md'), 'CJK Unicode slug parity with CLI');
    const diskContent = readFileSync(created1.data.spark.path, 'utf8');
    assert.match(diskContent, /Tailscale 节点与本地代理端口 2022/);
    assert.match(diskContent, /^tags: \[网络, 代理\]$/m);

    // 2. Create second spark with custom scope + content alias + single tag
    const created2 = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'ks_spark_create',
          arguments: {
            home,
            title: '发布协作备忘',
            content: 'Tailscale 多端发布流水线记录。',
            scope: '跨模块发布需求',
            tags: ['网络'],
          },
        },
      }),
    );
    assert.equal(created2.isError, false);
    assert.equal(created2.data.spark.scope, '跨模块发布需求');
    assert.deepEqual(created2.data.spark.tags, ['网络']);

    // Verify 100% parity with ks CLI
    const cliList = JSON.parse(runKs(['spark', 'list', '--home', home, '--json']).stdout);
    assert.equal(cliList.totalSparks, 2);

    // 3. ks_spark_list: scope, tag, tags (AND), limit + truncated accounting
    const listAll = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'ks_spark_list', arguments: { home } },
      }),
    );
    assert.equal(listAll.isError, false);
    assert.equal(listAll.data.totalSparks, 2);
    assert.equal(listAll.data.truncated, false);

    const listScoped = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'ks_spark_list', arguments: { home, scope: '跨模块发布需求' } },
      }),
    );
    assert.equal(listScoped.data.totalSparks, 1);
    assert.equal(listScoped.data.sparks[0].title, '发布协作备忘');

    const listAndTags = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'ks_spark_list', arguments: { home, tags: ['网络', '代理'] } },
      }),
    );
    assert.equal(listAndTags.data.totalSparks, 1);
    assert.equal(listAndTags.data.sparks[0].id, created1.data.spark.id);

    const listCapped = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: { name: 'ks_spark_list', arguments: { home, tag: '网络', limit: 1 } },
      }),
    );
    assert.equal(listCapped.data.totalSparks, 2);
    assert.equal(listCapped.data.sparks.length, 1);
    assert.equal(listCapped.data.truncated, true);

    // 4. ks_spark_find: multi-term AND + snippet + scannedSparks/matchedSparks accounting
    const findAll = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: { name: 'ks_spark_find', arguments: { home, query: 'tailscale 2022' } },
      }),
    );
    assert.equal(findAll.isError, false);
    assert.equal(findAll.data.scannedSparks, 2);
    assert.equal(findAll.data.matchedSparks, 1);
    assert.equal(findAll.data.sparks[0].id, created1.data.spark.id);
    assert.ok(findAll.data.sparks[0].snippet.includes('tailscale'));

    const findPreFiltered = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 17,
        method: 'tools/call',
        params: {
          name: 'ks_spark_find',
          arguments: { home, query: 'tailscale', scope: 'global', tag: '代理' },
        },
      }),
    );
    assert.equal(findPreFiltered.data.scannedSparks, 1, 'pre-filter narrows scannedSparks honestly');
    assert.equal(findPreFiltered.data.matchedSparks, 1);

    // 5. ks_spark_rm: safe archive into .trash
    const removed = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 18,
        method: 'tools/call',
        params: { name: 'ks_spark_rm', arguments: { home, id: created1.data.spark.id } },
      }),
    );
    assert.equal(removed.isError, false);
    assert.equal(removed.data.removed.id, created1.data.spark.id);
    assert.ok(removed.data.trashPath.startsWith(join(sparks, '.trash')));
    assert.ok(existsSync(removed.data.trashPath));
    assert.ok(!existsSync(created1.data.spark.path));

    // 6. ks_spark_restore (list: true)
    const trashList = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 19,
        method: 'tools/call',
        params: { name: 'ks_spark_restore', arguments: { home, list: true } },
      }),
    );
    assert.equal(trashList.isError, false);
    assert.equal(trashList.data.count, 1);
    assert.equal(trashList.data.items[0].title, '全局知识库·测试网络拓扑');
    const trashId = trashList.data.items[0].id;

    // 7. ks_spark_restore (id)
    const restored = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'ks_spark_restore', arguments: { home, id: trashId } },
      }),
    );
    assert.equal(restored.isError, false);
    assert.ok(existsSync(restored.data.restored.path));
    assert.ok(!existsSync(removed.data.trashPath));

    const findAfterRestore = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'ks_spark_find', arguments: { home, query: '2022' } },
      }),
    );
    assert.equal(findAfterRestore.data.matchedSparks, 1);
  } finally {
    const exit = await client.close();
    assert.equal(exit.code, 0);
    rmSync(home, { recursive: true, force: true });
  }
});

test('MCP ks_spark_inspect reads one spark in full: metadata + complete body content (read-only)', async () => {
  const { home, sparks } = setupTempHome('ks-mcp-inspect-');
  const client = createNdjsonClient();
  try {
    // 1. Create two sparks: CJK body + multi-line content, and a plain one
    const created1 = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: 'ks_spark_create',
          arguments: {
            home,
            title: '全局知识库·硬件与端口',
            body: 'MacBook Pro M4 外接坞端口清单：\n- 雷雳 4 ×3\n- HDMI 2.1\n- SD 卡槽',
            tags: ['硬件'],
          },
        },
      }),
    );
    assert.equal(created1.isError, false);
    const created2 = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'ks_spark_create',
          arguments: { home, title: '第二条火花', body: '别看我。' },
        },
      }),
    );
    assert.equal(created2.isError, false);

    // 2. Inspect the first spark: full content roundtrip (multi-line body intact)
    const inspected = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'ks_spark_inspect', arguments: { home, id: created1.data.spark.id } },
      }),
    );
    assert.equal(inspected.isError, false);
    assert.equal(inspected.data.spark.id, created1.data.spark.id);
    assert.equal(inspected.data.spark.title, '全局知识库·硬件与端口');
    assert.equal(inspected.data.spark.scope, 'global');
    assert.deepEqual(inspected.data.spark.tags, ['硬件']);
    assert.ok(inspected.data.spark.path.startsWith(sparks), 'spark path under managed sparks dir');
    const diskContent = readFileSync(created1.data.spark.path, 'utf8');
    assert.equal(inspected.data.content, diskContent, 'content is the exact on-disk file');
    assert.match(inspected.data.content, /雷雳 4 ×3/);
    assert.match(inspected.data.content, /- HDMI 2\.1/);

    // 3. Inspect is read-only: repeat calls never mutate the store
    const before = runKs(['spark', 'list', '--home', home, '--json']).stdout;
    for (let i = 0; i < 3; i += 1) {
      const again = parseToolPayload(
        await client.request({
          jsonrpc: '2.0',
          id: 23 + i,
          method: 'tools/call',
          params: { name: 'ks_spark_inspect', arguments: { home, id: created2.data.spark.id } },
        }),
      );
      assert.equal(again.isError, false);
      assert.match(again.data.content, /别看我。/);
    }
    const after = runKs(['spark', 'list', '--home', home, '--json']).stdout;
    assert.equal(before, after, 'inspect must not mutate spark state');

    // 4. Unknown id -> structured isError (no crash), CLI parity error message
    const missing = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: { name: 'ks_spark_inspect', arguments: { home, id: 'spk_does_not_exist' } },
      }),
    );
    assert.equal(missing.isError, true);
    assert.match(missing.data.error, /spark does not exist: spk_does_not_exist/);

    // 5. Unknown argument key rejected (assertAllowedKeys guard parity)
    const badArgs = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: { name: 'ks_spark_inspect', arguments: { home, id: created1.data.spark.id, fuzzy: true } },
      }),
    );
    assert.equal(badArgs.isError, true);
    assert.match(badArgs.data.error, /unknown argument: fuzzy/);
  } finally {
    const exit = await client.close();
    assert.equal(exit.code, 0, `expected exit 0 on EOF, got ${exit.code}, stderr=${exit.stderr}`);
    assert.equal(exit.stderr, '');
  }
});

test('MCP ks_spark_restore refuses to overwrite an active spark and keeps trash intact', async () => {
  const { home } = setupTempHome();
  const client = createNdjsonClient();
  try {
    const first = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ks_spark_create', arguments: { home, title: 'No Overwrite Test', body: 'original' } },
      }),
    );
    const removed = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'ks_spark_rm', arguments: { home, id: first.data.spark.id } },
      }),
    );
    const trashList = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'ks_spark_restore', arguments: { home, list: true } },
      }),
    );
    const trashId = trashList.data.items[0].id;

    // Recreate same title (allowed: trash does not block name)
    const second = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'ks_spark_create', arguments: { home, title: 'No Overwrite Test', body: 'replacement' } },
      }),
    );
    assert.equal(second.isError, false);

    // Restore must refuse to overwrite active file
    const refused = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'ks_spark_restore', arguments: { home, id: trashId } },
      }),
    );
    assert.equal(refused.isError, true);
    assert.equal(refused.data.ok, false);
    assert.match(refused.data.error, /already exists at top level/);
    assert.match(refused.data.error, /never overwrites/);
    assert.ok(existsSync(removed.data.trashPath), 'trash entry stays untouched on refusal');
    assert.match(readFileSync(second.data.spark.path, 'utf8'), /replacement/);
  } finally {
    const exit = await client.close();
    assert.equal(exit.code, 0);
    rmSync(home, { recursive: true, force: true });
  }
});

test('MCP ks_project_list returns read-only registered projects with optional tag/lifecycle filters', async () => {
  const { home } = setupTempHome();
  assert.equal(
    runKs(['project', 'create', '--home', home, '--workspace', 'work', '--name', 'alpha-app', '--json']).status,
    0,
  );
  assert.equal(
    runKs(['project', 'create', '--home', home, '--workspace', 'work', '--name', 'beta-ops', '--json']).status,
    0,
  );
  const cliProjects = JSON.parse(runKs(['project', 'list', '--home', home, '--json']).stdout).projects;
  const alpha = cliProjects.find((p) => p.name === 'alpha-app');
  const beta = cliProjects.find((p) => p.name === 'beta-ops');
  assert.equal(runKs(['project', 'tag', 'add', '--home', home, '--id', alpha.id, '--tag', 'core', '--json']).status, 0);
  assert.equal(runKs(['project', 'lifecycle', 'set', '--home', home, '--id', beta.id, '--state', 'paused', '--json']).status, 0);

  const client = createNdjsonClient(['--home', home]);
  try {
    const all = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ks_project_list', arguments: {} },
      }),
    );
    assert.equal(all.isError, false);
    assert.equal(all.data.count, 2);
    assert.deepEqual(all.data.projects.map((p) => p.name).sort(), ['alpha-app', 'beta-ops']);

    const byTag = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'ks_project_list', arguments: { tag: 'core' } },
      }),
    );
    assert.equal(byTag.data.count, 1);
    assert.equal(byTag.data.projects[0].name, 'alpha-app');

    const byLifecycle = parseToolPayload(
      await client.request({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'ks_project_list', arguments: { lifecycle: 'paused' } },
      }),
    );
    assert.equal(byLifecycle.data.count, 1);
    assert.equal(byLifecycle.data.projects[0].name, 'beta-ops');
  } finally {
    const exit = await client.close();
    assert.equal(exit.code, 0);
    rmSync(home, { recursive: true, force: true });
  }
});

test('MCP resilience: bad JSON (-32700), unknown method (-32601), bad tool args (isError: true), process stays alive', async () => {
  const { home } = setupTempHome();
  const client = createNdjsonClient(['--home', home]);
  try {
    // Bad JSON -> -32700
    client.sendRaw('{not valid json\n');
    const parseErr = await client.nextMessage();
    assert.equal(parseErr.error.code, -32700);

    // Unknown method -> -32601
    const unknownMethod = await client.request({ jsonrpc: '2.0', id: 100, method: 'unknown/method' });
    assert.equal(unknownMethod.id, 100);
    assert.equal(unknownMethod.error.code, -32601);

    // Bad tool args -> structured isError: true
    const badCalls = [
      { name: 'ks_spark_create', arguments: { title: 'Bad Tag', tags: ['a,b'] }, pattern: /commas|brackets|quotes/ },
      { name: 'ks_spark_create', arguments: { title: 'Both', body: 'a', content: 'b' }, pattern: /not both/ },
      { name: 'ks_spark_find', arguments: { query: '   ' }, pattern: /query/i },
      { name: 'ks_spark_list', arguments: { limit: 0 }, pattern: /positive integer/ },
      { name: 'ks_spark_list', arguments: { limit: 1.5 }, pattern: /positive integer/ },
      { name: 'ks_spark_restore', arguments: {}, pattern: /either list: true or id/ },
      { name: 'ks_spark_restore', arguments: { list: true, id: 'foo' }, pattern: /not both/ },
      { name: 'ks_spark_restore', arguments: { id: '../escape' }, pattern: /invalid trash entry/ },
      { name: 'ks_spark_rm', arguments: { id: 'spk_nonexistent' }, pattern: /does not exist/ },
      { name: 'ks_unknown_tool', arguments: {}, pattern: /unknown tool/ },
    ];

    let reqId = 200;
    for (const tc of badCalls) {
      const res = parseToolPayload(
        await client.request({
          jsonrpc: '2.0',
          id: reqId++,
          method: 'tools/call',
          params: { name: tc.name, arguments: tc.arguments },
        }),
      );
      assert.equal(res.isError, true, `${tc.name} with ${JSON.stringify(tc.arguments)} must set isError: true`);
      assert.equal(res.data.ok, false);
      assert.match(res.data.error, tc.pattern);
    }

    // Server still alive and responsive after all errors
    const alive = await client.request({ jsonrpc: '2.0', id: 999, method: 'ping' });
    assert.equal(alive.id, 999);
    assert.deepEqual(alive.result, {});
  } finally {
    const exit = await client.close();
    assert.equal(exit.code, 0);
    rmSync(home, { recursive: true, force: true });
  }
});

test('MCP Content-Length dual framing works with multi-byte UTF-8 CJK and chunked writes', async () => {
  const { home } = setupTempHome();
  try {
    const child = spawn(process.execPath, [mcpPath], {
      env: { ...process.env, KS_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks = [];
    let stderr = '';
    child.stdout.on('data', (chunk) => outChunks.push(chunk));
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

    const payload = Buffer.concat([
      encodeContentLength({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      encodeContentLength({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      encodeContentLength({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'ks_spark_create',
          arguments: { title: '中文帧测试', body: '验证 UTF-8 字节长度 Content-Length 帧解析。', tags: ['协议'] },
        },
      }),
      encodeContentLength({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'ks_spark_find', arguments: { query: 'UTF-8 帧解析' } },
      }),
    ]);

    // Write in small chunks to exercise incremental buffer reassembly across header/body boundaries
    for (let offset = 0; offset < payload.length; offset += 17) {
      child.stdin.write(payload.subarray(offset, offset + 17));
    }
    child.stdin.end();

    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, `expected exit 0, got ${code}, stderr=${stderr}`);
    assert.equal(stderr, '');

    const responses = parseContentLengthMessages(Buffer.concat(outChunks));
    assert.equal(responses.length, 3, 'notification produces no frame; 3 requests produce 3 responses');
    assert.equal(responses[0].id, 1);
    assert.equal(responses[0].result.serverInfo.name, 'kaleidosphere');

    const created = parseToolPayload(responses[1]);
    assert.equal(created.isError, false);
    assert.equal(created.data.spark.title, '中文帧测试');

    const found = parseToolPayload(responses[2]);
    assert.equal(found.isError, false);
    assert.equal(found.data.matchedSparks, 1);
    assert.equal(found.data.sparks[0].title, '中文帧测试');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('ks-mcp CLI flags: --version and --help exit 0 cleanly', () => {
  const version = spawnSync(process.execPath, [mcpPath, '--version'], { encoding: 'utf8' });
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), pkg.version);

  const help = spawnSync(process.execPath, [mcpPath, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: ks-mcp/);
});

test('MCP zero-dependency & withStateLock concurrency invariants', async () => {
  // Zero external npm dependencies
  assert.equal(pkg.dependencies, undefined, 'package.json must stay zero-dependency');
  const mcpSource = readFileSync(mcpPath, 'utf8');
  const requires = [...mcpSource.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
  assert.ok(requires.includes('../cli/ks.js'), 'mcp/server.js must reuse cli/ks.js as single source of truth');
  for (const mod of requires) {
    assert.ok(
      mod.startsWith('node:') || mod === '../cli/ks.js',
      `unexpected external dependency in mcp/server.js: ${mod}`,
    );
  }

  // Concurrent ks_spark_create on same title across two real MCP server processes
  const { home } = setupTempHome();
  const c1 = createNdjsonClient(['--home', home]);
  const c2 = createNdjsonClient(['--home', home]);
  try {
    const req = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ks_spark_create', arguments: { title: '并发锁测试', body: '竞态验证' } },
    };
    const [r1, r2] = (await Promise.all([c1.request(req), c2.request(req)])).map(parseToolPayload);
    const winners = [r1, r2].filter((r) => !r.isError);
    const losers = [r1, r2].filter((r) => r.isError);
    assert.equal(winners.length, 1, 'exactly one concurrent create must succeed');
    assert.equal(losers.length, 1, 'the other concurrent create must fail cleanly');
    assert.match(losers[0].data.error, /already exists/);
  } finally {
    const [e1, e2] = await Promise.all([c1.close(), c2.close()]);
    assert.equal(e1.code, 0);
    assert.equal(e2.code, 0);
    rmSync(home, { recursive: true, force: true });
  }
});
