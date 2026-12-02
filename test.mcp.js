// Tests for the NextMsg MCP server and CLI against a local mock of the NextMsg API.
// Run: npm test
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync, rmSync, mkdirSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const INDEX = fileURLToPath(new URL('./index.js', import.meta.url));

// ---- Mock API: /v1/send with the key in the header, /v1/agent/claim with single-use codes ----
const sent = [];
const claims = [];
const validKeys = new Set(['nextmsg_live_mockkey']);
const liveCodes = new Set();
let keyCounter = 0;

const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const json = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'POST' && req.url === '/v1/send') {
      const key = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (key === 'nextmsg_live_slow') return; // never answers: exercises the timeout
      if (!validKeys.has(key)) return json(401, { error: 'Invalid or revoked agent key' });
      sent.push({ key, body: JSON.parse(body) });
      return json(200, { success: true, id: '018f3a2c-mock', status: 'queued' });
    }
    if (req.method === 'POST' && req.url === '/v1/agent/claim') {
      const { code, name } = JSON.parse(body);
      claims.push({ code, name });
      if (!liveCodes.delete(code)) {
        return json(400, { error: 'The code is wrong, already used or expired.', code: 'invalid_code' });
      }
      const key = `nextmsg_live_${String(++keyCounter).padStart(48, '0')}`;
      validKeys.add(key);
      return json(200, { send_key: key, key_prefix: key.slice(0, 26), name });
    }
    if (req.url.startsWith('/p/')) return json(410, { error: 'the MCP must not use /p/ any more' });
    if (req.url.startsWith('/redirect/')) {
      res.writeHead(307, { Location: `${API}${req.url.slice('/redirect'.length)}` });
      return res.end();
    }
    res.writeHead(404).end();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const API = `http://127.0.0.1:${mock.address().port}`;

/** A fresh config folder per test, so saved keys never leak between tests or into ~/.config */
const configDirs = [];
function freshConfig() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nextmsg-test-'));
  configDirs.push(dir);
  return dir;
}
const keyFile = (config) => path.join(config, 'nextmsg', 'key');

const env = (extra = {}) => ({
  ...process.env,
  NEXTMSG_KEY: 'nextmsg_live_mockkey',
  NEXTMSG_API_BASE: API,
  XDG_CONFIG_HOME: freshConfig(),
  ...extra
});

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}\n  ${err.message}`);
    process.exitCode = 1;
  }
}

/** Runs the CLI with the given args and stdin text; resolves { code, stdout, stderr }. */
function runCli(args, { stdin = '', extraEnv = {} } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [INDEX, ...args], { env: env(extraEnv), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (code) => resolve({ code, stdout, stderr }));
    p.stdin.end(stdin);
  });
}

/** Starts the MCP server and returns a request() helper plus a way to stop it. */
function startMcp(extraEnv = {}) {
  const p = spawn(process.execPath, [INDEX, '--mcp'], { env: env(extraEnv), stdio: ['pipe', 'pipe', 'inherit'] });
  let buffer = '';
  const lines = [];
  const waiters = [];
  p.stdout.on('data', (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      const msg = JSON.parse(line); // anything but JSON on stdout would throw here
      lines.push(msg);
      waiters.splice(0).forEach((w) => w());
    }
  });
  const nextFor = (id) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no response for id ${id}`)), 4000);
      const check = () => {
        const found = lines.find((m) => m.id === id);
        if (found) { clearTimeout(t); resolve(found); } else waiters.push(check);
      };
      check();
    });
  let nextId = 1000;
  const request = (id, method, params) => {
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return nextFor(id);
  };
  return {
    send: (obj) => p.stdin.write(JSON.stringify(obj) + '\n'),
    request,
    notify: async (args) => (await request(++nextId, 'tools/call', { name: 'notify_human', arguments: args })).result,
    lines,
    stop: () => p.kill()
  };
}

const OS = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform] ?? process.platform;

// ---------------- MCP server ----------------
const mcp = startMcp();

await test('initialize echoes a supported protocol version', async () => {
  const r = await mcp.request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(r.result.protocolVersion, '2025-06-18');
  assert.equal(r.result.serverInfo.name, 'nextmsg');
});

