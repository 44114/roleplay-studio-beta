import http from 'node:http';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Store } from './store.js';
import { SessionStore, getSessionToken, hashPassword, verifyPassword } from './auth.js';
import { JobManager, TERMINAL_STATUSES } from './jobs.js';
import { fetchModels } from './providers.js';
import { requestLocale, serverT } from './i18n.js';
import {
  DEFAULT_ROUNDS,
  validateApiConfig,
  validateApiKey,
  validateCharacters,
  validateFormat,
  validateJobInput,
  validatePassword,
  validateUsername,
  resolveEndpoint,
} from './validation.js';
import {
  ApiError,
  errorResponse,
  sessionCookie,
} from './util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const COOKIE_NAME = 'rp_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const REMEMBER_ME_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_BODY_LIMIT = 1024 * 1024;
const SETUP_BODY_LIMIT = 32 * 1024 * 1024;
const LOGIN_MAX_FAILURES = 8;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;

const FORMAT_LABELS = {
  openai: 'OpenAI Chat Completions',
  anthropic: 'Anthropic Messages',
};
const STATUS_LABELS = {
  running: '生成中',
  completed: '已完成',
  paused: '已暂停',
  cancelled: '已停止',
};

const STATIC_ROUTES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', type: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/i18n.js', { file: 'i18n.js', type: 'text/javascript; charset=utf-8' }],
  ['/favicon.svg', { file: 'favicon.svg', type: 'image/svg+xml' }],
]);
for (const locale of ['en', 'zh-TW', 'es', 'fr', 'de', 'pt', 'ja', 'ko', 'ru', 'ar', 'hi']) {
  STATIC_ROUTES.set(`/locales/${locale}.json`, {
    file: `locales/${locale}.json`,
    type: 'application/json; charset=utf-8',
  });
}

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "img-src 'self' data:",
      "style-src 'self'",
      "script-src 'self'",
      "connect-src 'self'",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
  );
}

function sendJson(res, status, payload) {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      // ignore
    }
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      req.on('error', () => {});
      req.resume();
      reject(new ApiError(413, '请求数据过大。'));
      return;
    }
    const chunks = [];
    let size = 0;
    let overflow = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        overflow = true;
        chunks.length = 0;
      } else if (!overflow) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if (overflow) reject(new ApiError(413, '请求数据过大。'));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', () => reject(new ApiError(400, '读取请求失败。')));
    req.on('aborted', () => reject(new ApiError(400, '请求已中断。')));
  });
}

async function readJson(req, limit = DEFAULT_BODY_LIMIT) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new ApiError(415, '请求头 Content-Type 需要是 application/json。');
  }
  const raw = await readBody(req, limit);
  if (raw.length === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ApiError(400, '请求内容不是合法的 JSON。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(400, '请求内容格式不正确。');
  }
  return parsed;
}

function clientIp(req) {
  return req.socket?.remoteAddress || 'unknown';
}

