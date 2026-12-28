import { ApiError } from './util.js';
import {
  CONTEXT_WINDOW_DEFAULT,
  CONTEXT_WINDOW_MAX,
  CONTEXT_WINDOW_MIN,
  MIN_INPUT_BUDGET_TOKENS,
  inputTokenBudget,
} from './tokens.js';

export const API_FORMATS = ['openai', 'anthropic'];
export const MAX_FILES_PER_CHARACTER = 10;
export const MAX_FILE_CHARS = 200_000;
export const MAX_SCENARIO_CHARS = 6_000;
export const MIN_ROUNDS = 1;
export const MAX_ROUNDS = 10_000;
export const DEFAULT_ROUNDS = 1000;

export const DEFAULT_ADVANCED = Object.freeze({
  temperature: 0.9,
  maxTokens: 800,
  contextWindow: CONTEXT_WINDOW_DEFAULT,
  memory: true,
});

const USERNAME_RE = /^[\p{L}\p{N}_.-]{2,24}$/u;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function fail(message, status = 400) {
  throw new ApiError(status, message);
}

export function validateFormat(value) {
  if (!API_FORMATS.includes(value)) {
    fail('API 兼容格式只能是 OpenAI Chat Completions 或 Anthropic Messages。');
  }
  return value;
}

/**
 * Turn a user-supplied endpoint (base URL or full endpoint) into the final URL.
 * The result is idempotent: passing it back in returns the same URL.
 */
export function resolveEndpoint(format, rawEndpoint) {
  validateFormat(format);
  if (typeof rawEndpoint !== 'string') fail('请填写 API 端点。');
  const input = rawEndpoint.trim();
  if (!input) fail('请填写 API 端点。');
  if (input.length > 2048) fail('API 端点过长（最多 2048 个字符）。');
  if (CONTROL_RE.test(input)) fail('API 端点包含非法控制字符。');

  let url;
  try {
    url = new URL(input);
  } catch {
    fail('API 端点不是合法的 URL，请填写以 http:// 或 https:// 开头的地址。');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail('API 端点只支持 http:// 或 https:// 地址。');
  }
  if (url.username || url.password) {
    fail('API 端点中不要包含用户名或密码，请把 API Key 填在单独的输入框里。');
  }
  url.hash = '';

  let pathname = url.pathname.replace(/\/+$/, '');
  if (format === 'openai') {
    if (/\/chat\/completions$/i.test(pathname)) {
      // already complete
    } else if (/\/completions$/i.test(pathname)) {
      fail('OpenAI Chat Completions 格式需要 Chat Completions 端点（/chat/completions）；请填写基础地址或完整的 /chat/completions 地址。');
    } else if (!pathname) {
      pathname = '/v1/chat/completions';
    } else if (/\/v1$/i.test(pathname)) {
      pathname += '/chat/completions';
    } else {
      pathname += '/chat/completions';
    }
  } else {
    if (/\/messages$/i.test(pathname)) {
      // already complete
    } else if (!pathname) {
      pathname = '/v1/messages';
    } else if (/\/v1$/i.test(pathname)) {
      pathname += '/messages';
    } else {
      pathname += '/v1/messages';
    }
  }
  url.pathname = pathname;
  return url.toString();
}

/** Derive the model-listing URL from a resolved endpoint. */
export function resolveModelsEndpoint(format, endpoint) {
  const url = new URL(resolveEndpoint(format, endpoint));
  if (format === 'openai') {
    url.pathname = url.pathname.replace(/\/chat\/completions$/i, '/models');
  } else {
    url.pathname = url.pathname.replace(/\/messages$/i, '/models');
  }
  return url.toString();
}

export function validateUsername(value) {
  if (typeof value !== 'string') fail('请填写用户名。');
  const username = value.trim();
  if (!username) fail('请填写用户名。');
  if (!USERNAME_RE.test(username)) {
    fail('用户名需为 2–24 位的字母、数字、中文、下划线、短横线或点号。');
  }
  return username;
}

export function validatePassword(value) {
  if (typeof value !== 'string') fail('请填写密码。');
  if (value.length < 8) fail('密码至少需要 8 个字符。');
  if (value.length > 128) fail('密码最多 128 个字符。');
  return value;
}