await test('initialize falls back to the latest version for an unknown one', async () => {
  const r = await mcp.request(2, 'initialize', { protocolVersion: '1999-01-01' });
  assert.equal(r.result.protocolVersion, '2025-06-18');
});

await test('notifications get no response', async () => {
  const before = mcp.lines.length;
  mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await mcp.request(3, 'ping');
  assert.equal(mcp.lines.length, before + 1); // only the ping reply
});

await test('tools/list: notify_human with message, channel and pair_code, no key argument', async () => {
  const r = await mcp.request(4, 'tools/list');
  const tool = r.result.tools.find((t) => t.name === 'notify_human');
  assert.ok(tool);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['channel', 'message', 'pair_code']);
  assert.deepEqual(tool.inputSchema.required, ['message']);
  assert.equal(tool.inputSchema.additionalProperties, false);
  // Guidance that keeps agents from spamming the phone, leaking secrets or retrying in a loop
  assert.match(tool.description, /not progress updates/);
  assert.match(tool.description, /actively chatting/);
  assert.match(tool.description, /Never include secrets/);
  assert.match(tool.description, /instead of retrying/);
  assert.match(tool.description, /pair_code/);
  assert.match(tool.inputSchema.properties.pair_code.description, /Never put a send key here/);
});

await test('tools/call sends to /v1/send with the key in the Authorization header', async () => {
  sent.length = 0;
  const r = await mcp.request(5, 'tools/call', { name: 'notify_human', arguments: { message: 'Deploy **done**', channel: 'CI' } });
  assert.equal(r.result.isError, false);
  assert.deepEqual(sent[0], { key: 'nextmsg_live_mockkey', body: { message: 'Deploy **done**', channel: 'ci' } });
});

await test('tools/call ignores a send_key argument (key only from NEXTMSG_KEY or the saved file)', async () => {
  sent.length = 0;
  await mcp.request(6, 'tools/call', { name: 'notify_human', arguments: { message: 'x', send_key: 'nextmsg_live_attacker' } });
  assert.equal(sent[0].key, 'nextmsg_live_mockkey');
});

await test('missing message is an error and sends nothing (no "undefined")', async () => {
  sent.length = 0;
  const r = await mcp.request(7, 'tools/call', { name: 'notify_human', arguments: {} });
  assert.equal(r.result.isError, true);
  assert.equal(sent.length, 0);
});

await test('300 emoji count as 300 characters and are sent', async () => {
  sent.length = 0;
  const r = await mcp.request(8, 'tools/call', { name: 'notify_human', arguments: { message: '👍'.repeat(300) } });
  assert.equal(r.result.isError, false);
  assert.equal(sent.length, 1);
});

await test('641 characters are rejected before sending', async () => {
  sent.length = 0;
  const r = await mcp.request(9, 'tools/call', { name: 'notify_human', arguments: { message: 'a'.repeat(641) } });
  assert.equal(r.result.isError, true);
  assert.equal(sent.length, 0);
});

await test('unknown tool returns -32602, unknown method -32601', async () => {
  assert.equal((await mcp.request(10, 'tools/call', { name: 'nope', arguments: {} })).error.code, -32602);
  assert.equal((await mcp.request(11, 'resources/list')).error.code, -32601);
});

await test('pair_code is ignored while NEXTMSG_KEY is set', async () => {
  sent.length = 0;
  claims.length = 0;
  const r = await mcp.notify({ message: 'x', pair_code: 'AAAA-AAAA' });
  assert.equal(r.isError, false);
  assert.equal(claims.length, 0);
  assert.equal(sent[0].key, 'nextmsg_live_mockkey');
});
mcp.stop();

await test('a stalled API times out with a readable error', async () => {
  const slow = startMcp({ NEXTMSG_KEY: 'nextmsg_live_slow', NEXTMSG_TIMEOUT_MS: '300' });
  const r = await slow.notify({ message: 'x' });
  slow.stop();
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /did not respond/);
});

await test('a rejected NEXTMSG_KEY says to update it', async () => {
  const bad = startMcp({ NEXTMSG_KEY: 'nextmsg_live_rotated' });
  const r = await bad.notify({ message: 'x' });
  bad.stop();
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /NEXTMSG_KEY was rejected/);
});