function buildExport(job, format, locale = 'zh-CN') {
  const tr = (source, params) => serverT(locale, source, params);
  const names = job.characters.map((character) => character.name).join(' × ');
  const formatLabel = FORMAT_LABELS[job.api.format] || job.api.format;
  const statusLabel = tr(STATUS_LABELS[job.status] || job.status);
  const progress = `${Math.floor(job.messages.length / 2)} / ${job.rounds} ${tr('轮')} · ${job.messages.length} ${tr('条发言')}`;
  const exportedAt = new Date().toLocaleString(locale === 'zh-CN' ? 'zh-CN' : locale, {
    timeZone: 'Asia/Shanghai',
    hour12: false,
  });
  const title = tr('角色对话记录');

  if (format === 'json') {
    return JSON.stringify(job, null, 2);
  }

  if (format === 'md') {
    const lines = [
      `# ${title}`,
      '',
      `- ${tr('角色：{names}', { names })}`,
      `- ${tr('进度：{progress}', { progress })}`,
      `- ${tr('状态：{status}', { status: statusLabel })}`,
      `- ${tr('模型接口：{format} · {model}', { format: formatLabel, model: job.api.model })}`,
      `- ${tr('对话 ID：{id}', { id: job.id })}`,
      `- ${tr('导出时间：{time}', { time: exportedAt })}`,
      '',
      `## ${tr('场景')}`,
      '',
      job.scenario,
      '',
      `## ${tr('对话')}`,
      '',
    ];
    if (job.messages.length === 0) lines.push(tr('（尚无发言）'), '');
    let currentRound = null;
    for (const message of job.messages) {
      if (message.round !== currentRound) {
        currentRound = message.round;
        lines.push(`### ${tr('第 {round} 轮', { round: currentRound })}`, '');
      }
      lines.push(`**${message.name}**`, '', message.content, '');
    }
    return lines.join('\n');
  }

  const lines = [
    title,
    '==============================',
    tr('角色：{names}', { names }),
    tr('进度：{progress}', { progress }),
    tr('状态：{status}', { status: statusLabel }),
    tr('模型接口：{format} · {model}', { format: formatLabel, model: job.api.model }),
    tr('对话 ID：{id}', { id: job.id }),
    tr('导出时间：{time}', { time: exportedAt }),
    '',
    tr('场景'),
    '------------------------------',
    job.scenario,
    '',
    tr('对话'),
    '==============================',
    '',
  ];
  if (job.messages.length === 0) lines.push(tr('（尚无发言）'), '');
  let currentRound = null;
  for (const message of job.messages) {
    if (message.round !== currentRound) {
      currentRound = message.round;
      lines.push(`[${tr('第 {round} 轮', { round: currentRound })}]`, '');
    }
    lines.push(`${message.name}：`, message.content, '');
  }
  return lines.join('\n');
}