export function validateApiKey(value) {
  if (typeof value !== 'string') fail('请填写 API Key。');
  const key = value.trim();
  if (!key) fail('请填写 API Key。');
  if (key.length > 4096) fail('API Key 过长（最多 4096 个字符）。');
  if (CONTROL_RE.test(key)) fail('API Key 包含非法控制字符。');
  return key;
}

export function validateModel(value) {
  if (typeof value !== 'string') fail('请填写模型名称。');
  const model = value.trim();
  if (!model) fail('请填写模型名称。');
  if (model.length > 128) fail('模型名称最多 128 个字符。');
  if (CONTROL_RE.test(model)) fail('模型名称包含非法控制字符。');
  return model;
}

/**
 * Validate and normalize API configuration. For updates, existing.apiKey is
 * retained when apiKey is omitted / empty.
 */
export function validateApiConfig(input, { existing = null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('接口配置缺失。');
  }
  const format = validateFormat(input.format);
  const endpoint = resolveEndpoint(format, input.endpoint);
  const model = validateModel(input.model);
  let apiKey = existing?.apiKey || '';
  const rawKey = input.apiKey;
  if (rawKey !== undefined && rawKey !== null && String(rawKey).trim() !== '') {
    apiKey = validateApiKey(rawKey);
  }
  if (!apiKey) fail('请填写 API Key。');
  return { format, endpoint, model, apiKey };
}

export function validateCharacterName(value, label = '角色名') {
  if (typeof value !== 'string') fail(`请填写${label}。`);
  const name = value.trim().replace(/[ \t]+/g, ' ');
  if (!name) fail(`请填写${label}。`);
  if (name.length > 32) fail(`${label}最多 32 个字符。`);
  if (CONTROL_RE.test(name) || /[\r\n]/.test(name)) {
    fail(`${label}不能包含换行或控制字符。`);
  }
  return name;
}

function normalizeFileName(value) {
  if (typeof value !== 'string') fail('设定文件名无效。');
  const base = value.split(/[\\/]/).pop() ?? '';
  const name = base.trim();
  if (!name) fail('设定文件名不能为空。');
  if (name.length > 255) fail('设定文件名过长（最多 255 个字符）。');
  if (CONTROL_RE.test(name)) fail('设定文件名包含非法控制字符。');
  if (!/\.(md|txt)$/i.test(name)) {
    fail(`设定文件「${name}」格式不支持，仅支持 .md 和 .txt 文件。`);
  }
  return name;
}

/** Validate an uploaded list of setting files. Expects the browser's File.text() payload. */
export function validateSettingFiles(files, characterLabel = '角色') {
  if (!Array.isArray(files)) fail(`${characterLabel}的设定文件缺失。`);
  if (files.length === 0) fail(`${characterLabel}至少需要上传 1 份设定文件。`);
  if (files.length > MAX_FILES_PER_CHARACTER) {
    fail(`${characterLabel}最多上传 ${MAX_FILES_PER_CHARACTER} 份设定文件。`);
  }
  const seen = new Set();
  let totalChars = 0;
  const normalized = [];
  for (const file of files) {
    if (!file || typeof file !== 'object') fail('设定文件数据无效。');
    const name = normalizeFileName(file.name);
    const lower = name.toLocaleLowerCase();
    if (seen.has(lower)) fail(`${characterLabel}中存在同名设定文件「${name}」。`);
    seen.add(lower);
    if (typeof file.content !== 'string') fail(`设定文件「${name}」的内容无效。`);
    const content = file.content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!content) fail(`设定文件「${name}」内容为空。`);
    if (content.includes('\u0000')) fail(`设定文件「${name}」包含二进制内容，无法作为文本读取。`);
    if (content.length > MAX_FILE_CHARS) {
      fail(`设定文件「${name}」过大，单个文件最多 ${MAX_FILE_CHARS.toLocaleString()} 个字符。`);
    }
    totalChars += content.length;
    normalized.push({
      name,
      size: Buffer.byteLength(content, 'utf8'),
      chars: content.length,
      content,
    });
  }
  return normalized;
}

/**
 * Validate the two characters. For updates, passing `files: undefined` keeps
 * the files currently stored for each character.
 */
