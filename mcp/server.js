#!/usr/bin/env node
'use strict';

// KaleidoSphere zero-dependency MCP stdio server (JSON-RPC 2.0).
// Single Source of Truth: every spark and project operation delegates directly
// to cli/ks.js so locking (withStateLock), CJK slugs, tag/scope/limit rules,
// and .trash archival/restore stay 100% identical to the ks CLI.

const {
  PACKAGE_VERSION,
  resolveHomePath,
  listSparksWithFilter,
  findSparksWithQuery,
  createSparkRecord,
  removeSparkById,
  restoreSparkEntry,
  inspectSparkById,
  listProjectsFiltered,
} = require('../cli/ks.js');

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
]);

const SERVER_INFO = {
  name: 'kaleidosphere',
  version: PACKAGE_VERSION,
};

const TOOLS = [
  {
    name: 'ks_spark_list',
    description:
      'List sparks in the KaleidoSphere knowledge base with optional scope, tag(s) (AND semantics), and limit filters. Returns totalSparks and truncated accounting.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          description: 'Filter sparks by exact frontmatter scope (e.g. "global").',
        },
        tag: {
          type: 'string',
          description: 'Filter sparks containing this frontmatter tag.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Filter sparks containing ALL specified tags (AND semantics).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description: 'Maximum number of sparks to return; totalSparks and truncated remain reported.',
        },
        home: {
          type: 'string',
          description: 'Optional KS_HOME directory override (defaults to KS_HOME env or ~/.ks).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ks_spark_find',
    description:
      'Search sparks using multi-term AND matching across title, path, and body. Pre-filters by optional scope and tag(s), returning snippets plus scannedSparks/matchedSparks accounting.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          description: 'Whitespace-separated search terms matched with AND semantics.',
        },
        scope: {
          type: 'string',
          description: 'Pre-filter sparks by exact frontmatter scope before scanning.',
        },
        tag: {
          type: 'string',
          description: 'Pre-filter sparks by a single frontmatter tag before scanning.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Pre-filter sparks by ALL specified tags (AND) before scanning.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description: 'Maximum number of matched sparks to return.',
        },
        home: {
          type: 'string',
          description: 'Optional KS_HOME directory override (defaults to KS_HOME env or ~/.ks).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ks_spark_create',
    description:
      'Create a new spark Markdown file under the managed sparks directory using the same state lock, Unicode/CJK slug generator, and tag validation as the ks CLI.',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: {
          type: 'string',
          minLength: 1,
          description: 'Single-line spark title.',
        },
        body: {
          type: 'string',
          description: 'Optional Markdown body content appended below the H1 heading.',
        },
        content: {
          type: 'string',
          description: 'Alias for body (provide either body or content, not both).',
        },
        scope: {
          type: 'string',
          description: 'Frontmatter scope (defaults to "global").',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional frontmatter tags (deduplicated; rejects commas, brackets, quotes, and line breaks).',
        },
        home: {
          type: 'string',
          description: 'Optional KS_HOME directory override (defaults to KS_HOME env or ~/.ks).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ks_spark_inspect',
    description:
      'Read one spark in full by ID: frontmatter metadata (title/scope/tags), file path, and the complete Markdown body content. Read-only.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: {
          type: 'string',
          minLength: 1,
          description: 'Spark ID (e.g. spk_...) obtained from ks_spark_list / ks_spark_find.',
        },
        home: {
          type: 'string',
          description: 'Optional KS_HOME directory override (defaults to KS_HOME env or ~/.ks).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ks_spark_rm',
    description:
      'Safely archive a spark by ID into <sparks>/.trash/ under the sparks state lock. Never permanently deletes files.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: {
          type: 'string',
          minLength: 1,
          description: 'Spark ID (e.g. spk_...) to move into .trash.',
        },
        home: {
          type: 'string',
          description: 'Optional KS_HOME directory override (defaults to KS_HOME env or ~/.ks).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ks_spark_restore',
    description:
      'List archived sparks in .trash (list: true) or restore a specific trash entry by id to the top-level sparks directory without overwriting active files.',
    inputSchema: {
      type: 'object',
      properties: {
        list: {
          type: 'boolean',
          description: 'Set true to list entries in <sparks>/.trash/.',
        },
        id: {
          type: 'string',
          minLength: 1,
          description: 'Trash entry ID (returned by list: true) to restore.',
        },
        home: {
          type: 'string',
          description: 'Optional KS_HOME directory override (defaults to KS_HOME env or ~/.ks).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ks_project_list',
    description:
      'Read-only overview of registered KaleidoSphere projects, optionally filtered by tag(s) and lifecycle.',
    inputSchema: {
      type: 'object',
      properties: {
        tag: {
          type: 'string',
          description: 'Filter projects containing this tag.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Filter projects containing ALL specified tags.',
        },
        lifecycle: {
          type: 'string',
          enum: ['active', 'paused', 'archived'],
          description: 'Filter projects by lifecycle state.',
        },
        home: {
          type: 'string',
          description: 'Optional KS_HOME directory override (defaults to KS_HOME env or ~/.ks).',
        },
      },
      additionalProperties: false,
    },
  },
];

function collectFilterTags(args) {
  const merged = [];
  if (args.tag !== undefined && args.tag !== null) {
    if (typeof args.tag !== 'string' || !args.tag.trim()) {
      throw new Error('tag must be a non-empty string');
    }
    merged.push(args.tag.trim());
  }
  if (args.tags !== undefined && args.tags !== null) {
    if (!Array.isArray(args.tags)) {
      throw new Error('tags must be an array of strings');
    }
    for (const item of args.tags) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new Error('each item in tags must be a non-empty string');
      }
      const trimmed = item.trim();
      if (!merged.includes(trimmed)) merged.push(trimmed);
    }
  }
  return merged;
}

function assertAllowedKeys(args, allowedKeys) {
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`unknown argument: ${key}`);
    }
  }
}