// ---------------- Pairing through the MCP tool ----------------
await test('not connected and no pair_code: asks for a code at once, no request made', async () => {
  sent.length = 0;
  claims.length = 0;
  const m = startMcp({ NEXTMSG_KEY: '' });
  const r = await m.notify({ message: 'x' });
  m.stop();
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Not connected to NextMsg yet/);
  assert.match(r.content[0].text, /Settings → Send keys → Add send key → Use a pairing code/);
  assert.equal(sent.length + claims.length, 0);
});

await test('pair_code: claims with "Claude Code on <OS>", saves the key (600), sends, never shows the key', async () => {
  sent.length = 0;
  claims.length = 0;
  liveCodes.add('K73M-QX9P');
  const config = freshConfig();
  const m = startMcp({ NEXTMSG_KEY: '', XDG_CONFIG_HOME: config });
  await m.request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } });
  const r = await m.notify({ message: 'Build passed', pair_code: ' K73M-QX9P ' });
  assert.equal(r.isError, false, r.content[0].text);
  assert.match(r.content[0].text, /Connected to NextMsg as "Claude Code on /);
  assert.deepEqual(claims[0], { code: 'K73M-QX9P', name: `Claude Code on ${OS}` });
  const saved = readFileSync(keyFile(config), 'utf8').trim();
  assert.match(saved, /^nextmsg_live_/);
  assert.equal(sent[0].key, saved);
  assert.ok(!r.content[0].text.includes(saved), 'the key must not reach the model');
  if (process.platform !== 'win32') {
    assert.equal(statSync(keyFile(config)).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(keyFile(config))).mode & 0o777, 0o700);
  }

  // The model repeats the burned code: ignored while the saved key works
  claims.length = 0;
  const again = await m.notify({ message: 'Second', pair_code: 'K73M-QX9P' });
  m.stop();
  assert.equal(again.isError, false, again.content[0].text);
  assert.match(again.content[0].text, /^✓ Notification sent/);
  assert.equal(claims.length, 0);
});

await test('a wrong code: readable error, nothing sent, nothing saved', async () => {
  sent.length = 0;
  const config = freshConfig();
  const m = startMcp({ NEXTMSG_KEY: '', XDG_CONFIG_HOME: config });
  const r = await m.notify({ message: 'x', pair_code: 'ZZZZ-ZZZZ' });
  m.stop();
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /wrong, already used or expired/);
  assert.match(r.content[0].text, /Nothing was sent/);
  assert.equal(sent.length, 0);
  assert.equal(existsSync(keyFile(config)), false);
});