export function validateCharacters(input, { existing = null } = {}) {
  if (!Array.isArray(input) || input.length !== 2) {
    fail('需要同时配置两个角色（角色 A 与角色 B）。');
  }
  const byId = new Map();
  for (const item of input) {
    if (!item || typeof item !== 'object') fail('角色配置数据无效。');
    if (item.id !== 'A' && item.id !== 'B') fail('角色编号只能是 A 或 B。');
    if (byId.has(item.id)) fail('角色编号重复。');
    byId.set(item.id, item);
  }
  if (!byId.has('A') || !byId.has('B')) fail('需要同时配置角色 A 与角色 B。');

  const oldById = new Map((existing || []).map((c) => [c.id, c]));
  const result = [];
  for (const id of ['A', 'B']) {
    const item = byId.get(id);
    const previous = oldById.get(id);
    const label = `角色 ${id}`;
    const name = validateCharacterName(item.name, `${label}的角色名`);
    let files;
    if (item.files === undefined) {
      if (!previous) fail(`${label}至少需要上传 1 份设定文件。`);
      files = previous.files;
    } else {
      files = validateSettingFiles(item.files, label);
    }
    result.push({ id, name, files });
  }
  if (result[0].name.toLocaleLowerCase() === result[1].name.toLocaleLowerCase()) {
    fail('两个角色的名字不能相同，请为它们取不同的名字。');
  }
  return result;
}

function toFiniteNumber(value, label) {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) fail(`${label}必须是数字。`);
  return num;
}

export function validateAdvanced(input) {
  if (input === undefined || input === null) return { ...DEFAULT_ADVANCED };
  if (typeof input !== 'object' || Array.isArray(input)) fail('高级设置格式无效。');
  const out = { ...DEFAULT_ADVANCED };

  const temperature = toFiniteNumber(input.temperature, 'temperature');
  if (temperature !== null) {
    if (temperature < 0 || temperature > 2) fail('temperature 需在 0 到 2 之间。');
    out.temperature = Math.round(temperature * 100) / 100;
  }

  const maxTokens = toFiniteNumber(input.maxTokens, '单条回复上限');
  if (maxTokens !== null) {
    if (!Number.isInteger(maxTokens) || maxTokens < 64 || maxTokens > 8192) {
      fail('单条回复上限需为 64 到 8192 之间的整数。');
    }
    out.maxTokens = maxTokens;
  }

  const contextWindow = toFiniteNumber(input.contextWindow, '上下文窗口');
  if (contextWindow !== null) {
    if (
      !Number.isInteger(contextWindow) ||
      contextWindow < CONTEXT_WINDOW_MIN ||
      contextWindow > CONTEXT_WINDOW_MAX
    ) {
      fail('上下文窗口需为 1024 到 2000000 之间的整数。');
    }
    out.contextWindow = contextWindow;
  }

  if (input.memory !== undefined) {
    if (typeof input.memory !== 'boolean') fail('长期记忆开关必须是布尔值。');
    out.memory = input.memory;
  }
  if (inputTokenBudget(out.contextWindow, out.maxTokens) < MIN_INPUT_BUDGET_TOKENS) {
    fail('上下文窗口过小，无法为回复留出空间；请增大上下文窗口或降低单条回复上限。');
  }
  return out;
}

export function validateRounds(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_ROUNDS;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num)) fail('对话轮数必须是整数。');
  if (num < MIN_ROUNDS || num > MAX_ROUNDS) {
    fail(`对话轮数需在 ${MIN_ROUNDS} 到 ${MAX_ROUNDS} 之间。`);
  }
  return num;
}

export function validateScenario(value) {
  if (typeof value !== 'string') fail('请填写场景。');
  const scenario = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!scenario) fail('请填写场景与开场设定。');
  if (scenario.includes('\u0000')) fail('场景中包含非法字符。');
  if (scenario.length > MAX_SCENARIO_CHARS) {
    fail(`场景最多 ${MAX_SCENARIO_CHARS.toLocaleString()} 个字符。`);
  }
  return scenario;
}

export function validateJobInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('请求内容无效。');
  return {
    rounds: validateRounds(input.rounds),
    scenario: validateScenario(input.scenario),
    advanced: validateAdvanced(input.advanced),
  };
}