async function serveStatic(req, res, entry) {
  const filePath = path.join(PUBLIC_DIR, entry.file);
  let data;
  try {
    data = await fs.readFile(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') throw new ApiError(404, '页面资源不存在。');
    throw error;
  }
  res.writeHead(200, {
    'Content-Type': entry.type,
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

export function createRequestHandler({ store, sessions, jobs }) {
  let setupInProgress = false;
  const loginFailures = new Map();

  function setSessionCookie(res, token, { remember = false } = {}) {
    const maxAgeSeconds = remember ? REMEMBER_ME_TTL_MS / 1000 : null;
    res.setHeader('Set-Cookie', sessionCookie(COOKIE_NAME, token, maxAgeSeconds));
  }

  function clearSessionCookie(res) {
    res.setHeader('Set-Cookie', sessionCookie(COOKIE_NAME, '', 0));
  }

  function requireAuth(req) {
    if (!store.initialized) throw new ApiError(401, '应用尚未初始化。');
    const token = getSessionToken(req, COOKIE_NAME);
    const session = sessions.get(token);
    if (!session) throw new ApiError(401, '登录已过期，请重新登录。');
    return { token, session };
  }

  function optionalAuth(req) {
    if (!store.initialized) return null;
    const token = getSessionToken(req, COOKIE_NAME);
    const session = sessions.get(token);
    if (!session) return null;
    return { token, session };
  }

  function pruneLoginFailures(now) {
    for (const [ip, record] of loginFailures) {
      if (record.resetAt <= now) loginFailures.delete(ip);
    }
  }

  function checkLoginAllowed(ip) {
    const now = Date.now();
    const record = loginFailures.get(ip);
    if (!record) return;
    if (record.resetAt <= now) {
      loginFailures.delete(ip);
      return;
    }
    if (record.count >= LOGIN_MAX_FAILURES) {
      const seconds = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
      throw new ApiError(429, `登录失败次数过多，请在 ${seconds} 秒后重试。`);
    }
  }

  function recordLoginFailure(ip) {
    const now = Date.now();
    let record = loginFailures.get(ip);
    if (!record || record.resetAt <= now) {
      record = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    }
    record.count += 1;
    loginFailures.set(ip, record);
    if (loginFailures.size > 1000) pruneLoginFailures(now);
  }

  async function handleBootstrap(req, res) {
    const auth = optionalAuth(req);
    sendJson(res, 200, {
      initialized: store.initialized,
      authenticated: Boolean(auth),
      user: auth ? { username: store.config.user.username } : null,
      settings: auth ? store.publicSettings() : null,
    });
  }

  async function handleSetup(req, res) {
    if (store.initialized) {
      throw new ApiError(409, '应用已经初始化过了，请直接登录。', { initialized: true });
    }
    if (setupInProgress) {
      throw new ApiError(409, '另一个初始化请求正在进行，请稍候。');
    }
    setupInProgress = true;
    try {
      const body = await readJson(req, SETUP_BODY_LIMIT);
      const username = validateUsername(body.username);
      const password = validatePassword(body.password);
      const api = validateApiConfig(body.api, { existing: null });
      const characters = validateCharacters(body.characters, { existing: null });
      const passwordRecord = await hashPassword(password);
      await store.installConfig({
        user: { username, password: passwordRecord },
        api,
        characters,
      });
      let token = null;
      try {
        token = await sessions.create({ ttlMs: REMEMBER_ME_TTL_MS });
        setSessionCookie(res, token, { remember: true });
      } catch (error) {
        console.warn(`[初始化] 创建登录会话失败：${error.message}`);
      }
      sendJson(res, 200, {
        ok: true,
        user: { username },
        settings: store.publicSettings(),
      });
    } finally {
      setupInProgress = false;
    }
  }

  async function handleLogin(req, res) {
    if (!store.initialized) throw new ApiError(409, '应用尚未初始化，请先完成初始设置。');
    const ip = clientIp(req);
    checkLoginAllowed(ip);
    const body = await readJson(req, 64 * 1024);
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    let matched = false;
    if (username.length <= 64 && password.length <= 512) {
      const user = store.config.user;
      const passwordOk = await verifyPassword(password, user.password);
      matched = passwordOk && username === user.username;
    }
    if (!matched) {
      recordLoginFailure(ip);
      throw new ApiError(401, '用户名或密码不正确。');
    }
    loginFailures.delete(ip);
    const remember = body.remember === true;
    const token = await sessions.create({
      ttlMs: remember ? REMEMBER_ME_TTL_MS : SESSION_TTL_MS,
    });
    setSessionCookie(res, token, { remember });
    sendJson(res, 200, {
      ok: true,
      user: { username: store.config.user.username },
      settings: store.publicSettings(),
    });
  }

  async function handleLogout(req, res) {
    const token = getSessionToken(req, COOKIE_NAME);
    if (token) await sessions.destroy(token).catch(() => {});
    clearSessionCookie(res);
    sendJson(res, 200, { ok: true });
  }

  async function handleModels(req, res) {
    let auth = null;
    if (store.initialized) {
      auth = requireAuth(req);
    }
    const body = await readJson(req);
    const format = validateFormat(body.format);
    const endpoint = resolveEndpoint(format, body.endpoint);
    let apiKey;
    if (body.apiKey !== undefined && body.apiKey !== null && String(body.apiKey).trim() !== '') {
      apiKey = validateApiKey(body.apiKey);
    } else if (auth) {
      apiKey = store.config.api.apiKey;
    } else {
      throw new ApiError(400, '请填写 API Key。');
    }
    const models = await fetchModels({ format, endpoint, apiKey });
    sendJson(res, 200, { models });
  }

  async function handleSettingsApi(req, res) {
    requireAuth(req);
    const body = await readJson(req);
    await store.updateConfig((draft) => {
      draft.api = validateApiConfig(body, { existing: draft.api });
      return draft;
    });
    sendJson(res, 200, { ok: true, settings: store.publicSettings() });
  }

  async function handleSettingsCharacters(req, res) {
    requireAuth(req);
    const body = await readJson(req, SETUP_BODY_LIMIT);
    await store.updateConfig((draft) => {
      draft.characters = validateCharacters(body.characters, { existing: draft.characters });
      return draft;
    });
    sendJson(res, 200, { ok: true, settings: store.publicSettings() });
  }

  async function handleSettingsPassword(req, res) {
    const auth = requireAuth(req);
    const body = await readJson(req, 64 * 1024);
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    if (!currentPassword) throw new ApiError(400, '请填写当前密码。');
    const newPassword = validatePassword(body.newPassword);
    if (newPassword.length > 512) throw new ApiError(400, '密码过长。');
    await store.updateConfig(async (draft) => {
      const ok = await verifyPassword(currentPassword, draft.user.password);
      if (!ok) throw new ApiError(400, '当前密码不正确。');
      draft.user.password = await hashPassword(newPassword);
      return draft;
    });
    await sessions.destroyAllExcept(auth.token);
    sendJson(res, 200, { ok: true });
  }

  async function handleSettingsUsername(req, res) {
    requireAuth(req);
    const body = await readJson(req, 64 * 1024);
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    if (!currentPassword) throw new ApiError(400, '请填写当前密码。');
    if (currentPassword.length > 512) throw new ApiError(400, '密码过长。');
    const username = validateUsername(body.username);
    if (username === store.config.user.username) {
      throw new ApiError(400, '新用户名与当前用户名相同。');
    }
    await store.updateConfig(async (draft) => {
      const ok = await verifyPassword(currentPassword, draft.user.password);
      if (!ok) throw new ApiError(400, '当前密码不正确。');
      draft.user.username = username;
      return draft;
    });
    sendJson(res, 200, {
      ok: true,
      user: { username },
      settings: store.publicSettings(),
    });
  }

  function decodeJobId(encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      throw new ApiError(400, '对话 ID 无效。');
    }
  }

  async function handleSse(req, res, jobId) {
    requireAuth(req);
    const initial = jobs.get(jobId);
    if (!initial) throw new ApiError(404, '没有找到这场对话，可能已被删除。');

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    req.socket?.setTimeout?.(0);
    res.write('retry: 3000\n\n');
    res.write(': connected\n\n');

    let closed = false;
    let unsubscribe = null;
    let heartbeat = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      if (unsubscribe) {
        try {
          unsubscribe();
        } catch {
          // ignore
        }
        unsubscribe = null;
      }
      try {
        if (!res.writableEnded) res.end();
      } catch {
        // ignore
      }
    };

    const send = (event, payload) => {
      if (closed || res.writableEnded || res.destroyed) return false;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    res.on('close', cleanup);
    res.on('error', cleanup);
    req.on('error', cleanup);
    heartbeat = setInterval(() => {
      if (!closed) {
        try {
          res.write(': ping\n\n');
        } catch {
          cleanup();
        }
      }
    }, 15_000);
    heartbeat.unref?.();

    const listener = (type, data) => {
      if (closed) return;
      if (!send(type, data)) return;
      if (type === 'status' && TERMINAL_STATUSES.has(data.status)) cleanup();
    };

    try {
      unsubscribe = jobs.subscribe(jobId, listener);
    } catch {
      cleanup();
      return;
    }
    send('snapshot', jobs.get(jobId) || initial);
    const current = jobs.get(jobId);
    if (!current || TERMINAL_STATUSES.has(current.status)) {
      if (current) send('status', jobs.statusFor(jobId) || {});
      cleanup();
    }
  }

  async function handleExport(req, res, jobId, url) {
    requireAuth(req);
    const job = jobs.get(jobId);
    if (!job) throw new ApiError(404, '没有找到这场对话，可能已被删除。');
    const format = (url.searchParams.get('format') || 'md').toLowerCase();
    if (!['md', 'txt', 'json'].includes(format)) {
      throw new ApiError(400, '导出格式只能是 md、txt 或 json。');
    }
    const ext = format === 'md' ? 'md' : format;
    const mime =
      format === 'json'
        ? 'application/json; charset=utf-8'
        : format === 'md'
          ? 'text/markdown; charset=utf-8'
          : 'text/plain; charset=utf-8';
    let content = buildExport(job, format, requestLocale(req));
    if (format !== 'json') content = `\uFEFF${content}`;
    const payload = Buffer.from(content, 'utf8');
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': payload.length,
      'Content-Disposition': `attachment; filename="roleplay-${job.id}.${ext}"`,
      'Cache-Control': 'no-store',
    });
    res.end(payload);
  }

  async function route(req, res, url, method, pathname) {
    if (pathname === '/api/bootstrap') {
      if (method !== 'GET') throw new ApiError(405, '不支持的请求方法。');
      await handleBootstrap(req, res);
      return;
    }
    if (pathname === '/api/setup') {
      if (method !== 'POST') throw new ApiError(405, '不支持的请求方法。');
      await handleSetup(req, res);
      return;
    }
    if (pathname === '/api/login') {
      if (method !== 'POST') throw new ApiError(405, '不支持的请求方法。');
      await handleLogin(req, res);
      return;
    }
    if (pathname === '/api/logout') {
      if (method !== 'POST') throw new ApiError(405, '不支持的请求方法。');
      await handleLogout(req, res);
      return;
    }
    if (pathname === '/api/models') {
      if (method !== 'POST') throw new ApiError(405, '不支持的请求方法。');
      await handleModels(req, res);
      return;
    }

    if (pathname === '/api/settings') {
      if (method !== 'GET') throw new ApiError(405, '不支持的请求方法。');
      requireAuth(req);
      sendJson(res, 200, { settings: store.publicSettings() });
      return;
    }
    if (pathname === '/api/settings/api') {
      if (method !== 'PUT') throw new ApiError(405, '不支持的请求方法。');
      await handleSettingsApi(req, res);
      return;
    }
    if (pathname === '/api/settings/characters') {
      if (method !== 'PUT') throw new ApiError(405, '不支持的请求方法。');
      await handleSettingsCharacters(req, res);
      return;
    }
    if (pathname === '/api/settings/password') {
      if (method !== 'POST') throw new ApiError(405, '不支持的请求方法。');
      await handleSettingsPassword(req, res);
      return;
    }
    if (pathname === '/api/settings/username') {
      if (method !== 'PUT') throw new ApiError(405, '不支持的请求方法。');
      await handleSettingsUsername(req, res);
      return;
    }

    if (pathname === '/api/jobs') {
      requireAuth(req);
      if (method === 'GET') {
        sendJson(res, 200, { jobs: jobs.list() });
        return;
      }
      if (method === 'POST') {
        const body = await readJson(req);
        const input = validateJobInput(body);
        const job = await jobs.start(input);
        sendJson(res, 201, { job });
        return;
      }
      throw new ApiError(405, '不支持的请求方法。');
    }

    let match = pathname.match(/^\/api\/jobs\/([^/]+)\/events$/);
    if (match) {
      if (method !== 'GET') throw new ApiError(405, '不支持的请求方法。');
      await handleSse(req, res, decodeJobId(match[1]));
      return;
    }
    match = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
    if (match) {
      if (method !== 'POST') throw new ApiError(405, '不支持的请求方法。');
      requireAuth(req);
      const job = await jobs.cancel(decodeJobId(match[1]));
      sendJson(res, 200, { job });
      return;
    }
    match = pathname.match(/^\/api\/jobs\/([^/]+)\/resume$/);
    if (match) {
      if (method !== 'POST') throw new ApiError(405, '不支持的请求方法。');
      requireAuth(req);
      const job = await jobs.resume(decodeJobId(match[1]));
      sendJson(res, 200, { job });
      return;
    }
    match = pathname.match(/^\/api\/jobs\/([^/]+)\/export$/);
    if (match) {
      if (method !== 'GET') throw new ApiError(405, '不支持的请求方法。');
      await handleExport(req, res, decodeJobId(match[1]), url);
      return;
    }
    match = pathname.match(/^\/api\/jobs\/([^/]+)$/);
    if (match) {
      requireAuth(req);
      const jobId = decodeJobId(match[1]);
      if (method === 'GET') {
        const job = jobs.get(jobId);
        if (!job) throw new ApiError(404, '没有找到这场对话，可能已被删除。');
        sendJson(res, 200, { job });
        return;
      }
      if (method === 'DELETE') {
        await jobs.remove(jobId);
        sendJson(res, 200, { ok: true });
        return;
      }
      throw new ApiError(405, '不支持的请求方法。');
    }

    throw new ApiError(404, '接口不存在。');
  }

  return async function handler(req, res) {
    applySecurityHeaders(res);
    const method = String(req.method || 'GET').toUpperCase();
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      errorResponse(res, 400, '请求地址无效。');
      return;
    }
    const pathname = url.pathname;
    const isApi = pathname === '/api' || pathname.startsWith('/api/');
    try {
      if (!isApi) {
        const entry = STATIC_ROUTES.get(pathname);
        if (!entry) throw new ApiError(404, '页面不存在。');
        if (method !== 'GET' && method !== 'HEAD') {
          throw new ApiError(405, '不支持的请求方法。');
        }
        await serveStatic(req, res, entry);
        return;
      }
      await route(req, res, url, method, pathname);
    } catch (error) {
      if (error instanceof ApiError) {
        errorResponse(res, error.status, error.message, error.extra);
      } else {
        console.error('[服务器错误]', error);
        errorResponse(res, 500, '服务器内部错误，请稍后重试。');
      }
    }
  };
}

