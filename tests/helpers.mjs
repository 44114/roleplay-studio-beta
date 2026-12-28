import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { estimatePromptTokens } from '../server/tokens.js';

export const TEST_KEY = 'sk-test-mock-key-123456';
export const ALT_TEST_KEY = 'sk-test-mock-key-alt-654321';
export const TEST_MODEL = 'mock-model';
export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readRequestJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function extractSpeaker(messages) {
  const last = messages[messages.length - 1];
  const content = typeof last?.content === 'string' ? last.content : '';
  const patterns = [
    /现在轮到你——「([^」]+)」——发言/,
    /请你以「([^」]+)」的身份先开口/,
  ];
  for (const pattern of patterns) {
    const match = content.match(pattern);
    if (match) return match[1];
  }
  return null;
}

function validateAlternation(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return 'messages missing';
  if (messages[0].role !== 'user') return 'first message must be user';
  if (messages[messages.length - 1].role !== 'user') return 'last message must be user';
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i].role !== (i % 2 === 0 ? 'user' : 'assistant')) {
      return `roles do not alternate at index ${i}: ${messages.map((m) => m.role).join(',')}`;
    }
    if (typeof messages[i].content !== 'string' || !messages[i].content.trim()) {
      return `empty content at index ${i}`;
    }
  }
  return null;
}

/**
 * A tiny mock that speaks both OpenAI Chat Completions and Anthropic Messages.
 * It validates auth, request shape and message alternation, and records useful
 * counters for assertions.
 */
export async function startMockProvider() {
  const state = {
    failDialogue: false,
    failSummary: false,
    delayMs: 0,
    dialogueCalls: 0,
    summaryCalls: 0,
    modelsCalls: 0,
    rejectedAuth: 0,
    errors: [],
    requests: [],
    resetStats() {
      this.dialogueCalls = 0;
      this.summaryCalls = 0;
      this.modelsCalls = 0;
      this.rejectedAuth = 0;
      this.errors = [];
      this.requests = [];
    },
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://mock.local');
      if (req.method === 'GET' && /\/models$/.test(url.pathname)) {
        const openAiOk =
          req.headers.authorization === `Bearer ${TEST_KEY}` ||
          req.headers.authorization === `Bearer ${ALT_TEST_KEY}`;
        const anthropicOk =
          (req.headers['x-api-key'] === TEST_KEY || req.headers['x-api-key'] === ALT_TEST_KEY) &&
          Boolean(req.headers['anthropic-version']);
        if (!openAiOk && !anthropicOk) {
          state.rejectedAuth += 1;
          sendJson(res, 401, { error: { message: 'bad auth for models' } });
          return;
        }
        state.modelsCalls += 1;
        sendJson(res, 200, {
          data: [{ id: 'mock-model' }, { id: 'claude-mock' }, { id: 'mock-fast' }],
        });
        return;
      }

      const isOpenAi = /\/chat\/completions$/.test(url.pathname);
      const isAnthropic = /\/messages$/.test(url.pathname);
      if (req.method !== 'POST' || (!isOpenAi && !isAnthropic)) {
        sendJson(res, 404, { error: { message: 'not found in mock' } });
        return;
      }
      const format = isOpenAi ? 'openai' : 'anthropic';
      if (isOpenAi) {
        if (
          req.headers.authorization !== `Bearer ${TEST_KEY}` &&
          req.headers.authorization !== `Bearer ${ALT_TEST_KEY}`
        ) {
          state.rejectedAuth += 1;
          sendJson(res, 401, { error: { message: 'bad bearer key' } });
          return;
        }
      } else if (
        (req.headers['x-api-key'] !== TEST_KEY && req.headers['x-api-key'] !== ALT_TEST_KEY) ||
        !req.headers['anthropic-version']
      ) {
        state.rejectedAuth += 1;
        sendJson(res, 401, { error: { message: 'bad x-api-key' } });
        return;
      }

      const body = await readRequestJson(req);
      if (state.delayMs > 0) await delay(state.delayMs);
      if (res.destroyed || req.socket?.destroyed) return;

      let rawMessages;
      let system;
      if (isOpenAi) {
        if (!Array.isArray(body.messages) || body.messages[0]?.role !== 'system') {
          state.errors.push('openai request missing leading system message');
          sendJson(res, 400, { error: { message: 'missing system message' } });
          return;
        }
        rawMessages = body.messages.slice(1);
        system = body.messages[0].content;
      } else {
        if (typeof body.system !== 'string' || typeof body.max_tokens !== 'number') {
          state.errors.push('anthropic request missing system/max_tokens');
          sendJson(res, 400, { error: { message: 'missing system or max_tokens' } });
          return;
        }
        rawMessages = body.messages;
        system = body.system;
      }

      const summary = String(system).includes('剧本记录员');
      const requestRecord = {
        format,
        path: url.pathname,
        summary,
        model: body.model,
        roles: Array.isArray(rawMessages) ? rawMessages.map((m) => m.role) : null,
        estimatedInputTokens: estimatePromptTokens(system, rawMessages || []),
        maxTokens: body.max_tokens,
      };
      state.requests.push(requestRecord);

      if (summary && state.failSummary) {
        sendJson(res, 503, { error: { message: 'mock summary failure' } });
        return;
      }
      if (!summary && state.failDialogue) {
        sendJson(res, 401, { error: { message: 'mock dialogue auth failure' } });
        return;
      }

      const alternationError = validateAlternation(rawMessages);
      if (alternationError) {
        state.errors.push(`${format}: ${alternationError}`);
        sendJson(res, 400, { error: { message: alternationError } });
        return;
      }
      const speaker = summary ? null : extractSpeaker(rawMessages);
      if (!summary && !speaker) {
        state.errors.push(`${format}: could not find requested speaker in final instruction`);
        sendJson(res, 400, { error: { message: 'speaker instruction missing' } });
        return;
      }
      requestRecord.speaker = speaker;

      let text;
      if (summary) {
        state.summaryCalls += 1;
        text = `第 ${state.summaryCalls} 版长期记忆：两人在雨夜的书店相遇，约定次日清晨在车站见面。`;
      } else {
        state.dialogueCalls += 1;
        text = `雨声敲窗。${speaker}轻声说：“这是第 ${state.dialogueCalls} 句，轮到你了。”`;
      }

      if (isOpenAi) {
        sendJson(res, 200, {
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: text },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 13, completion_tokens: 9, total_tokens: 22 },
        });
      } else {
        sendJson(res, 200, {
          id: 'msg_mock',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [{ type: 'text', text }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 13, output_tokens: 9 },
        });
      }
    } catch (error) {
      state.errors.push(`mock crashed: ${error.message}`);
      sendJson(res, 500, { error: { message: `mock crashed: ${error.message}` } });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    state,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function getFreePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export async function startAppServer({ dataDir, env = {} }) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      RP_DATA_DIR: dataDir,
      RP_RETRY_BASE_MS: '15',
      RP_REQUEST_TIMEOUT_MS: '8000',
      RP_MODEL_LIST_TIMEOUT_MS: '3000',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    output += chunk.toString();
  });

  const deadline = Date.now() + 12_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`${baseUrl}/api/bootstrap`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // not listening yet
    }
    await delay(50);
  }
  if (!ready) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    throw new Error(`测试服务启动失败：\n${output}`);
  }

  return {
    baseUrl,
    port,
    child,
    dataDir,
    output: () => output,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      const exited = once(child, 'exit');
      const result = await Promise.race([
        exited.then(() => 'exited'),
        delay(5000).then(() => 'timeout'),
      ]);
      if (result === 'timeout') {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
    },
  };
}