await test('a revoked saved key: asks for a new code, and a new pair_code reconnects and sends', async () => {
  const config = freshConfig();
  liveCodes.add('AAAA-1111');
  const m = startMcp({ NEXTMSG_KEY: '', XDG_CONFIG_HOME: config });
  await m.notify({ message: 'first', pair_code: 'AAAA-1111' });
  const first = readFileSync(keyFile(config), 'utf8').trim();
  validKeys.delete(first); // revoked in the app

  const r = await m.notify({ message: 'x' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /revoked in NextMsg/);

  sent.length = 0;
  liveCodes.add('BBBB-2222');
  const re = await m.notify({ message: 'after revoke', pair_code: 'BBBB-2222' });
  m.stop();
  assert.equal(re.isError, false, re.content[0].text);
  const second = readFileSync(keyFile(config), 'utf8').trim();
  assert.notEqual(second, first);
  assert.equal(sent[0].key, second);
});

await test('a key file that cannot be written: still sends, says it lasts until the server stops', async () => {
  const blocker = path.join(freshConfig(), 'not-a-folder');
  writeFileSync(blocker, ''); // XDG_CONFIG_HOME is a file, so the folder can't be made
  liveCodes.add('CCCC-3333');
  sent.length = 0;
  const m = startMcp({ NEXTMSG_KEY: '', XDG_CONFIG_HOME: blocker });
  const r = await m.notify({ message: 'x', pair_code: 'CCCC-3333' });
  const next = await m.notify({ message: 'y' });
  m.stop();
  assert.equal(r.isError, false, r.content[0].text);
  assert.match(r.content[0].text, /couldn't be saved/);
  assert.equal(next.isError, false, next.content[0].text);
  assert.equal(sent.length, 2);
});

await test('a revoked saved key and a wrong new code: says connecting again failed, nothing sent', async () => {
  const config = freshConfig();
  liveCodes.add('FFFF-6666');
  const m = startMcp({ NEXTMSG_KEY: '', XDG_CONFIG_HOME: config });
  await m.notify({ message: 'first', pair_code: 'FFFF-6666' });
  validKeys.delete(readFileSync(keyFile(config), 'utf8').trim());
  sent.length = 0;
  const r = await m.notify({ message: 'x', pair_code: 'WRONG-CODE' });
  m.stop();
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /revoked in NextMsg, and connecting again failed: The code is wrong/);
  assert.equal(sent.length, 0);
});

// chflags uchg locks the folder even for its owner (chmod alone is undone by the MCP); macOS only
if (process.platform === 'darwin') {
  await test('a new key that cannot be saved wins over the revoked one still on disk', async () => {
    const config = freshConfig();
    const dir = path.dirname(keyFile(config));
    mkdirSync(dir, { recursive: true });
    writeFileSync(keyFile(config), 'nextmsg_live_revokedrevoked\n');
    execFileSync('chflags', ['uchg', dir]); // the folder can't take the new file
    liveCodes.add('GGGG-7777');
    sent.length = 0;
    const m = startMcp({ NEXTMSG_KEY: '', XDG_CONFIG_HOME: config });
    let first, next;
    try {
      first = await m.notify({ message: 'x', pair_code: 'GGGG-7777' });
      next = await m.notify({ message: 'y' });
    } finally {
      m.stop();
      execFileSync('chflags', ['nouchg', dir]);
    }
    assert.equal(first.isError, false, first.content[0].text);
    assert.match(first.content[0].text, /couldn't be saved/);
    assert.equal(next.isError, false, next.content[0].text);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].key, sent[0].key);
    assert.deepEqual(readFileSync(keyFile(config), 'utf8'), 'nextmsg_live_revokedrevoked\n');
    assert.equal(readdirTmp(dir), 0, 'no temporary key file left behind');
  });
}

function readdirTmp(dir) {
  return readdirSync(dir).filter((f) => f.endsWith('.tmp')).length;
}

await test('NEXTMSG_KEY with a trailing newline is trimmed; a blank one falls back to the saved key', async () => {
  sent.length = 0;
  const m = startMcp({ NEXTMSG_KEY: 'nextmsg_live_mockkey\n' });
  const r = await m.notify({ message: 'x' });
  m.stop();
  assert.equal(r.isError, false, r.content[0].text);
  assert.equal(sent[0].key, 'nextmsg_live_mockkey');

  const config = freshConfig();
  liveCodes.add('HHHH-8888');
  await runCli(['--pair', 'HHHH-8888'], { extraEnv: { NEXTMSG_KEY: '', XDG_CONFIG_HOME: config } });
  sent.length = 0;
  const blank = await runCli(['x'], { extraEnv: { NEXTMSG_KEY: '   ', XDG_CONFIG_HOME: config } });
  assert.equal(blank.code, 0, blank.stderr);
  assert.equal(sent[0].key, readFileSync(keyFile(config), 'utf8').trim());
});

await test('parallel calls with the same pair_code share one claim and both send', async () => {
  const config = freshConfig();
  liveCodes.add('JJJJ-0000');
  claims.length = 0;
  sent.length = 0;
  const m = startMcp({ NEXTMSG_KEY: '', XDG_CONFIG_HOME: config });
  const [a, b] = await Promise.all([
    m.notify({ message: 'one', pair_code: 'JJJJ-0000' }),
    m.notify({ message: 'two', pair_code: 'JJJJ-0000' })
  ]);
  m.stop();
  assert.equal(a.isError, false, a.content[0].text);
  assert.equal(b.isError, false, b.content[0].text);
  assert.equal(claims.length, 1);
  assert.equal(sent.length, 2);
});