async function main() {
  const projectRoot = path.resolve(__dirname, '..');
  const dataDir = process.env.RP_DATA_DIR
    ? path.resolve(process.env.RP_DATA_DIR)
    : path.join(projectRoot, 'data');
  const port = Number(process.env.PORT) || 38080;
  const host = process.env.HOST || '0.0.0.0';

  const store = new Store(dataDir);
  await store.init();
  const sessions = new SessionStore(store.sessionsPath, { ttlMs: SESSION_TTL_MS });
  await sessions.init();
  const jobs = new JobManager({ store });
  await jobs.init();

  const handler = createRequestHandler({ store, sessions, jobs });
  const server = http.createServer(handler);
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('clientError', (error, socket) => {
    if (error.code === 'ECONNRESET' || !socket.writable) return;
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n收到 ${signal}，正在保存对话并暂停生成…`);
    server.close();
    for (const socket of sockets) socket.destroy();
    try {
      await jobs.shutdown(
        '服务已停止，对话已安全暂停。重新启动服务后，点击「继续生成」即可接着写。',
      );
    } catch (error) {
      console.warn(`[关闭] 暂停对话失败：${error.message}`);
    }
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`端口 ${port} 已被占用，请关闭占用该端口的程序后重试。`);
    } else {
      console.error(`服务启动失败：${error.message}`);
    }
    process.exit(1);
  });

  server.listen(port, host, () => {
    console.log('────────────────────────────────────────────');
    console.log('  Roleplay Studio');
    console.log(`  本机访问：http://127.0.0.1:${port}`);
    console.log(`  监听地址：${host}:${port}`);
    console.log(`  数据目录：${dataDir}`);
    console.log(
      store.initialized
        ? '  状态：已初始化，请登录后使用。'
        : `  状态：尚未初始化。${DEFAULT_ROUNDS} 轮为默认值，请先在网页中完成初始设置。`,
    );
    console.log('────────────────────────────────────────────');
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`启动失败：${error.message}`);
    process.exit(1);
  });
}