export function extractSessionCookie(res) {
  const cookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean);
  for (const cookie of cookies) {
    if (cookie.startsWith('rp_session=')) return cookie.split(';')[0];
  }
  return null;
}

export async function requestJson(baseUrl, pathname, { method = 'GET', body, cookie } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return {
    status: res.status,
    data,
    text,
    headers: res.headers,
    cookie: extractSessionCookie(res),
  };
}

function parseSseBlock(block) {
  let event = null;
  const dataLines = [];
  for (const rawLine of block.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (!event || dataLines.length === 0) return null;
  const rawData = dataLines.join('\n');
  try {
    return { event, data: JSON.parse(rawData) };
  } catch {
    return { event, rawData };
  }
}

/** Read an SSE response until the server closes the stream. */
export async function collectSse(baseUrl, pathname, cookie, { timeoutMs = 60_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const events = [];
  try {
    const res = await fetch(`${baseUrl}${pathname}`, {
      headers: { accept: 'text/event-stream', cookie },
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`SSE HTTP ${res.status}: ${text}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const parsed = parseSseBlock(block);
        if (parsed) events.push(parsed);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const parsed = parseSseBlock(buffer);
      if (parsed) events.push(parsed);
    }
    return events;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function finalStatusEvent(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.event === 'status' && ['completed', 'paused', 'cancelled'].includes(event.data?.status)) {
      return event;
    }
  }
  return null;
}

export async function waitForJob(baseUrl, id, cookie, predicate, { timeoutMs = 20_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await requestJson(baseUrl, `/api/jobs/${encodeURIComponent(id)}`, { cookie });
    if (res.status === 200 && predicate(res.data.job)) return res.data.job;
    await delay(40);
  }
  throw new Error('waitForJob timed out');
}

export function validSetupBody(mockBaseUrl, { format = 'openai', endpointSuffix = '/v1' } = {}) {
  return {
    username: 'tester',
    password: 'correct-horse-9',
    api: {
      format,
      endpoint: `${mockBaseUrl}${endpointSuffix}`,
      apiKey: TEST_KEY,
      model: TEST_MODEL,
    },
    characters: [
      {
        id: 'A',
        name: '林夏',
        files: [
          { name: 'linxia.md', content: 'ROLE-A-SECRET：林夏，旧书店的新店主，沉静而敏锐。' },
          { name: 'habits.txt', content: '习惯在雨天整理旧信，怕打雷。' },
        ],
      },
      {
        id: 'B',
        name: '沈砚',
        files: [
          { name: 'shenyan.txt', content: 'ROLE-B-SECRET：沈砚，常来书店的修复师，温和但有所隐瞒。' },
        ],
      },
    ],
  };
}
