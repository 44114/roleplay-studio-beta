import { ApiError, sleep } from './util.js';
import { resolveEndpoint, resolveModelsEndpoint, validateFormat } from './validation.js';

const REQUEST_TIMEOUT_MS = Number(process.env.RP_REQUEST_TIMEOUT_MS) || 180_000;
const MODEL_LIST_TIMEOUT_MS = Number(process.env.RP_MODEL_LIST_TIMEOUT_MS) || 25_000;
const RETRY_BASE_MS = Number(process.env.RP_RETRY_BASE_MS) || 1_200;
const MAX_ATTEMPTS = 3;

class ProviderFailure extends Error {
  constructor(message, { retryable = false, cancelled = false, retryAfterMs = 0 } = {}) {
    super(message);
    this.name = 'ProviderFailure';
    this.retryable = retryable;
    this.cancelled = cancelled;
    this.retryAfterMs = retryAfterMs;
  }
}

function toTokenCount(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function extractCauseCode(error) {
  const candidates = [
    error?.cause?.code,
    error?.code,
    ...(Array.isArray(error?.cause?.errors) ? error.cause.errors.map((e) => e?.code) : []),
  ];
  return candidates.find((c) => typeof c === 'string' && c);
}

const NETWORK_CODE_TEXT = {
  ECONNREFUSED: '连接被拒绝',
  ECONNRESET: '连接被重置',
  ENOTFOUND: '域名解析失败',
  EAI_AGAIN: '域名解析暂时失败',
  ETIMEDOUT: '连接超时',
  EHOSTUNREACH: '主机不可达',
  ENETUNREACH: '网络不可达',
  UND_ERR_CONNECT_TIMEOUT: '连接超时',
  UND_ERR_HEADERS_TIMEOUT: '等待响应超时',
  UND_ERR_BODY_TIMEOUT: '读取响应超时',
  UND_ERR_SOCKET: '连接异常',
};

const TLS_CODE_RE = /^(CERT_|ERR_TLS_|SELF_SIGNED_CERT|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_SSL_)/;

function networkFailure(error, url) {
  const code = extractCauseCode(error);
  const tls = typeof code === 'string' && TLS_CODE_RE.test(code);
  const reason = (code && NETWORK_CODE_TEXT[code]) || code || error?.cause?.message || error?.message || '网络错误';
  return new ProviderFailure(
    `无法连接接口（${reason}${code ? `，${code}` : ''}）。请检查 API 端点、网络或代理设置。请求地址：${url}`,
    { retryable: !tls },
  );
}

function extractHttpErrorDetail(status, text) {
  let detail = '';
  if (text) {
    try {
      const parsed = JSON.parse(text);
      const err = parsed?.error;
      if (typeof err === 'string') detail = err;
      else if (err && typeof err === 'object') {
        detail = err.message || err.type || err.code || '';
        const code = err.code || err.type;
        if (detail && code && !String(detail).includes(String(code))) detail = `${code}：${detail}`;
      } else if (typeof parsed?.message === 'string') {
        detail = parsed.message;
      }
    } catch {
      detail = text.replace(/\s+/g, ' ').trim();
    }
  }
  detail = String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 420);
  return detail ? `接口返回 HTTP ${status}：${detail}` : `接口返回 HTTP ${status}，响应内容为空。`;
}

function parseRetryAfter(headers) {
  const raw = headers.get('retry-after');
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60_000);
  const timestamp = Date.parse(raw);
  if (Number.isFinite(timestamp)) return Math.min(Math.max(0, timestamp - Date.now()), 60_000);
  return 0;
}

function retryableStatus(status) {
  return status === 408 || status === 409 || status === 425 || status === 429 || (status >= 500 && status !== 501);
}

function authHeaders(format, apiKey) {
  if (format === 'openai') {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
  }
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
  };
}

/** fetch with a per-request timeout and external cancellation support. */
async function fetchWithTimeout(url, options, { signal, timeoutMs }) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      throw new ProviderFailure('请求已取消。', { cancelled: true });
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, redirect: 'follow' });
    const text = await response.text();
    return { response, text };
  } catch (error) {
    if (timedOut) {
      throw new ProviderFailure(
        `接口请求超时（${Math.round(timeoutMs / 1000)} 秒未收到完整响应）。请求地址：${url}`,
        { retryable: true },
      );
    }
    if (signal?.aborted) {
      throw new ProviderFailure('请求已取消。', { cancelled: true });
    }
    throw networkFailure(error, url);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function buildRequestBody({ format, model, system, messages, temperature, maxTokens }) {
  if (format === 'openai') {
    return {
      model,
      messages: [{ role: 'system', content: system }, ...messages],
      temperature,
      max_tokens: maxTokens,
      stream: false,
    };
  }
  return {
    model,
    system,
    messages,
    temperature: Math.min(1, Math.max(0, temperature)),
    max_tokens: maxTokens,
  };
}

function parseAssistantResponse(format, text, url) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ProviderFailure(
      `接口返回了非 JSON 内容，无法解析模型回复。请求地址：${url}。请确认端点地址、模型名称与接口格式是否匹配。`,
      { retryable: false },
    );
  }

  if (format === 'openai') {
    const choice = data?.choices?.[0];
    let content = choice?.message?.content ?? choice?.text ?? '';
    if (Array.isArray(content)) {
      content = content
        .map((part) => (typeof part === 'string' ? part : part?.text ?? part?.content ?? ''))
        .join('');
    }
    if (typeof content !== 'string' || !content.trim()) {
      const finish = choice?.finish_reason ? `（finish_reason: ${choice.finish_reason}）` : '';
      throw new ProviderFailure(
        `接口返回成功，但没有可用的文本内容${finish}。请检查模型名称是否为对话模型、单条回复上限是否过小。请求地址：${url}`,
      );
    }
    return {
      text: content,
      usage: {
        inputTokens: toTokenCount(data?.usage?.prompt_tokens),
        outputTokens: toTokenCount(data?.usage?.completion_tokens),
      },
    };
  }

  const blocks = Array.isArray(data?.content) ? data.content : [];
  const content = blocks
    .filter((block) => block && (block.type === 'text' || typeof block.text === 'string'))
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join('');
  if (!content.trim()) {
    const reason = data?.stop_reason ? `（stop_reason: ${data.stop_reason}）` : '';
    throw new ProviderFailure(
      `接口返回成功，但没有可用的文本内容${reason}。请检查模型名称与 Anthropic Messages 格式是否匹配。请求地址：${url}`,
    );
  }
  return {
    text: content,
    usage: {
      inputTokens: toTokenCount(data?.usage?.input_tokens),
      outputTokens: toTokenCount(data?.usage?.output_tokens),
    },
  };
}