function resolveToolHome(args, defaultHome) {
  if (args.home !== undefined && args.home !== null) {
    return resolveHomePath(args.home);
  }
  return resolveHomePath(defaultHome);
}

function executeTool(name, rawArgs, defaultHome) {
  if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
    throw new Error('tool arguments must be a JSON object');
  }
  const args = rawArgs || {};

  switch (name) {
    case 'ks_spark_list': {
      assertAllowedKeys(args, new Set(['scope', 'tag', 'tags', 'limit', 'home']));
      const home = resolveToolHome(args, defaultHome);
      const tags = collectFilterTags(args);
      return listSparksWithFilter(home, {
        scope: args.scope,
        tags,
        limit: args.limit,
      });
    }

    case 'ks_spark_find': {
      assertAllowedKeys(args, new Set(['query', 'scope', 'tag', 'tags', 'limit', 'home']));
      const home = resolveToolHome(args, defaultHome);
      const tags = collectFilterTags(args);
      return findSparksWithQuery(home, args.query, {
        scope: args.scope,
        tags,
        limit: args.limit,
      });
    }

    case 'ks_spark_create': {
      assertAllowedKeys(args, new Set(['title', 'body', 'content', 'scope', 'tags', 'home']));
      if (args.body !== undefined && args.content !== undefined) {
        throw new Error('provide either body or content, not both');
      }
      const home = resolveToolHome(args, defaultHome);
      const body = args.body !== undefined ? args.body : args.content;
      return createSparkRecord(home, {
        title: args.title,
        body,
        scope: args.scope,
        tags: args.tags,
      });
    }

    case 'ks_spark_inspect': {
      assertAllowedKeys(args, new Set(['id', 'home']));
      const home = resolveToolHome(args, defaultHome);
      return inspectSparkById(home, args.id);
    }

    case 'ks_spark_rm': {
      assertAllowedKeys(args, new Set(['id', 'home']));
      const home = resolveToolHome(args, defaultHome);
      return removeSparkById(home, args.id);
    }

    case 'ks_spark_restore': {
      assertAllowedKeys(args, new Set(['list', 'id', 'home']));
      if (args.list !== undefined && typeof args.list !== 'boolean') {
        throw new Error('list must be a boolean');
      }
      if (args.list === true && args.id !== undefined) {
        throw new Error('provide either list: true or id, not both');
      }
      if (!args.list && args.id === undefined) {
        throw new Error('requires either list: true or id');
      }
      const home = resolveToolHome(args, defaultHome);
      return restoreSparkEntry(home, { list: Boolean(args.list), id: args.id });
    }

    case 'ks_project_list': {
      assertAllowedKeys(args, new Set(['tag', 'tags', 'lifecycle', 'home']));
      const home = resolveToolHome(args, defaultHome);
      const tags = collectFilterTags(args);
      const projects = listProjectsFiltered(home, {
        tags,
        lifecycle: args.lifecycle,
      });
      return { count: projects.length, projects };
    }

    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

function handleJsonRpcMessage(message, defaultHome) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = hasId ? message.id : undefined;

  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    if (!hasId) return null;
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  // Notifications have no id and MUST NOT receive a response (JSON-RPC 2.0 + MCP).
  if (!hasId) {
    return null;
  }

  const method = message.method;
  const params = message.params;

  if (method === 'initialize') {
    const requestedVersion =
      params && typeof params === 'object' && typeof params.protocolVersion === 'string'
        ? params.protocolVersion
        : null;
    const protocolVersion =
      requestedVersion && SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'ping') {
    return {
      jsonrpc: '2.0',
      id,
      result: {},
    };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: TOOLS },
    };
  }

  if (method === 'tools/call') {
    if (!params || typeof params !== 'object' || Array.isArray(params) || typeof params.name !== 'string' || !params.name) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'tools/call requires params.name' }, null, 2) }],
          isError: true,
        },
      };
    }
    try {
      const payload = executeTool(params.name, params.arguments, defaultHome);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, ...payload }, null, 2) }],
          isError: false,
        },
      };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: error && error.message ? error.message : String(error) }, null, 2) }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function serializeFrame(payload, mode) {
  const json = JSON.stringify(payload);
  if (mode === 'content-length') {
    return `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

// Parse one complete frame from the front of `buffer`.
// Supports both Content-Length framed messages and NDJSON lines.
function extractNextFrame(buffer) {
  // Skip leading empty lines / whitespace-only lines
  let offset = 0;
  while (offset < buffer.length && (buffer[offset] === 0x0d || buffer[offset] === 0x0a)) {
    offset += 1;
  }
  if (offset > 0) {
    buffer = buffer.subarray(offset);
  }
  if (buffer.length === 0) {
    return { frame: null, remaining: buffer };
  }

  // Peek first up-to-32 bytes to detect LSP/MCP Content-Length header block (case-insensitive)
  const prefix = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
  const lowerPrefix = prefix.toLowerCase();
  const isHeaderStart =
    /^(?:content-length|content-type)\s*:/i.test(prefix) ||
    (!prefix.includes('\n') &&
      ('content-length:'.startsWith(lowerPrefix) || 'content-type:'.startsWith(lowerPrefix)));
  if (isHeaderStart) {
    // Locate header/body separator (\r\n\r\n or \n\n)
    let sepIndex = buffer.indexOf('\r\n\r\n');
    let sepLength = 4;
    if (sepIndex === -1) {
      sepIndex = buffer.indexOf('\n\n');
      sepLength = 2;
    }
    if (sepIndex === -1) {
      // Wait for complete header block
      return { frame: null, remaining: buffer };
    }

    const headerText = buffer.subarray(0, sepIndex).toString('ascii');
    const match = headerText.match(/content-length\s*:\s*(\d+)/i);
    if (!match) {
      return {
        frame: { mode: 'content-length', raw: null, headerError: 'Invalid Content-Length header' },
        remaining: buffer.subarray(sepIndex + sepLength),
      };
    }
    const contentLength = Number(match[1]);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      return {
        frame: { mode: 'content-length', raw: null, headerError: 'Invalid Content-Length value' },
        remaining: buffer.subarray(sepIndex + sepLength),
      };
    }

    const bodyStart = sepIndex + sepLength;
    if (buffer.length < bodyStart + contentLength) {
      // Wait for complete body bytes
      return { frame: null, remaining: buffer };
    }

    const raw = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
    return {
      frame: { mode: 'content-length', raw },
      remaining: buffer.subarray(bodyStart + contentLength),
    };
  }

  // Otherwise NDJSON: wait for newline
  const nlIndex = buffer.indexOf(0x0a);
  if (nlIndex === -1) {
    return { frame: null, remaining: buffer };
  }

  const raw = buffer.subarray(0, nlIndex).toString('utf8').replace(/\r$/, '');
  return {
    frame: { mode: 'ndjson', raw },
    remaining: buffer.subarray(nlIndex + 1),
  };
}

function parseServerCliArgs(argv) {
  let defaultHome;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--version' || token === '-v') {
      return { action: 'version' };
    }
    if (token === '--help' || token === '-h') {
      return { action: 'help' };
    }
    if (token === '--home') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--home requires a directory path');
      }
      defaultHome = value;
      i += 1;
    } else {
      throw new Error(`unknown option: ${token}`);
    }
  }
  return { action: 'serve', defaultHome };
}

function startStdioServer({ input = process.stdin, output = process.stdout, defaultHome } = {}) {
  let buffer = Buffer.alloc(0);

  const writeResponse = (response, mode) => {
    if (!response) return;
    try {
      output.write(serializeFrame(response, mode));
    } catch {
      // Ignore broken pipe on shutdown
    }
  };

  const processFrame = (frame) => {
    if (frame.headerError) {
      writeResponse(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${frame.headerError}` } },
        frame.mode,
      );
      return;
    }
    const trimmed = (frame.raw || '').trim();
    if (!trimmed) return;

    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        frame.mode,
      );
      return;
    }

    const response = handleJsonRpcMessage(parsed, defaultHome);
    writeResponse(response, frame.mode);
  };

  const drain = () => {
    while (buffer.length > 0) {
      const { frame, remaining } = extractNextFrame(buffer);
      buffer = remaining;
      if (!frame) break;
      processFrame(frame);
    }
  };

  input.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    buffer = Buffer.concat([buffer, buf]);
    drain();
  });

  input.on('end', () => {
    drain();
    // Flush any trailing unterminated NDJSON line before graceful exit
    const trailing = buffer.toString('utf8').trim();
    if (trailing) {
      processFrame({ mode: 'ndjson', raw: trailing });
      buffer = Buffer.alloc(0);
    }
  });

  input.on('error', () => {
    // Graceful shutdown on stream error
  });

  output.on('error', () => {
    // Ignore EPIPE when client closes stdout early
  });
}

if (require.main === module) {
  let cli;
  try {
    cli = parseServerCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`ks-mcp: ${error.message}\n`);
    process.exit(1);
  }

  if (cli.action === 'version') {
    process.stdout.write(`${PACKAGE_VERSION}\n`);
    process.exit(0);
  }

  if (cli.action === 'help') {
    process.stdout.write(
      'Usage: ks-mcp [--home <path>] [--version] [--help]\n' +
      'Starts the zero-dependency KaleidoSphere MCP stdio JSON-RPC 2.0 server.\n',
    );
    process.exit(0);
  }

  startStdioServer({ defaultHome: cli.defaultHome });
}

module.exports = {
  TOOLS,
  SERVER_INFO,
  DEFAULT_PROTOCOL_VERSION,
  executeTool,
  handleJsonRpcMessage,
  extractNextFrame,
  serializeFrame,
  startStdioServer,
};