await test('redirects are refused, so the key never follows one', async () => {
  sent.length = 0;
  const m = startMcp({ NEXTMSG_API_BASE: `${API}/redirect` });
  const r = await m.notify({ message: 'x' });
  m.stop();
  assert.equal(r.isError, true);
  assert.equal(sent.length, 0);
});

// ---------------- CLI ----------------
await test('CLI sends without a terminal, like a Claude Code hook (JSON on stdin)', async () => {
  sent.length = 0;
  const r = await runCli(['Claude Code finished', '--channel=claude-code'], { stdin: '{"hook_event_name":"Stop"}' });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(sent[0].body, { message: 'Claude Code finished', channel: 'claude-code' });
});

await test('CLI: -- lets a message start with "-"', async () => {
  sent.length = 0;
  const r = await runCli(['-c', 'ci', '--', '-1 tests failing']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(sent[0].body.message, '-1 tests failing');
});

await test('CLI: words like "pair" stay messages', async () => {
  sent.length = 0;
  const r = await runCli(['pair', 'K73M-QX9P']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(sent[0].body.message, 'pair K73M-QX9P');
});

await test('CLI: unknown option and no key fail with exit 1; no key explains --pair', async () => {
  assert.equal((await runCli(['--chanel', 'ci', 'x'])).code, 1);
  const r = await runCli(['hello'], { extraEnv: { NEXTMSG_KEY: '' } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--pair <code>/);
});

await test('CLI: --pair saves the key, --status masks it, sending uses it, --disconnect deletes it', async () => {
  const config = freshConfig();
  const extraEnv = { NEXTMSG_KEY: '', XDG_CONFIG_HOME: config };
  claims.length = 0;
  liveCodes.add('DDDD-4444');
  const paired = await runCli(['--pair', 'DDDD-4444'], { extraEnv });
  assert.equal(paired.code, 0, paired.stderr);
  assert.match(paired.stdout, /Connected as "CLI on .*". Check your phone/);
  assert.equal(claims[0].name, `CLI on ${OS}`);
  const saved = readFileSync(keyFile(config), 'utf8').trim();
  assert.ok(!paired.stdout.includes(saved), 'the key is not printed');

  const status = await runCli(['--status'], { extraEnv });
  assert.match(status.stdout, /Using the saved key/);
  assert.ok(!status.stdout.includes(saved));

  sent.length = 0;
  const send = await runCli(['from the saved key'], { extraEnv });
  assert.equal(send.code, 0, send.stderr);
  assert.equal(sent[0].key, saved);

  // NEXTMSG_KEY wins over the saved key
  sent.length = 0;
  await runCli(['env wins'], { extraEnv: { XDG_CONFIG_HOME: config } });
  assert.equal(sent[0].key, 'nextmsg_live_mockkey');

  const gone = await runCli(['--disconnect'], { extraEnv });
  assert.equal(gone.code, 0);
  assert.match(gone.stdout, /revoke it in NextMsg/);
  assert.equal(existsSync(keyFile(config)), false);
});

await test('CLI: a revoked saved key says to pair again', async () => {
  const config = freshConfig();
  const extraEnv = { NEXTMSG_KEY: '', XDG_CONFIG_HOME: config };
  liveCodes.add('EEEE-5555');
  await runCli(['--pair', 'EEEE-5555'], { extraEnv });
  validKeys.delete(readFileSync(keyFile(config), 'utf8').trim());
  const r = await runCli(['x'], { extraEnv });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /revoked in NextMsg.*--pair/);
});

await test('CLI: a wrong --pair code fails with the server text', async () => {
  const r = await runCli(['--pair', 'NOPE-NOPE'], { extraEnv: { NEXTMSG_KEY: '' } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /wrong, already used or expired/);
});

await test('CLI: options count only before "--" (-- "-v" sends "-v")', async () => {
  sent.length = 0;
  const r = await runCli(['--', '-v']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(sent[0].body.message, '-v');
});

await test('CLI: --pair with a message, or two modes, fails without claiming', async () => {
  claims.length = 0;
  assert.equal((await runCli(['--pair', 'IIII-9999', 'hello'])).code, 1);
  assert.equal((await runCli(['--status', '--disconnect'])).code, 1);
  assert.equal(claims.length, 0);
});

await test('MCP: notify_human exposes standard tool annotations for official directories', async () => {
  const m = startMcp();
  try {
    await m.request(1, 'initialize', { protocolVersion: '2025-06-18' });
    const list = await m.request(2, 'tools/list', {});
    const tool = list.result.tools[0];
    assert.equal(tool.name, 'notify_human');
    assert.deepEqual(tool.annotations, {
      title: 'Send phone push notification',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    });
  } finally {
    m.stop();
  }
});

await test('Plugins & skills: manifests are valid JSON, valid semver, and reference real assets', async () => {
  for (const rel of ['.claude-plugin/plugin.json', '.cursor-plugin/plugin.json', 'plugin.json']) {
    const manifest = JSON.parse(readFileSync(new URL(`./${rel}`, import.meta.url), 'utf8'));
    assert.equal(manifest.name, 'nextmsg', rel);
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/, `${rel} version must be valid semver`);
    if (manifest.logo) {
      assert.equal(existsSync(new URL(`./${manifest.logo}`, import.meta.url)), true, `${rel} logo missing`);
    }
  }
  for (const rel of ['.mcp.json', 'mcp.json', 'mcp_config.json']) {
    const cfg = JSON.parse(readFileSync(new URL(`./${rel}`, import.meta.url), 'utf8'));
    assert.ok(cfg.mcpServers?.nextmsg?.command, `${rel} missing mcpServers.nextmsg.command`);
  }
  const skill = readFileSync(new URL('./skills/nextmsg/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /^---\nname: nextmsg\ndescription:/);

  // Remote Claude Directory plugin subfolder (claude-plugin/) must contain no local scripts or banned launchers
  const claudePlugin = JSON.parse(
    readFileSync(new URL('./claude-plugin/.claude-plugin/plugin.json', import.meta.url), 'utf8')
  );
  assert.equal(claudePlugin.name, 'nextmsg');
  assert.equal(claudePlugin.displayName, 'NextMsg');
  assert.match(claudePlugin.version, /^\d+\.\d+\.\d+$/);
  assert.equal(claudePlugin.privacyPolicyUrl, 'https://nextmsg.app/privacy');
  assert.equal(claudePlugin.termsOfServiceUrl, 'https://nextmsg.app/terms');
  assert.equal(existsSync(new URL('./claude-plugin/.claude-plugin/icon.png', import.meta.url)), true);
  assert.equal(claudePlugin.userConfig?.send_key?.sensitive, true);
  assert.deepEqual(claudePlugin.mcpServers?.nextmsg, {
    type: 'http',
    url: 'https://api.nextmsg.app/mcp',
    headers: { Authorization: 'Bearer ${user_config.send_key}' }
  });
  for (const rel of ['claude-plugin/skills/nextmsg/SKILL.md', 'claude-plugin/README.md']) {
    const text = readFileSync(new URL(`./${rel}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /\b(npx|uvx|pipx|bun|npm)\b/i, `${rel} must not mention package launchers`);
    assert.doesNotMatch(text, /\$[A-Z_]+/, `${rel} must not reference shell env vars`);
  }

  // Official MCP Registry manifest (server.json) declares both npm stdio and hosted Streamable HTTP remote
  const registry = JSON.parse(readFileSync(new URL('./server.json', import.meta.url), 'utf8'));
  assert.equal(registry.name, 'io.github.nextmsg-app/mcp');
  assert.ok(registry.description.length > 0 && registry.description.length <= 100);
  assert.equal(registry.packages?.[0]?.identifier, '@nextmsg/mcp');
  assert.equal(registry.remotes?.[0]?.type, 'streamable-http');
  assert.equal(registry.remotes?.[0]?.url, 'https://api.nextmsg.app/mcp');
  const authHeader = registry.remotes?.[0]?.headers?.find((h) => h.name === 'Authorization');
  assert.ok(authHeader, 'server.json remote missing Authorization header');
  assert.equal(authHeader.isRequired, true);
  assert.equal(authHeader.isSecret, true);
  assert.equal(authHeader.variables?.nextmsg_key?.isSecret, true);
});

mock.close();
for (const dir of configDirs) rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