/**
 * Call a chat/messages model and return its text plus token usage.
 * Network failures, timeouts, 408/409/425/429 and 5xx responses are retried.
 */
export async function callModel({
  format,
  endpoint,
  apiKey,
  model,
  system,
  messages,
  temperature,
  maxTokens,
  signal,
  maxAttempts = MAX_ATTEMPTS,
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  validateFormat(format);
  const url = resolveEndpoint(format, endpoint);
  const headers = authHeaders(format, apiKey);
  const body = JSON.stringify(
    buildRequestBody({ format, model, system, messages, temperature, maxTokens }),
  );

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) throw new ProviderFailure('请求已取消。', { cancelled: true });
    let response;
    let text;
    let failure = null;
    try {
      ({ response, text } = await fetchWithTimeout(
        url,
        { method: 'POST', headers, body },
        { signal, timeoutMs },
      ));
    } catch (error) {
      if (!(error instanceof ProviderFailure)) throw error;
      if (error.cancelled || !error.retryable || attempt === maxAttempts) throw error;
      failure = error;
    }

    if (!failure) {
      if (response.ok) {
        return parseAssistantResponse(format, text, url);
      }
      const status = response.status;
      const message = `${extractHttpErrorDetail(status, text)} 请求地址：${url}`;
      const retryable = retryableStatus(status);
      if (!retryable || attempt === maxAttempts) {
        throw new ProviderFailure(message, { retryable });
      }
      const retryAfterMs = parseRetryAfter(response.headers);
      failure = new ProviderFailure(message, { retryable: true, retryAfterMs });
    }

    const jitter = 0.8 + Math.random() * 0.4;
    const delay = failure.retryAfterMs || Math.min(60_000, RETRY_BASE_MS * 2 ** (attempt - 1) * jitter);
    try {
      await sleep(delay, signal);
    } catch {
      throw new ProviderFailure('请求已取消。', { cancelled: true });
    }
  }
  throw new ProviderFailure('接口请求失败。');
}

/** List model ids via the OpenAI-compatible or Anthropic /models endpoint. */
export async function fetchModels({ format, endpoint, apiKey, signal }) {
  validateFormat(format);
  const url = resolveModelsEndpoint(format, endpoint);
  const headers = { Accept: 'application/json' };
  if (format === 'openai') headers.Authorization = `Bearer ${apiKey}`;
  else {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  }

  let response;
  let text;
  try {
    ({ response, text } = await fetchWithTimeout(
      url,
      { method: 'GET', headers },
      { signal, timeoutMs: MODEL_LIST_TIMEOUT_MS },
    ));
  } catch (error) {
    if (error instanceof ProviderFailure) {
      if (error.cancelled) throw new ApiError(499, '获取模型列表已取消。');
      throw new ApiError(502, error.message);
    }
    throw error;
  }

  if (!response.ok) {
    const status = response.status;
    if (status === 404) {
      throw new ApiError(
        502,
        `该接口不支持模型列表（${url} 返回 404）。请关闭此提示后直接手动填写模型名称。`,
      );
    }
    if (status === 401 || status === 403) {
      throw new ApiError(
        502,
        `${extractHttpErrorDetail(status, text)}。请检查 API Key 是否填写正确。`,
      );
    }
    throw new ApiError(502, `${extractHttpErrorDetail(status, text)} 请求地址：${url}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ApiError(502, '模型列表接口返回了非 JSON 内容，请手动填写模型名称。');
  }
  const list = data?.data ?? data?.models ?? data?.result?.data;
  if (!Array.isArray(list)) {
    throw new ApiError(502, '模型列表接口的响应格式无法识别，请手动填写模型名称。');
  }
  const ids = [];
  const seen = new Set();
  for (const entry of list) {
    let id = '';
    if (typeof entry === 'string') id = entry;
    else if (entry && typeof entry === 'object') id = entry.id || entry.name || entry.model || '';
    id = String(id).trim();
    if (!id || id.length > 160 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= 500) break;
  }
  if (ids.length === 0) {
    throw new ApiError(502, '接口没有返回任何模型，请手动填写模型名称。');
  }
  ids.sort((a, b) => a.localeCompare(b));
  return ids;
}
