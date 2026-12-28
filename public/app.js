/* Roleplay studio browser application (no framework, no external requests). */
import { getDirection, getLocale, initI18n, t, translateServerText } from './i18n.js';

const $ = (id) => document.getElementById(id);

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

const DEFAULT_MODELS = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-5',
};

const MODEL_PREFERENCES = {
  openai: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4.1', 'o4-mini'],
  anthropic: [
    'claude-sonnet-4-5',
    'claude-sonnet-4-20250514',
    'claude-3-5-sonnet-latest',
    'claude-3-7-sonnet-latest',
    'claude-opus-4-5',
  ],
};

const MAX_FILES = 10;
const MAX_FILE_CHARS = 200_000;
const MAX_SCENARIO_CHARS = 6_000;
const MIN_ROUNDS = 1;
const MAX_ROUNDS = 10_000;
const MAX_ROUNDS_TEXT = '10000';
const CONTEXT_PRESETS = Object.freeze([
  4096,
  8192,
  16384,
  32768,
  65536,
  131072,
  200000,
  262144,
  1048576,
]);
const CONTEXT_WINDOW_MIN = 1024;
const CONTEXT_WINDOW_MAX = 2_000_000;
const CONTEXT_WINDOW_DEFAULT = 32768;
const CONTEXT_BUDGET_RATIO = 0.7;
const CONTEXT_SAFETY_TOKENS = 256;
const MIN_INPUT_BUDGET_TOKENS = 256;
const USERNAME_RE = /^[\p{L}\p{N}_.-]{2,24}$/u;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const REDUCED_MOTION = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
const USERNAME_KEY = 'mujian:username';

const state = {
  view: 'boot',
  session: null,
  settings: null,
  jobs: [],
  currentJob: null,
  currentJobId: null,
  loadingJobId: null,
  eventSource: null,
  lastSeq: 0,
  stickToBottom: true,
  connectionNote: null,
  creatingJob: false,
  stoppingJobId: null,
  resumingJobId: null,
  resyncingJobId: null,
  loginBusy: false,
  setupStep: 1,
  setupSubmitting: false,
  setupFormat: 'openai',
  settingsFormat: 'openai',
  setupFiles: { A: [], B: [] },
  settingsFiles: { A: [], B: [] },
  settingsTab: 'api',
  modelFetchSeq: { setup: 0, settings: 0 },
  setupFetchingModels: false,
  settingsFetchingModels: false,
  settingsSavingApi: false,
  settingsSavingCharacters: false,
  settingsSavingUsername: false,
  settingsSavingPassword: false,
  confirmResolver: null,
  jobsPollTimer: null,
};

class ApiRequestError extends Error {
  constructor(status, message, data) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.data = data;
  }
}

/* --------------------------------------------------------------------------
   Small DOM and formatting helpers
   -------------------------------------------------------------------------- */

function h(tag, className = '', text = '') {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== '') el.textContent = text;
  return el;
}

function svgIcon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#icon-${name}`);
  svg.append(use);
  return svg;
}

function isTerminal(status) {
  return status === 'completed' || status === 'paused' || status === 'cancelled';
}

function scrollBehavior() {
  return REDUCED_MOTION ? 'auto' : 'smooth';
}

function snippet(text, max = 48) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max)}…`;
}

function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const options = {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  };
  if (date.getFullYear() !== now.getFullYear()) options.year = 'numeric';
  try {
    return new Intl.DateTimeFormat(getLocale(), options).format(date);
  } catch {
    return date.toLocaleString();
  }
}

function formatNumber(value) {
  const num = Number(value) || 0;
  return num.toLocaleString(getLocale());
}

function formatBytes(bytes) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / 1024 / 1024).toFixed(2)} MB`;
}

function firstCharacter(name) {
  const chars = Array.from(String(name || '').trim());
  return chars[0] || '·';
}

function cleanCharacterNameClient(value) {
  return String(value ?? '')
    .trim()
    .replace(/[ \t]+/g, ' ');
}

function checkCharacterName(value, label) {
  const name = cleanCharacterNameClient(value);
  if (!name) return { fieldMessage: t('请填写{label}。', { label }) };
  if (name.length > 32) return { fieldMessage: t('{label}最多 32 个字符。', { label }) };
  if (CONTROL_RE.test(name) || /[\r\n]/.test(name)) {
    return { fieldMessage: t('{label}不能包含换行或控制字符。', { label }) };
  }
  return { name };
}

function checkPasswordClient(password, label = t('密码')) {
  if (typeof password !== 'string' || password.length < 8) return t('{label}至少需要 8 个字符。', { label });
  if (password.length > 128) return t('{label}最多 128 个字符。', { label });
  return null;
}

function checkModelClient(value) {
  const model = String(value ?? '').trim();
  if (!model) return t('请填写模型名称。');
  if (model.length > 128) return t('模型名称最多 128 个字符。');
  if (CONTROL_RE.test(model)) return t('模型名称包含非法控制字符。');
  return null;
}

function checkApiKeyClient(value, required = true) {
  const key = String(value ?? '').trim();
  if (!key) return required ? t('请填写 API Key。') : null;
  if (key.length > 4096) return t('API Key 过长（最多 4096 个字符）。');
  if (CONTROL_RE.test(key)) return t('API Key 包含非法控制字符。');
  return null;
}

/** Mirror of the server-side endpoint normalizer. Returns null when invalid. */
function resolveEndpointClient(format, rawEndpoint) {
  if (format !== 'openai' && format !== 'anthropic') return null;
  if (typeof rawEndpoint !== 'string') return null;
  const input = rawEndpoint.trim();
  if (!input || input.length > 2048) return null;
  if (CONTROL_RE.test(input) || /[\r\n]/.test(input)) return null;
  let url;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  url.hash = '';
  let pathname = url.pathname.replace(/\/+$/, '');
  if (format === 'openai') {
    if (/\/chat\/completions$/i.test(pathname)) {
      // full endpoint
    } else if (/\/completions$/i.test(pathname)) {
      return null;
    } else if (!pathname) {
      pathname = '/v1/chat/completions';
    } else if (/\/v1$/i.test(pathname)) {
      pathname += '/chat/completions';
    } else {
      pathname += '/chat/completions';
    }
  } else if (/\/messages$/i.test(pathname)) {
    // full endpoint
  } else if (!pathname) {
    pathname = '/v1/messages';
  } else if (/\/v1$/i.test(pathname)) {
    pathname += '/messages';
  } else {
    pathname += '/v1/messages';
  }
  url.pathname = pathname;
  return url.toString();
}

function chooseModelFromList(format, models) {
  const preferred = (MODEL_PREFERENCES[format] || []).find((id) => models.includes(id));
  if (preferred) return preferred;
  let candidates = models.filter(
    (id) => !/(embed|whisper|tts|dall-e|moderation|image|audio|realtime|transcribe)/i.test(id),
  );
  if (candidates.length === 0) candidates = [...models];
  if (format === 'openai') {
    const withoutClaude = candidates.filter((id) => !/^claude/i.test(id));
    if (withoutClaude.length > 0) candidates = withoutClaude;
  } else {
    const claudeOnly = candidates.filter((id) => /^claude/i.test(id));
    if (claudeOnly.length > 0) candidates = claudeOnly;
  }
  return candidates[0] || models[0];
}

/** When the user flips API format, move a full endpoint to the other format's path. */
function convertEndpointForFormat(rawEndpoint, fromFormat, toFormat) {
  if (fromFormat === toFormat) return rawEndpoint;
  const raw = String(rawEndpoint ?? '').trim();
  if (!raw) return raw;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return raw;
  if (url.username || url.password) return raw;
  url.hash = '';
  let pathname = url.pathname.replace(/\/+$/, '');
  let recognized = false;
  if (fromFormat === 'openai' && /\/chat\/completions$/i.test(pathname)) {
    pathname = pathname.replace(/\/chat\/completions$/i, '');
    recognized = true;
  } else if (fromFormat === 'anthropic' && /\/messages$/i.test(pathname)) {
    pathname = pathname.replace(/\/messages$/i, '');
    recognized = true;
  }
  if (!recognized) return raw;
  url.pathname = pathname || '/';
  return resolveEndpointClient(toFormat, url.toString()) || raw;
}

function setHintStatus(el, message, kind = '') {
  if (!el) return;
  el.textContent = message;
  el.classList.remove('is-error', 'is-success');
  if (kind === 'error') el.classList.add('is-error');
  if (kind === 'success') el.classList.add('is-success');
}

function markInvalid(field) {
  if (!field) return;
  field.classList.add('is-invalid');
  field.setAttribute('aria-invalid', 'true');
}

function clearInvalid(field) {
  if (!field) return;
  field.classList.remove('is-invalid');
  field.removeAttribute('aria-invalid');
}

function hideError(el) {
  if (!el) return;
  el.hidden = true;
  el.textContent = '';
}

function showFormError(errorEl, message, field = null, { focus = true } = {}) {
  if (errorEl) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }
  if (field) {
    markInvalid(field);
    if (focus) {
      field.focus({ preventScroll: true });
      field.scrollIntoView({ block: 'center', behavior: scrollBehavior() });
    }
  }
}

function storeUsername(username) {
  try {
    window.localStorage.setItem(USERNAME_KEY, username);
  } catch {
    // private mode / storage disabled
  }
}

function readStoredUsername() {
  try {
    return window.localStorage.getItem(USERNAME_KEY) || '';
  } catch {
    return '';
  }
}

function clearToasts() {
  const region = $('toast-region');
  if (region) region.replaceChildren();
}

function setLoginStatus(message) {
  const status = $('login-status');
  if (status) status.textContent = message;
}

function toast(message, kind = 'info', duration = 4600) {
  const region = $('toast-region');
  if (!region) return;
  while (region.children.length >= 4) region.firstElementChild?.remove();
  const el = h('div', `toast is-${kind}`, message);
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  region.append(el);
  const remove = () => {
    if (!el.isConnected) return;
    el.classList.add('is-leaving');
    window.setTimeout(() => el.remove(), 230);
  };
  const timer = window.setTimeout(remove, duration);
  el.addEventListener('click', () => {
    window.clearTimeout(timer);
    remove();
  });
}

/* --------------------------------------------------------------------------
   API and boot
   -------------------------------------------------------------------------- */

async function apiRequest(
  path,
  { method = 'GET', body, skipAuthRedirect = false, timeoutMs = 0, errorLocale = null } = {},
) {
  const controller = new AbortController();
  let timer = null;
  if (timeoutMs > 0) timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  let text;
  try {
    response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      signal: controller.signal,
    });
    text = await response.text();
  } catch (error) {
    if (timer) window.clearTimeout(timer);
    if (error?.name === 'AbortError') {
      throw new ApiRequestError(0, t('请求超时，请稍后重试。', {}, errorLocale), null);
    }
    throw new ApiRequestError(
      0,
      t('无法连接应用服务，请确认服务正在运行。', {}, errorLocale),
      null,
    );
  } finally {
    if (timer) window.clearTimeout(timer);
  }

  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!response.ok) {
    const message = data?.error
      ? translateServerText(data.error, errorLocale)
      : t('请求失败（HTTP {status}）。', { status: response.status }, errorLocale);
    if (response.status === 401 && !skipAuthRedirect) handleSessionExpired();
    throw new ApiRequestError(response.status, message, data);
  }
  return data ?? {};
}

function setActiveView(id) {
  for (const view of ['view-setup', 'view-login', 'view-app']) {
    const el = $(view);
    if (el) el.hidden = view !== id;
  }
  state.view = id;
  const login = id === 'view-login';
  document.body.classList.toggle('login-mode', login);
  document.documentElement.lang = login ? 'en' : getLocale();
  document.documentElement.dir = login ? 'ltr' : getDirection();
  document.title = login ? 'Login' : t('角色扮演工作室');
  const boot = $('boot-screen');
  if (boot) boot.hidden = true;
  window.scrollTo(0, 0);
}

function showBootScreen(message = t('正在拉开帷幕…')) {
  const boot = $('boot-screen');
  boot.hidden = false;
  $('boot-message').textContent = message;
  $('boot-retry').hidden = true;
  const loader = boot.querySelector('.boot-loader');
  if (loader) loader.hidden = false;
  $('view-setup').hidden = true;
  $('view-login').hidden = true;
  $('view-app').hidden = true;
  state.view = 'boot';
}

function showBootError(message) {
  const boot = $('boot-screen');
  boot.hidden = false;
  $('boot-message').textContent = message;
  $('boot-retry').hidden = false;
  const loader = boot.querySelector('.boot-loader');
  if (loader) loader.hidden = true;
}

async function boot() {
  showBootScreen();
  try {
    const data = await apiRequest('/api/bootstrap', { skipAuthRedirect: true });
    if (data.authenticated && data.settings) {
      state.session = data.user;
      state.settings = data.settings;
      await enterApp();
    } else if (!data.initialized) {
      state.session = null;
      state.settings = null;
      showSetupView();
    } else {
      state.session = null;
      state.settings = null;
      showLoginView();
    }
  } catch (error) {
    showBootError(t('暂时无法连接服务：{message}', { message: error.message }));
  }
}

function showSetupView() {
  setActiveView('view-setup');
  state.setupStep = 1;
  state.setupFormat = $('setup-format').value || 'openai';
  $('setup-model').value = DEFAULT_MODELS[state.setupFormat] || '';
  hideError($('setup-error'));
  clearSetupInvalid();
  syncSetupEndpointUI();
  updateSetupStepUI();
  for (const role of ['A', 'B']) renderPickedFiles('setup', role);
  window.setTimeout(() => {
    $('setup-username')?.focus({ preventScroll: true });
  }, 80);
}

function showLoginView() {
  setActiveView('view-login');
  clearToasts();
  setLoginStatus('');
  clearInvalid($('login-username'));
  clearInvalid($('login-password'));
  $('login-password').value = '';
  const saved = readStoredUsername();
  if (saved) $('login-username').value = saved;
  window.setTimeout(() => {
    const target = saved ? $('login-password') : $('login-username');
    target?.focus({ preventScroll: true });
  }, 80);
}

function handleSessionExpired() {
  if (state.view === 'view-login') return;
  closeEventSource();
  stopJobsPolling();
  closeOpenDialogs();
  state.session = null;
  state.settings = null;
  state.jobs = [];
  state.currentJob = null;
  state.currentJobId = null;
  state.loadingJobId = null;
  state.lastSeq = 0;
  state.creatingJob = false;
  showLoginView();
  setLoginStatus(t('登录已过期，请重新登录。', {}, 'en'));
}

async function enterApp() {
  closeEventSource();
  stopJobsPolling();
  if (state.session?.username) storeUsername(state.session.username);
  state.jobs = [];
  state.currentJob = null;
  state.currentJobId = null;
  state.loadingJobId = null;
  state.lastSeq = 0;
  state.connectionNote = null;
  state.creatingJob = false;
  setActiveView('view-app');
  $('rounds').value = String(1000);
  $('scenario').value = '';
  $('scenario-count').textContent = `0 / ${MAX_SCENARIO_CHARS}`;
  $('temperature').value = '0.9';
  $('max-tokens').value = '800';
  renderContextWindowOptions();
  setContextWindowValue(String(CONTEXT_WINDOW_DEFAULT));
  $('memory-summary').checked = true;
  hideError($('start-error'));
  clearInvalid($('rounds'));
  clearInvalid($('scenario'));
  clearInvalid($('temperature'));
  clearInvalid($('max-tokens'));
  clearInvalid($('context-preset'));
  clearInvalid($('context-window'));
  $('activity-line').replaceChildren();
  $('messages').replaceChildren();
  $('scene-text').textContent = '';
  $('jump-bottom').hidden = true;
  showStageSection('empty');
  renderAccount();
  renderSettingsSummary();
  showStageSection('empty');
  renderHistory();
  updateStartAvailability();
  startJobsPolling();
  await refreshJobs({ autoOpen: true });
}

function renderAccount() {
  const name = state.session?.username || state.settings?.username || '';
  $('user-name').textContent = name;
  $('user-avatar').textContent = firstCharacter(name).toUpperCase();
}

function renderSettingsSummary() {
  if (!state.settings) return;
  const api = state.settings.api;
  $('api-summary').textContent = `${FORMAT_LABELS[api.format] || api.format} · ${api.model}`;
  $('api-summary').title = api.resolvedEndpoint || api.endpoint;
}

function startJobsPolling() {
  stopJobsPolling();
  state.jobsPollTimer = window.setInterval(() => {
    if (!state.session || document.hidden) return;
    // While a background job runs and the user is reading another script,
    // refresh the list so progress/completion and the start button stay in sync.
    if (state.jobs.some((job) => job.status === 'running') && state.currentJob?.status !== 'running') {
      refreshJobsSilently();
    }
  }, 4000);
}

function stopJobsPolling() {
  if (state.jobsPollTimer) {
    window.clearInterval(state.jobsPollTimer);
    state.jobsPollTimer = null;
  }
}

/* --------------------------------------------------------------------------
   Setup wizard
   -------------------------------------------------------------------------- */

function clearSetupInvalid() {
  document.querySelectorAll('#setup-form .is-invalid').forEach((el) => clearInvalid(el));
  document.querySelectorAll('#setup-form [aria-invalid="true"]').forEach((el) => el.removeAttribute('aria-invalid'));
}

function syncSetupEndpointUI() {
  const format = $('setup-format').value;
  const endpointInput = $('setup-endpoint');
  const hint = $('setup-endpoint-hint');
  const preview = $('setup-endpoint-preview');
  if (hint) hint.textContent = '';
  const resolved = resolveEndpointClient(format, endpointInput.value);
  if (resolved) {
    preview.textContent = t('最终请求地址：{url}', { url: resolved });
    preview.hidden = false;
  } else {
    preview.textContent = '';
    preview.hidden = true;
  }
}

function handleSetupFormatChange() {
  const select = $('setup-format');
  const next = select.value;
  const prev = state.setupFormat;
  const endpointInput = $('setup-endpoint');
  const converted = convertEndpointForFormat(endpointInput.value, prev, next);
  if (converted !== endpointInput.value) endpointInput.value = converted;
  const modelInput = $('setup-model');
  const current = modelInput.value.trim();
  if (!current || current === DEFAULT_MODELS[prev] || current === DEFAULT_MODELS[next]) {
    modelInput.value = DEFAULT_MODELS[next] || '';
  }
  state.setupFormat = next;
  state.modelFetchSeq.setup += 1;
  $('setup-model-list').replaceChildren();
  setHintStatus($('setup-models-status'), '');
  syncSetupEndpointUI();
}

function handleSetupEndpointChange() {
  state.modelFetchSeq.setup += 1;
  $('setup-model-list').replaceChildren();
  const status = $('setup-models-status');
  if (status) {
    status.classList.remove('is-error', 'is-success');
    status.textContent = '';
  }
  syncSetupEndpointUI();
}

function showSetupError(message, field = null) {
  showFormError($('setup-error'), message, field, { focus: Boolean(field) });
  if (field) toast(message, 'error', 5200);
}

function validateSetupStep(step, { focus = true } = {}) {
  clearSetupInvalid();
  hideError($('setup-error'));

  if (step === 1) {
    const username = $('setup-username').value.trim();
    if (!USERNAME_RE.test(username)) {
      const message = t('用户名需为 2–24 位的字母、数字、中文、下划线、短横线或点号。');
      if (focus) showSetupError(message, $('setup-username'));
      return false;
    }
    const password = $('setup-password').value;
    const passwordError = checkPasswordClient(password);
    if (passwordError) {
      if (focus) showSetupError(passwordError, $('setup-password'));
      return false;
    }
    if ($('setup-password2').value !== password) {
      if (focus) showSetupError(t('两次输入的密码不一致。'), $('setup-password2'));
      return false;
    }
    const format = $('setup-format').value;
    if (format !== 'openai' && format !== 'anthropic') {
      if (focus) showSetupError(t('请选择 API 兼容格式。'), $('setup-format'));
      return false;
    }
    const modelError = checkModelClient($('setup-model').value);
    if (modelError) {
      if (focus) showSetupError(modelError, $('setup-model'));
      return false;
    }
    const rawEndpoint = $('setup-endpoint').value.trim();
    const resolved = resolveEndpointClient(format, rawEndpoint);
    if (!resolved) {
      let message = t('请填写合法的 API 端点（以 http:// 或 https:// 开头，且不要包含用户名或密码）。');
      if (format === 'openai') {
        try {
          const parsed = new URL(rawEndpoint);
          if (
            /\/completions$/i.test(parsed.pathname.replace(/\/+$/, '')) &&
            !/\/chat\/completions$/i.test(parsed.pathname.replace(/\/+$/, ''))
          ) {
            message = t(
              'OpenAI Chat Completions 格式需要 Chat Completions 端点（/chat/completions）；请填写基础地址或完整的 /chat/completions 地址。',
            );
          }
        } catch {
          // keep generic message
        }
      }
      if (focus) showSetupError(message, $('setup-endpoint'));
      return false;
    }
    const keyRaw = $('setup-apikey').value;
    const keyError = checkApiKeyClient(keyRaw, true);
    if (keyError) {
      if (focus) showSetupError(keyError, $('setup-apikey'));
      return false;
    }
    return true;
  }

  if (step === 2 || step === 3) {
    const role = step === 2 ? 'A' : 'B';
    const nameResult = checkCharacterName(
      $(`setup-name-${role}`).value,
      t('角色 {role} 的角色名', { role }),
    );
    if (nameResult.fieldMessage) {
      if (focus) showSetupError(nameResult.fieldMessage, $(`setup-name-${role}`));
      return false;
    }
    const files = state.setupFiles[role];
    if (!files || files.length === 0) {
      if (focus) {
        showSetupError(
          t('角色 {role} 至少需要上传 1 份设定文件。', { role }),
          $(`setup-zone-${role}`),
        );
      }
      return false;
    }
    if (files.length > MAX_FILES) {
      if (focus) {
        showSetupError(
          t('角色 {role} 最多上传 {max} 份设定文件。', { role, max: MAX_FILES }),
          $(`setup-zone-${role}`),
        );
      }
      return false;
    }
    if (role === 'B') {
      const nameA = cleanCharacterNameClient($('setup-name-A').value).toLocaleLowerCase();
      const nameB = nameResult.name.toLocaleLowerCase();
      if (nameA && nameA === nameB) {
        if (focus) {
          showSetupError(t('两个角色的名字不能相同，请为它们取不同的名字。'), $('setup-name-B'));
        }
        return false;
      }
    }
    return true;
  }
  return true;
}

function updateSetupStepUI() {
  const step = state.setupStep;
  document.querySelectorAll('#setup-form .form-step').forEach((section) => {
    section.hidden = Number(section.dataset.step) !== step;
  });
  const steps = $('setup-steps').children;
  for (const item of steps) {
    const number = Number(item.dataset.step);
    item.classList.toggle('is-current', number === step);
    item.classList.toggle('is-done', number < step);
    if (number === step) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  }
  $('setup-prev').disabled = step === 1;
  $('setup-next').hidden = step === 4;
  $('setup-submit').hidden = step !== 4;
  if (step === 4) renderSetupReview();
}

function handleSetupPrev() {
  if (state.setupSubmitting) return;
  if (state.setupStep > 1) {
    state.setupStep -= 1;
    clearSetupInvalid();
    hideError($('setup-error'));
    updateSetupStepUI();
    const top = $('setup-form').getBoundingClientRect().top + window.scrollY - 24;
    window.scrollTo({ top: Math.max(0, top), behavior: scrollBehavior() });
  }
}

function handleSetupNext() {
  if (state.setupSubmitting) return;
  if (state.setupStep >= 4) return;
  if (!validateSetupStep(state.setupStep)) return;
  state.setupStep += 1;
  updateSetupStepUI();
  const top = $('setup-form').getBoundingClientRect().top + window.scrollY - 24;
  window.scrollTo({ top: Math.max(0, top), behavior: scrollBehavior() });
}

function cardText(tag, className, text) {
  return h(tag, className, text);
}

function renderSetupReview() {
  const container = $('setup-review');
  container.replaceChildren();
  const format = $('setup-format').value;
  const rawEndpoint = $('setup-endpoint').value.trim();
  const resolved = resolveEndpointClient(format, rawEndpoint) || rawEndpoint;
  const model = $('setup-model').value.trim() || t('（未填写）');
  const username = $('setup-username').value.trim() || t('（未填写）');
  const nameA = cleanCharacterNameClient($('setup-name-A').value) || t('（未命名）');
  const nameB = cleanCharacterNameClient($('setup-name-B').value) || t('（未命名）');

  const addCard = (label, value, meta = '', options = {}) => {
    const card = h('div', `review-card${options.wide ? ' review-card--wide' : ''}`);
    card.append(cardText('span', 'review-card__label', label));
    card.append(cardText('div', 'review-card__value', value));
    if (meta) card.append(cardText('div', `review-card__meta${options.mono ? ' mono' : ''}`, meta));
    if (options.chips?.length) {
      const chips = h('div', 'review-role-files');
      for (const chip of options.chips) chips.append(cardText('span', 'review-chip', chip));
      card.append(chips);
    }
    container.append(card);
  };

  addCard(t('账号'), username, t('密码已设置（至少 8 位）'));
  addCard(t('接口格式'), FORMAT_LABELS[format] || format, t('模型：{model}', { model }));
  addCard(t('API 端点'), resolved, t('API Key 已填写并隐藏保存'), { wide: true, mono: true });

  for (const role of ['A', 'B']) {
    const files = state.setupFiles[role];
    const chars = files.reduce((sum, file) => sum + file.chars, 0);
    addCard(
      t('角色 {role}', { role }),
      role === 'A' ? nameA : nameB,
      t('{count} 份设定文件 · 共 {chars} 字', { count: files.length, chars: formatNumber(chars) }),
      { chips: files.map((file) => file.name) },
    );
  }
}

async function fetchSetupModels() {
  if (state.setupFetchingModels) return;
  const button = $('setup-fetch-models');
  const status = $('setup-models-status');
  const format = $('setup-format').value;
  const endpointRaw = $('setup-endpoint').value.trim();
  const apiKeyRaw = $('setup-apikey').value;

  if (!resolveEndpointClient(format, endpointRaw)) {
    setHintStatus(status, t('请先填写合法的 API 端点，再读取模型列表。'), 'error');
    $('setup-endpoint').focus();
    return;
  }
  const keyError = checkApiKeyClient(apiKeyRaw, true);
  if (keyError) {
    setHintStatus(status, keyError, 'error');
    $('setup-apikey').focus();
    return;
  }

  state.setupFetchingModels = true;
  state.modelFetchSeq.setup += 1;
  const seq = state.modelFetchSeq.setup;
  button.disabled = true;
  button.textContent = t('读取中…');
  setHintStatus(status, t('正在向接口读取模型列表…'));
  try {
    const data = await apiRequest('/api/models', {
      method: 'POST',
      skipAuthRedirect: true,
      body: { format, endpoint: endpointRaw, apiKey: apiKeyRaw.trim() },
      timeoutMs: 40_000,
    });
    if (seq !== state.modelFetchSeq.setup) return;
    const models = Array.isArray(data.models) ? data.models : [];
    if (models.length === 0) {
      setHintStatus(status, t('接口没有返回任何模型，请手动填写模型名称。'), 'error');
      return;
    }
    const datalist = $('setup-model-list');
    datalist.replaceChildren();
    for (const model of models) {
      const option = document.createElement('option');
      option.value = model;
      datalist.append(option);
    }
    const input = $('setup-model');
    const current = input.value.trim();
    if (!current || current === DEFAULT_MODELS.openai || current === DEFAULT_MODELS.anthropic) {
      const preferred = chooseModelFromList(format, models);
      if (preferred) input.value = preferred;
    }
    setHintStatus(
      status,
      t('已读取 {count} 个模型，当前选择「{model}」。也可在输入框中下拉选择。', {
        count: models.length,
        model: input.value || preferred || '',
      }),
      'success',
    );
  } catch (error) {
    if (seq === state.modelFetchSeq.setup) {
      setHintStatus(status, t('读取模型失败：{message}', { message: error.message }), 'error');
    }
  } finally {
    state.setupFetchingModels = false;
    button.disabled = false;
    button.textContent = t('获取模型');
  }
}

function collectSetupPayload() {
  return {
    username: $('setup-username').value.trim(),
    password: $('setup-password').value,
    api: {
      format: $('setup-format').value,
      endpoint: $('setup-endpoint').value.trim(),
      apiKey: $('setup-apikey').value.trim(),
      model: $('setup-model').value.trim(),
    },
    characters: ['A', 'B'].map((role) => ({
      id: role,
      name: cleanCharacterNameClient($(`setup-name-${role}`).value),
      files: state.setupFiles[role].map((file) => ({ name: file.name, content: file.content })),
    })),
  };
}

async function handleSetupSubmit(event) {
  event?.preventDefault?.();
  if (state.setupSubmitting) return;
  if (state.setupStep !== 4) {
    handleSetupNext();
    return;
  }
  for (const step of [1, 2, 3]) {
    if (!validateSetupStep(step, { focus: false })) {
      state.setupStep = step;
      updateSetupStepUI();
      validateSetupStep(step);
      return;
    }
  }
  clearSetupInvalid();
  hideError($('setup-error'));

  const payload = collectSetupPayload();
  const button = $('setup-submit');
  state.setupSubmitting = true;
  button.disabled = true;
  $('setup-submit-label').textContent = t('正在初始化…');
  try {
    const data = await apiRequest('/api/setup', {
      method: 'POST',
      body: payload,
      skipAuthRedirect: true,
      timeoutMs: 60_000,
    });
    state.session = data.user;
    state.settings = data.settings;
    storeUsername(data.user.username);
    // Do not keep secrets/passwords in the DOM after setup succeeds.
    $('setup-password').value = '';
    $('setup-password2').value = '';
    $('setup-apikey').value = '';
    state.setupFiles.A.splice(0);
    state.setupFiles.B.splice(0);
    toast(t('初始化完成。'), 'success');
    await enterApp();
  } catch (error) {
    showSetupError(error.message, null);
    if (error.status === 409 && error.data?.initialized) {
      toast(t('应用已经初始化完成，请登录。'), 'info');
    }
  } finally {
    state.setupSubmitting = false;
    button.disabled = false;
    $('setup-submit-label').textContent = t('完成初始化');
  }
}

/* --------------------------------------------------------------------------
   File pickers (shared by setup wizard and settings dialog)
   -------------------------------------------------------------------------- */

function deriveCharacterName(fileName) {
  const base = String(fileName || '')
    .replace(/\.(md|txt)$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return base.slice(0, 32);
}

function renderPickedFiles(prefix, role) {
  const store = prefix === 'setup' ? state.setupFiles : state.settingsFiles;
  const items = store[role];
  const list = $(`${prefix}-file-list-${role}`);
  const count = $(`${prefix}-file-count-${role}`);
  const chars = $(`${prefix}-file-chars-${role}`);
  if (!list || !count || !chars) return;
  list.replaceChildren();
  let totalChars = 0;
  for (const item of items) totalChars += item.chars;
  count.textContent = `${items.length} / ${MAX_FILES}`;
  chars.textContent = t('{count} 字', { count: formatNumber(totalChars) });
  items.forEach((file, index) => {
    const li = h('li', 'file-item');
    const ext = /\.txt$/i.test(file.name) ? 'TXT' : 'MD';
    li.append(h('span', 'file-type', ext));
    const info = h('span', 'file-info');
    info.append(h('strong', '', file.name));
    info.append(
      h('small', '', t('{size} · {chars} 字', { size: formatBytes(file.size), chars: formatNumber(file.chars) })),
    );
    li.append(info);
    const remove = h('button', 'file-remove');
    remove.type = 'button';
    remove.dataset.index = String(index);
    remove.setAttribute('aria-label', t('移除文件 {name}', { name: file.name }));
    remove.title = t('移除');
    remove.append(svgIcon('x'));
    li.append(remove);
    list.append(li);
  });
}

function updateSettingsReplaceNote(role) {
  const note = $(`settings-replace-note-${role}`);
  if (!note) return;
  const pending = state.settingsFiles[role].length;
  const current = state.settings?.characters?.find((c) => c.id === role)?.files?.length ?? 0;
  if (pending > 0) {
    note.textContent = t('将整体替换当前 {current} 份设定文件为这 {pending} 份新文件。', {
      current,
      pending,
    });
    note.classList.add('is-error');
  } else {
    note.textContent = t('未选择新文件，保存时保留当前 {current} 份设定。', { current });
    note.classList.remove('is-error');
  }
}

function afterPickedFilesChange(prefix, role) {
  renderPickedFiles(prefix, role);
  if (prefix === 'settings') {
    hideError($('settings-characters-error'));
    updateSettingsReplaceNote(role);
  } else {
    hideError($('setup-error'));
  }
}

function bindFilePicker({ prefix, role, store, nameInputId }) {
  const zone = $(`${prefix}-zone-${role}`);
  const input = $(`${prefix}-files-${role}`);
  const list = $(`${prefix}-file-list-${role}`);
  const error = $(`${prefix}-file-error-${role}`);
  const nameInput = nameInputId ? $(nameInputId) : null;
  if (!zone || !input || !list || !error) return;
  let busy = false;

  const showError = (message) => {
    error.textContent = message;
    error.hidden = false;
    markInvalid(zone);
  };
  const clearError = () => {
    error.textContent = '';
    error.hidden = true;
    clearInvalid(zone);
  };

  const addFiles = async (fileList) => {
    if (busy) return;
    const picked = Array.from(fileList || []);
    if (picked.length === 0) {
      input.value = '';
      return;
    }
    const items = store[role];
    busy = true;
    clearError();
    try {
      if (items.length + picked.length > MAX_FILES) {
        throw new Error(
          t('每个角色最多上传 {max} 份设定文件；当前已有 {current} 份，请先移除一些再选择。', {
            max: MAX_FILES,
            current: items.length,
          }),
        );
      }
      const existingNames = new Set(items.map((item) => item.name.toLocaleLowerCase()));
      for (const file of picked) {
        if (!/\.(md|txt)$/i.test(file.name)) {
          throw new Error(t('「{name}」格式不支持，仅支持 .md 和 .txt 文件。', { name: file.name }));
        }
        if (file.name.length > 255) throw new Error(t('设定文件名过长（最多 255 个字符）。'));
        if (CONTROL_RE.test(file.name)) throw new Error(t('设定文件名包含非法控制字符。'));
        const lower = file.name.toLocaleLowerCase();
        if (existingNames.has(lower)) {
          throw new Error(
            t('已存在同名文件「{name}」，请先移除旧文件或改名后再上传。', { name: file.name }),
          );
        }
        existingNames.add(lower);
      }
      if (items.length + picked.length > MAX_FILES) {
        throw new Error(t('每个角色最多上传 {max} 份设定文件。', { max: MAX_FILES }));
      }
      const added = [];
      for (const file of picked) {
        let content;
        try {
          content = await file.text();
        } catch {
          throw new Error(t('无法读取文件「{name}」，请确认它是文本文件。', { name: file.name }));
        }
        content = content.replace(/\r\n?/g, '\n').trim();
        if (!content) throw new Error(t('设定文件「{name}」内容为空。', { name: file.name }));
        if (content.length > MAX_FILE_CHARS) {
          throw new Error(
            t('设定文件「{name}」过大，单个文件最多 {max} 个字符。', {
              name: file.name,
              max: formatNumber(MAX_FILE_CHARS),
            }),
          );
        }
        if (content.includes('\u0000')) {
          throw new Error(
            t('设定文件「{name}」似乎包含二进制内容，无法作为文本读取。', { name: file.name }),
          );
        }
        added.push({
          name: file.name,
          size: new TextEncoder().encode(content).length,
          chars: content.length,
          content,
        });
      }
      if (items.length + added.length > MAX_FILES) {
        throw new Error(t('每个角色最多上传 {max} 份设定文件。', { max: MAX_FILES }));
      }
      items.push(...added);
      if (nameInput && !nameInput.value.trim()) {
        const derived = deriveCharacterName(added[0]?.name);
        if (derived) {
          nameInput.value = derived;
          clearInvalid(nameInput);
        }
      }
      clearError();
      afterPickedFilesChange(prefix, role);
    } catch (err) {
      showError(err.message || t('读取文件失败。'));
    } finally {
      busy = false;
      input.value = '';
    }
  };

  zone.addEventListener('click', () => input.click());
  zone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      input.click();
    }
  });
  input.addEventListener('change', () => addFiles(input.files));
  zone.addEventListener('dragenter', (event) => {
    event.preventDefault();
    zone.classList.add('is-dragover');
  });
  zone.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    zone.classList.add('is-dragover');
  });
  zone.addEventListener('dragleave', (event) => {
    if (!zone.contains(event.relatedTarget)) zone.classList.remove('is-dragover');
  });
  zone.addEventListener('dragend', () => zone.classList.remove('is-dragover'));
  zone.addEventListener('drop', (event) => {
    event.preventDefault();
    zone.classList.remove('is-dragover');
    addFiles(event.dataTransfer?.files);
  });
  list.addEventListener('click', (event) => {
    const button = event.target.closest('.file-remove');
    if (!button) return;
    const index = Number(button.dataset.index);
    if (!Number.isInteger(index)) return;
    const items = store[role];
    if (index >= 0 && index < items.length) {
      items.splice(index, 1);
      clearError();
      afterPickedFilesChange(prefix, role);
    }
  });
}

/* --------------------------------------------------------------------------
   Login and logout
   -------------------------------------------------------------------------- */

async function handleLoginSubmit(event) {
  event.preventDefault();
  if (state.loginBusy) return;
  clearInvalid($('login-username'));
  clearInvalid($('login-password'));
  setLoginStatus('');
  const username = $('login-username').value.trim();
  const password = $('login-password').value;
  if (!username) {
    markInvalid($('login-username'));
    $('login-username').focus({ preventScroll: true });
    setLoginStatus(t('请填写用户名。', {}, 'en'));
    return;
  }
  if (!password) {
    markInvalid($('login-password'));
    $('login-password').focus({ preventScroll: true });
    setLoginStatus(t('请填写密码。', {}, 'en'));
    return;
  }
  const remember = $('login-remember').checked;
  state.loginBusy = true;
  const button = $('login-submit');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    const data = await apiRequest('/api/login', {
      method: 'POST',
      body: { username, password, remember },
      skipAuthRedirect: true,
      timeoutMs: 30_000,
      errorLocale: 'en',
    });
    state.session = data.user;
    state.settings = data.settings;
    storeUsername(data.user.username);
    $('login-password').value = '';
    await enterApp();
    toast(t('欢迎回来，{name}。', { name: data.user.username }), 'success');
  } catch (error) {
    if (error.status === 401) {
      markInvalid($('login-username'));
      markInvalid($('login-password'));
      $('login-password').focus({ preventScroll: true });
    }
    setLoginStatus(error.message);
  } finally {
    state.loginBusy = false;
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}

async function handleLogout() {
  try {
    await apiRequest('/api/logout', { method: 'POST', skipAuthRedirect: true });
  } catch {
    // Even if the request fails, clear local state and show the login screen.
  }
  closeEventSource();
  stopJobsPolling();
  closeOpenDialogs();
  state.session = null;
  state.settings = null;
  state.jobs = [];
  state.currentJob = null;
  state.currentJobId = null;
  state.loadingJobId = null;
  state.lastSeq = 0;
  state.creatingJob = false;
  showLoginView();
}

/* --------------------------------------------------------------------------
   Job list, history, stage chrome
   -------------------------------------------------------------------------- */

async function refreshJobs({ autoOpen = false } = {}) {
  try {
    const data = await apiRequest('/api/jobs');
    if (!state.session) return;
    state.jobs = Array.isArray(data.jobs) ? data.jobs : [];
    renderHistory();
    updateStartAvailability();
    if (autoOpen) {
      const running = state.jobs.find((job) => job.status === 'running');
      if (running) {
        openJob(running.id);
      } else if (state.jobs.length > 0) {
        openJob(state.jobs[0].id);
      } else {
        clearStage();
      }
    }
  } catch (error) {
    if (!state.session) return;
    toast(t('读取对话列表失败：{message}', { message: error.message }), 'error');
  }
}

async function refreshJobsSilently() {
  if (!state.session) return;
  try {
    const data = await apiRequest('/api/jobs');
    if (!state.session) return;
    state.jobs = Array.isArray(data.jobs) ? data.jobs : [];
    renderHistory();
    updateStartAvailability();
  } catch {
    // Silent refresh; auth errors are handled by apiRequest.
  }
}

function jobStatusMeta(job) {
  const statusLabel = t(STATUS_LABELS[job.status] || job.status);
  if (job.status === 'running') {
    return t('{status} · 共 {rounds} 轮', { status: statusLabel, rounds: job.rounds });
  }
  return t('{status} · {completed}/{rounds} 轮', {
    status: statusLabel,
    completed: job.roundsCompleted,
    rounds: job.rounds,
  });
}

function renderHistory() {
  const list = $('history-list');
  if (!list) return;
  list.replaceChildren();
  const count = state.jobs.length;
  $('history-count').textContent = String(count);
  $('history-empty').hidden = count > 0;
  list.hidden = count === 0;
  for (const job of state.jobs) {
    const li = h('li', 'history-item');
    if (job.id === state.currentJobId) li.classList.add('is-active');
    const open = h('button', 'history-open');
    open.type = 'button';
    open.dataset.jobId = job.id;
    open.setAttribute(
      'aria-label',
      t('打开对话：{scene}，{status}，{completed}/{rounds} 轮', {
        scene: snippet(job.scenario, 30) || t('无场景'),
        status: t(STATUS_LABELS[job.status] || job.status),
        completed: job.roundsCompleted,
        rounds: job.rounds,
      }),
    );
    open.append(h('span', `history-dot history-dot--${job.status}`));
    const body = h('span', 'history-body');
    body.append(h('span', 'history-title', snippet(job.scenario) || t('（无场景）')));
    body.append(h('span', 'history-meta', `${formatDate(job.updatedAt)} · ${jobStatusMeta(job)}`));
    open.append(body);
    li.append(open);
    if (job.status !== 'running') {
      const remove = h('button', 'history-delete');
      remove.type = 'button';
      remove.dataset.jobId = job.id;
      remove.title = t('删除这场对话');
      remove.setAttribute(
        'aria-label',
        t('删除对话：{scene}', { scene: snippet(job.scenario, 30) || t('无场景') }),
      );
      remove.append(svgIcon('trash'));
      li.append(remove);
    }
    list.append(li);
  }
}

function clearStage() {
  closeEventSource();
  state.currentJob = null;
  state.currentJobId = null;
  state.loadingJobId = null;
  state.lastSeq = 0;
  state.connectionNote = null;
  state.stickToBottom = true;
  $('jump-bottom').hidden = true;
  $('messages').replaceChildren();
  $('activity-line').replaceChildren();
  showStageSection('empty');
  renderHistory();
  updateStartAvailability();
}

function showStageSection(which) {
  $('stage-empty').hidden = which !== 'empty';
  $('stage-loading').hidden = which !== 'loading';
  $('stage-job').hidden = which !== 'job';
}

function updateStartAvailability() {
  const running = state.jobs.find((job) => job.status === 'running');
  const busy = state.creatingJob;
  const disabled = busy || Boolean(running);
  const button = $('start-btn');
  if (!button) return;
  button.disabled = disabled;
  $('start-btn-label').textContent = busy ? t('正在创建…') : t('开始对话');
  const hint = $('start-hint');
  if (busy) {
    hint.textContent = t('正在创建新的对话…');
  } else if (running) {
    const names = (running.characters || []).map((c) => c.name).join(' × ') || t('两个角色');
    hint.textContent =
      running.id === state.currentJobId
        ? t('「{names}」正在对话中，结束或停止后可开启新场。', { names })
        : t('另一场「{names}」正在对话中，结束后可开启新场。', { names });
  } else if (state.settings?.characters?.length >= 2) {
    hint.textContent = t('将由「{first}」先开口，与「{second}」对戏。', {
      first: state.settings.characters[0].name,
      second: state.settings.characters[1].name,
    });
  } else {
    hint.textContent = '';
  }
}

/* --------------------------------------------------------------------------
   Dialogue form and starting jobs
   -------------------------------------------------------------------------- */

function showStartError(message, field = null) {
  showFormError($('start-error'), message, field, { focus: Boolean(field) });
}

function contextWindowLabel(value) {
  const labels = new Map([
    [4096, '4K'],
    [8192, '8K'],
    [16384, '16K'],
    [32768, '32K'],
    [65536, '64K'],
    [131072, '128K'],
    [200000, '200K'],
    [262144, '256K'],
    [1048576, '1M'],
  ]);
  const numeric = Number(value);
  return labels.get(numeric) ?? formatNumber(numeric);
}

function renderContextWindowOptions() {
  const select = $('context-preset');
  if (!select) return;
  const current = select.value;
  const options = CONTEXT_PRESETS.map((value) => {
    const option = document.createElement('option');
    option.value = String(value);
    option.textContent = `${contextWindowLabel(value)} tokens`;
    return option;
  });
  const custom = document.createElement('option');
  custom.value = 'custom';
  custom.textContent = t('自定义…');
  options.push(custom);
  select.replaceChildren(...options);
  if (Array.from(select.options).some((option) => option.value === current)) {
    select.value = current;
  }
}

function setContextWindowValue(value) {
  const select = $('context-preset');
  const customWrap = $('context-custom-wrap');
  const customInput = $('context-window');
  if (!select || !customWrap || !customInput) return;
  const numeric = Number(value);
  const isPreset = CONTEXT_PRESETS.includes(numeric);
  select.value = isPreset ? String(numeric) : 'custom';
  customInput.value = Number.isFinite(numeric)
    ? String(numeric)
    : String(CONTEXT_WINDOW_DEFAULT);
  customWrap.hidden = isPreset;
}

function handleContextPresetChange() {
  const select = $('context-preset');
  if (!select) return;
  const isCustom = select.value === 'custom';
  $('context-custom-wrap').hidden = !isCustom;
  clearInvalid(select);
  clearInvalid($('context-window'));
  hideError($('start-error'));
  if (!isCustom) $('context-window').value = select.value;
  if (isCustom) $('context-window').focus();
}

function readDialogueForm() {
  clearInvalid($('rounds'));
  clearInvalid($('scenario'));
  clearInvalid($('temperature'));
  clearInvalid($('max-tokens'));
  clearInvalid($('context-preset'));
  clearInvalid($('context-window'));
  hideError($('start-error'));

  const roundsRaw = $('rounds').value.trim();
  const rounds = Number(roundsRaw);
  if (!roundsRaw || !Number.isInteger(rounds) || rounds < MIN_ROUNDS || rounds > MAX_ROUNDS) {
    const message = t('对话轮数需为 {min} 到 {max} 之间的整数。', {
      min: MIN_ROUNDS,
      max: MAX_ROUNDS_TEXT,
    });
    showStartError(message, $('rounds'));
    return null;
  }
  const scenario = $('scenario').value.replace(/\r\n?/g, '\n').trim();
  if (!scenario) {
    showStartError(t('请填写场景与开场设定。'), $('scenario'));
    return null;
  }
  if (scenario.length > MAX_SCENARIO_CHARS) {
    showStartError(t('场景最多 {max} 个字符。', { max: formatNumber(MAX_SCENARIO_CHARS) }), $('scenario'));
    return null;
  }

  const temperature = Number($('temperature').value);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    showStartError(t('创意度需在 0 到 2 之间。'), $('temperature'));
    return null;
  }
  const maxTokens = Number($('max-tokens').value);
  if (!Number.isInteger(maxTokens) || maxTokens < 64 || maxTokens > 8192) {
    showStartError(t('单条回复上限需为 64 到 8192 之间的整数。'), $('max-tokens'));
    return null;
  }
  const contextPreset = $('context-preset').value;
  const contextField = contextPreset === 'custom' ? $('context-window') : $('context-preset');
  const contextWindow = contextPreset === 'custom'
    ? Number($('context-window').value)
    : Number(contextPreset);
  if (
    !Number.isInteger(contextWindow) ||
    contextWindow < CONTEXT_WINDOW_MIN ||
    contextWindow > CONTEXT_WINDOW_MAX
  ) {
    showStartError(t('上下文窗口需为 1024 到 2000000 之间的整数。'), contextField);
    return null;
  }
  const inputBudget = Math.max(
    0,
    Math.min(
      Math.floor(contextWindow * CONTEXT_BUDGET_RATIO),
      contextWindow - maxTokens - CONTEXT_SAFETY_TOKENS,
    ),
  );
  if (inputBudget < MIN_INPUT_BUDGET_TOKENS) {
    showStartError(
      t('上下文窗口过小，无法为回复留出空间；请增大上下文窗口或降低单条回复上限。'),
      contextField,
    );
    return null;
  }

  return {
    rounds,
    scenario,
    advanced: {
      temperature: Math.round(temperature * 100) / 100,
      maxTokens,
      contextWindow,
      memory: $('memory-summary').checked,
    },
  };
}

async function handleStartDialogue() {
  if (state.creatingJob) return;
  const input = readDialogueForm();
  if (!input) return;
  state.creatingJob = true;
  updateStartAvailability();
  try {
    const data = await apiRequest('/api/jobs', { method: 'POST', body: input });
    if (!state.session) return;
    $('scenario').value = '';
    $('scenario-count').textContent = `0 / ${MAX_SCENARIO_CHARS}`;
    hideError($('start-error'));
    await refreshJobs({ autoOpen: false });
    if (!state.jobs.some((job) => job.id === data.job.id)) {
      state.jobs.unshift(summaryFromJob(data.job));
      renderHistory();
      updateStartAvailability();
    }
    openJob(data.job.id);
  } catch (error) {
    if (error.status === 409 && error.data?.jobId) await refreshJobsSilently();
    if (state.session) showStartError(error.message, null);
  } finally {
    state.creatingJob = false;
    updateStartAvailability();
  }
}

/* --------------------------------------------------------------------------
   Stage, job events and message rendering
   -------------------------------------------------------------------------- */

function summaryFromJob(job) {
  return {
    id: job.id,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt ?? null,
    status: job.status,
    pauseReason: job.pauseReason ?? null,
    rounds: job.rounds,
    messagesCount: job.messagesCount,
    roundsCompleted: Math.floor(job.messages.length / 2),
    scenario: job.scenario,
    characters: job.characters.map((character) => ({ id: character.id, name: character.name })),
    api: { format: job.api.format, model: job.api.model },
    usage: { ...job.usage },
  };
}

function closeEventSource() {
  const es = state.eventSource;
  state.eventSource = null;
  if (es) {
    try {
      es.close();
    } catch {
      // ignore
    }
  }
}

function openJob(id) {
  if (!id) return;
  closeEventSource();
  state.currentJob = null;
  state.currentJobId = id;
  state.loadingJobId = id;
  state.lastSeq = 0;
  state.connectionNote = null;
  state.stickToBottom = true;
  showStageSection('loading');
  renderHistory();

  const es = new EventSource(`/api/jobs/${encodeURIComponent(id)}/events`);
  state.eventSource = es;
  let fallbackStarted = false;

  const fallback = async () => {
    if (fallbackStarted || state.eventSource !== es) return;
    fallbackStarted = true;
    try {
      const data = await apiRequest(`/api/jobs/${encodeURIComponent(id)}`);
      if (state.eventSource !== es) return;
      const job = data.job;
      if (job.status === 'running') {
        openJob(id);
        return;
      }
      closeEventSource();
      applySnapshot(job);
      refreshJobsSilently();
    } catch (error) {
      if (state.eventSource !== es) return;
      closeEventSource();
      state.loadingJobId = null;
      state.currentJob = null;
      state.currentJobId = null;
      showStageSection('empty');
      if (state.session) {
        toast(t('无法打开这场对话：{message}', { message: error.message }), 'error');
        refreshJobsSilently();
      }
    }
  };

  es.addEventListener('snapshot', (event) => {
    if (state.eventSource !== es) return;
    let job;
    try {
      job = JSON.parse(event.data);
    } catch {
      return;
    }
    applySnapshot(job);
    if (isTerminal(job.status)) {
      closeEventSource();
      refreshJobsSilently();
    }
  });

  es.addEventListener('message', (event) => {
    if (state.eventSource !== es) return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!state.currentJob || state.currentJob.id !== id) return;
    handleLiveMessage(message);
  });

  es.addEventListener('status', (event) => {
    if (state.eventSource !== es) return;
    let status;
    try {
      status = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!state.currentJob || state.currentJob.id !== id) return;
    applyStatusUpdate(status);
    if (isTerminal(status.status)) {
      closeEventSource();
      refreshJobsSilently();
    }
  });

  es.onerror = () => {
    if (state.eventSource !== es) return;
    if (es.readyState === EventSource.CLOSED) {
      fallback();
    } else if (state.currentJob?.id === id && state.currentJob.status === 'running') {
      state.connectionNote = t('连接中断，正在重连…');
      renderActivity(state.currentJob);
    }
  };
}

function applySnapshot(job) {
  const transcript = $('transcript');
  const sameJob = Boolean(state.currentJob && state.currentJob.id === job.id);
  const wasNearBottom = state.stickToBottom;
  const previousTop = transcript.scrollTop;

  state.currentJob = job;
  state.currentJobId = job.id;
  state.loadingJobId = null;
  state.connectionNote = null;
  state.lastSeq = job.messages.length > 0 ? job.messages[job.messages.length - 1].seq : 0;

  renderJobChrome(job);
  const fragment = document.createDocumentFragment();
  for (const message of job.messages) fragment.append(buildMessageElement(message, false));
  $('messages').replaceChildren(fragment);
  showStageSection('job');
  $('jump-bottom').hidden = true;

  if (!sameJob || wasNearBottom) {
    transcript.scrollTop = transcript.scrollHeight;
    state.stickToBottom = true;
  } else {
    transcript.scrollTop = previousTop;
    state.stickToBottom = false;
    updateJumpButton();
  }
  renderHistory();
  updateStartAvailability();
}

function renderJobChrome(job) {
  $('job-date').textContent = formatDate(job.createdAt);
  const [first, second] = job.characters;
  $('job-title').textContent = `${first?.name || t('角色 A')} × ${second?.name || t('角色 B')}`;
  const fileCount = job.characters.reduce((sum, character) => sum + (character.files?.length || 0), 0);
  $('job-meta').textContent = t(
    '{format} · {model} · 共 {rounds} 轮 · 角色设定 {count} 份',
    {
      format: FORMAT_LABELS[job.api.format] || job.api.format,
      model: job.api.model,
      rounds: formatNumber(job.rounds),
      count: fileCount,
    },
  );
  $('scene-text').textContent = job.scenario;
  for (const format of ['md', 'txt', 'json']) {
    const link = $(`export-${format}`);
    if (link) link.href = `/api/jobs/${encodeURIComponent(job.id)}/export?format=${format}`;
  }
  updateJobStateUI(job);
}

function updateJobStateUI(job) {
  const pill = $('job-status');
  pill.dataset.status = job.status;
  $('stage-job').dataset.status = job.status;
  $('job-status-text').textContent = t(STATUS_LABELS[job.status] || job.status);
  updateProgress(job);
  updateStageButtons(job);
  renderActivity(job);
}

function updateProgress(job) {
  const total = Math.max(1, job.rounds * 2);
  const done = job.messages.length;
  const completedRounds = Math.floor(done / 2);
  const percent = Math.max(0, Math.min(100, (done / total) * 100));
  $('progress-fill').style.width = `${percent}%`;
  const bar = $('progress-bar');
  bar.setAttribute('aria-valuenow', String(Math.round(percent)));
  bar.setAttribute(
    'aria-valuetext',
    t('已完成 {completed} / {rounds} 轮', { completed: completedRounds, rounds: job.rounds }),
  );
  $('progress-label').textContent = t('已完成 {completed} / {rounds} 轮', {
    completed: completedRounds,
    rounds: formatNumber(job.rounds),
  });
}

function updateStageButtons(job) {
  const running = job?.status === 'running';
  $('stop-btn').hidden = !running;
  const remaining = job ? Math.max(0, job.rounds * 2 - job.messages.length) : 0;
  const resumable = Boolean(
    job && (job.status === 'paused' || job.status === 'cancelled') && remaining > 0,
  );
  $('resume-btn').hidden = !resumable;

  if (running) {
    const stopping = state.stoppingJobId === job.id;
    $('stop-btn').disabled = stopping;
    $('stop-btn-label').textContent = stopping ? t('正在停止…') : t('停止生成');
  } else {
    $('stop-btn').disabled = false;
    $('stop-btn-label').textContent = t('停止生成');
  }

  if (resumable) {
    const resuming = state.resumingJobId === job.id;
    $('resume-btn').disabled = resuming;
    $('resume-btn-label').textContent = resuming ? t('正在继续…') : t('继续生成');
  } else {
    $('resume-btn').disabled = false;
    $('resume-btn-label').textContent = t('继续生成');
  }
}

function renderActivity(job) {
  const el = $('activity-line');
  el.replaceChildren();
  el.className = 'activity-line';
  el.removeAttribute('title');
  if (!job) return;
  const addText = (text) => el.append(h('span', '', text));

  if (state.connectionNote && job.status === 'running') {
    el.classList.add('is-reconnecting');
    el.append(svgIcon('warning'));
    addText(state.connectionNote);
    return;
  }

  if (job.status === 'running') {
    const spinner = h('span', 'spinner');
    spinner.setAttribute('aria-hidden', 'true');
    el.append(spinner);
    addText(translateServerText(job.activity || t('正在准备下一句…')));
    return;
  }

  if (job.status === 'paused') {
    el.classList.add('is-paused');
    el.append(svgIcon('warning'));
    const detail = String(job.pauseReason || '').trim().replace(/[。\s]+$/, '');
    const detailText = detail ? translateServerText(detail) : '';
    let message = detailText ? t('已暂停：{detail}。', { detail: detailText }) : t('生成已暂停。');
    if (!detail.includes('继续生成')) message += t('点击「继续生成」可从断点接着写。');
    addText(message);
    return;
  }

  if (job.status === 'cancelled') {
    el.append(svgIcon('stop'));
    const remaining = Math.max(0, job.rounds * 2 - job.messages.length);
    addText(
      remaining > 0
        ? t('已停止生成，还有 {remaining} 条发言待完成。点击「继续生成」可从断点接着写。', {
            remaining: formatNumber(remaining),
          })
        : t('已停止生成。'),
    );
    return;
  }

  if (job.status === 'completed') {
    el.classList.add('is-complete');
    el.append(svgIcon('check'));
    const inputTokens = Number(job.usage?.inputTokens) || 0;
    const outputTokens = Number(job.usage?.outputTokens) || 0;
    const totalTokens = inputTokens + outputTokens;
    const parts = [
      t('已完成全部 {rounds} 轮', { rounds: formatNumber(job.rounds) }),
      t('{count} 条发言', { count: formatNumber(job.messages.length) }),
    ];
    if (job.usage?.calls) {
      parts.push(t('API 调用 {count} 次', { count: formatNumber(job.usage.calls) }));
    }
    if (totalTokens > 0) parts.push(`tokens ${formatNumber(totalTokens)}`);
    addText(parts.join(' · '));
    if (totalTokens > 0) {
      el.title = t('输入 {input} tokens，输出 {output} tokens', {
        input: formatNumber(inputTokens),
        output: formatNumber(outputTokens),
      });
    }
  }
}

function buildMessageElement(message, animate) {
  const article = h('article', `message message--${message.speaker}${animate ? ' is-new' : ''}`);
  article.dataset.seq = String(message.seq);
  const avatar = h('div', 'avatar', firstCharacter(message.name));
  avatar.setAttribute('aria-hidden', 'true');
  const body = h('div', 'message-body');
  const head = h('header', 'message-head');
  head.append(h('span', 'speaker-name', message.name));
  head.append(h('span', 'round-tag', t('第 {round} 轮', { round: message.round })));
  const card = h('div', 'message-card');
  card.append(h('p', 'message-text', message.content));
  body.append(head, card);
  article.append(avatar, body);
  return article;
}

function handleLiveMessage(message) {
  const job = state.currentJob;
  if (!job || typeof message?.seq !== 'number') return;
  if (message.seq <= state.lastSeq) return;
  if (message.seq !== state.lastSeq + 1) {
    resyncCurrentJob();
    return;
  }
  job.messages.push(message);
  state.lastSeq = message.seq;
  const stick = state.stickToBottom;
  $('messages').append(buildMessageElement(message, true));
  updateProgress(job);
  if (stick) scrollToBottom(false);
  else updateJumpButton();
}

function applyStatusUpdate(status) {
  const job = state.currentJob;
  if (!job || job.id !== status.id) return;
  const missingMessages =
    Number.isInteger(status.messagesCount) && status.messagesCount > job.messages.length;
  job.status = status.status;
  job.pauseReason = status.pauseReason ?? null;
  job.activity = status.activity ?? null;
  if (status.updatedAt) job.updatedAt = status.updatedAt;
  job.finishedAt = status.finishedAt ?? null;
  if (status.usage) job.usage = { ...status.usage };
  if (Number.isFinite(status.memoryThrough) && job.memory) {
    job.memory.through = status.memoryThrough;
  }
  updateJobStateUI(job);
  if (missingMessages) resyncCurrentJob();
}

async function resyncCurrentJob() {
  const id = state.currentJobId;
  if (!id || state.resyncingJobId === id) return;
  state.resyncingJobId = id;
  try {
    const data = await apiRequest(`/api/jobs/${encodeURIComponent(id)}`);
    if (state.currentJobId !== id || !state.session) return;
    if (!state.currentJob || state.currentJob.id !== id) return;
    applySnapshot(data.job);
    if (isTerminal(data.job.status)) {
      closeEventSource();
      refreshJobsSilently();
    }
  } catch {
    // The stream may still recover on its own; avoid interrupting the UI here.
  } finally {
    if (state.resyncingJobId === id) state.resyncingJobId = null;
  }
}

function isNearBottom() {
  const el = $('transcript');
  return el.scrollHeight - el.scrollTop - el.clientHeight < 100;
}

function updateJumpButton() {
  $('jump-bottom').hidden = !state.currentJob || isNearBottom();
}

function handleTranscriptScroll() {
  const near = isNearBottom();
  state.stickToBottom = near;
  $('jump-bottom').hidden = !state.currentJob || near;
}

function scrollToBottom(smooth) {
  const el = $('transcript');
  el.scrollTo({ top: el.scrollHeight, behavior: smooth ? scrollBehavior() : 'auto' });
  state.stickToBottom = true;
  $('jump-bottom').hidden = true;
}

async function handleStopJob() {
  const job = state.currentJob;
  if (!job || job.status !== 'running' || state.stoppingJobId === job.id) return;
  state.stoppingJobId = job.id;
  updateStageButtons(job);
  try {
    const data = await apiRequest(`/api/jobs/${encodeURIComponent(job.id)}/cancel`, {
      method: 'POST',
      timeoutMs: 8000,
    });
    if (
      state.currentJob &&
      state.currentJob.id === job.id &&
      state.currentJob.status === 'running' &&
      data.job &&
      isTerminal(data.job.status)
    ) {
      closeEventSource();
      applySnapshot(data.job);
      refreshJobsSilently();
    }
  } catch (error) {
    if (state.session) {
      toast(t('停止失败：{message}', { message: error.message }), 'error');
      refreshJobsSilently();
    }
  } finally {
    if (state.stoppingJobId === job.id) state.stoppingJobId = null;
    if (state.currentJob && state.currentJob.id === job.id) updateStageButtons(state.currentJob);
  }
}

async function handleResumeJob() {
  const job = state.currentJob;
  if (!job || !['paused', 'cancelled'].includes(job.status) || state.resumingJobId === job.id) return;
  state.resumingJobId = job.id;
  updateStageButtons(job);
  try {
    await apiRequest(`/api/jobs/${encodeURIComponent(job.id)}/resume`, {
      method: 'POST',
      timeoutMs: 20_000,
    });
    if (!state.session) return;
    await refreshJobsSilently();
    openJob(job.id);
  } catch (error) {
    if (state.session) {
      toast(t('继续生成失败：{message}', { message: error.message }), 'error');
      refreshJobsSilently();
    }
  } finally {
    if (state.resumingJobId === job.id) state.resumingJobId = null;
    if (state.currentJob && state.currentJob.id === job.id) updateStageButtons(state.currentJob);
  }
}

function syncModalClass() {
  document.body.classList.toggle('modal-open', Boolean(document.querySelector('dialog[open]')));
}

function closeOpenDialogs() {
  const settings = $('settings-dialog');
  if (settings?.open) {
    try {
      settings.close();
    } catch {
      // ignore
    }
    resetSettingsDialogState();
  }
  const confirm = $('confirm-dialog');
  if (confirm?.open) {
    try {
      confirm.close();
    } catch {
      // ignore
    }
  }
  syncModalClass();
}

function settleConfirm(result) {
  const resolve = state.confirmResolver;
  state.confirmResolver = null;
  const dialog = $('confirm-dialog');
  if (dialog.open) dialog.close();
  syncModalClass();
  if (resolve) resolve(result);
}

function askConfirm({ title, message, confirmLabel = t('删除') }) {
  return new Promise((resolve) => {
    const dialog = $('confirm-dialog');
    if (dialog.open) settleConfirm(false);
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('confirm-ok').textContent = confirmLabel;
    state.confirmResolver = resolve;
    dialog.showModal();
    syncModalClass();
  });
}

async function handleDeleteJob(id) {
  const job = state.jobs.find((item) => item.id === id);
  if (!job) return;
  if (job.status === 'running') {
    toast(t('进行中的对话需要先停止，再删除。'), 'info');
    return;
  }
  const confirmed = await askConfirm({
    title: t('删除这场对话？'),
    message: t(
      '「{scene}」的 {count} 条发言记录与长期记忆将被永久删除，无法恢复。',
      {
        scene: snippet(job.scenario, 56) || t('无场景'),
        count: formatNumber(job.messagesCount || 0),
      },
    ),
    confirmLabel: t('删除'),
  });
  if (!confirmed) return;
  try {
    await apiRequest(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const wasCurrent = state.currentJobId === id || state.loadingJobId === id;
    if (wasCurrent) {
      closeEventSource();
      state.currentJob = null;
      state.currentJobId = null;
      state.loadingJobId = null;
      state.lastSeq = 0;
      state.connectionNote = null;
      showStageSection('empty');
      $('messages').replaceChildren();
      $('activity-line').replaceChildren();
    }
    try {
      const data = await apiRequest('/api/jobs');
      state.jobs = Array.isArray(data.jobs) ? data.jobs : [];
    } catch {
      state.jobs = state.jobs.filter((item) => item.id !== id);
    }
    if (!state.session) return;
    renderHistory();
    updateStartAvailability();
    if (wasCurrent) {
      const next = state.jobs.find((item) => item.status === 'running') || state.jobs[0];
      if (next) openJob(next.id);
      else clearStage();
    }
    toast(t('对话已删除。'), 'success');
  } catch (error) {
    if (state.session) {
      toast(t('删除失败：{message}', { message: error.message }), 'error');
      refreshJobsSilently();
    }
  }
}

/* --------------------------------------------------------------------------
   Settings dialog
   -------------------------------------------------------------------------- */

function renderSettingsCurrentFiles(role) {
  const list = $(`settings-current-files-${role}`);
  if (!list) return;
  list.replaceChildren();
  const character = state.settings?.characters?.find((c) => c.id === role);
  const files = character?.files || [];
  if (files.length === 0) {
    list.append(h('li', 'current-file-item', t('（暂无设定文件）')));
    return;
  }
  for (const file of files) {
    const item = h('li', 'current-file-item');
    item.append(h('span', 'file-type', /\.txt$/i.test(file.name) ? 'TXT' : 'MD'));
    const name = h('span', 'current-file-name', file.name);
    name.title = file.name;
    item.append(name);
    item.append(
      h(
        'span',
        'current-file-meta',
        t('{size} · {chars} 字', { size: formatBytes(file.size), chars: formatNumber(file.chars) }),
      ),
    );
    list.append(item);
  }
}

function closeSettingsDialog() {
  const dialog = $('settings-dialog');
  if (dialog.open) dialog.close();
  resetSettingsDialogState();
  syncModalClass();
}

function clearSettingsInvalid() {
  document.querySelectorAll('#settings-dialog .is-invalid').forEach((el) => clearInvalid(el));
  document
    .querySelectorAll('#settings-dialog [aria-invalid="true"]')
    .forEach((el) => el.removeAttribute('aria-invalid'));
}

/** Remove typed secrets and pending uploads from the dialog's DOM/memory. */
function resetSettingsDialogState() {
  for (const id of [
    'settings-apikey',
    'settings-new-username',
    'settings-username-password',
    'settings-current-password',
    'settings-new-password',
    'settings-confirm-password',
  ]) {
    const field = $(id);
    if (field) field.value = '';
  }
  const keyInput = $('settings-apikey');
  if (keyInput) keyInput.type = 'password';
  const revealButton = document.querySelector('#settings-dialog [data-reveal-target="settings-apikey"]');
  if (revealButton) {
    revealButton.textContent = t('显示');
    revealButton.setAttribute('aria-label', t('显示 API Key'));
  }
  for (const role of ['A', 'B']) {
    state.settingsFiles[role].splice(0);
    renderPickedFiles('settings', role);
    hideError($(`settings-file-error-${role}`));
    const fileInput = $(`settings-files-${role}`);
    if (fileInput) fileInput.value = '';
  }
  state.modelFetchSeq.settings += 1;
  $('settings-model-list')?.replaceChildren();
  hideError($('settings-api-error'));
  hideError($('settings-characters-error'));
  hideError($('settings-username-error'));
  hideError($('settings-password-error'));
  clearSettingsInvalid();
  document
    .querySelectorAll('#settings-dialog .dropzone.is-dragover')
    .forEach((el) => el.classList.remove('is-dragover'));
}

function switchSettingsTab(tab, { focusTab = false } = {}) {
  if (!['api', 'characters', 'account'].includes(tab)) tab = 'api';
  const tabs = [...document.querySelectorAll('.settings-tab')];
  for (const button of tabs) {
    const active = button.dataset.tab === tab;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
    button.tabIndex = active ? 0 : -1;
    if (active && focusTab) button.focus();
  }
  for (const panel of document.querySelectorAll('.settings-panel')) {
    panel.hidden = panel.dataset.panel !== tab;
  }
  state.settingsTab = tab;
  const body = $('settings-dialog')?.querySelector('.modal-body');
  if (body) body.scrollTop = 0;
}

function syncSettingsEndpointUI() {
  const format = $('settings-format').value;
  const endpointInput = $('settings-endpoint');
  const hint = $('settings-endpoint-hint');
  const preview = $('settings-endpoint-preview');
  if (hint) hint.textContent = '';
  const resolved = resolveEndpointClient(format, endpointInput.value);
  if (resolved) {
    preview.textContent = t('最终请求地址：{url}', { url: resolved });
    preview.hidden = false;
  } else {
    preview.textContent = '';
    preview.hidden = true;
  }
}

function openSettingsDialog(tab = 'api') {
  if (!state.settings) return;
  resetSettingsDialogState();
  const settings = state.settings;
  $('settings-format').value = settings.api.format;
  state.settingsFormat = settings.api.format;
  $('settings-endpoint').value = settings.api.endpoint;
  $('settings-model').value = settings.api.model;
  $('settings-apikey').value = '';
  setHintStatus($('settings-models-status'), '');
  syncSettingsEndpointUI();

  for (const role of ['A', 'B']) {
    const character = settings.characters.find((c) => c.id === role);
    $(`settings-name-${role}`).value = character?.name || '';
    renderSettingsCurrentFiles(role);
    renderPickedFiles('settings', role);
    hideError($(`settings-file-error-${role}`));
    updateSettingsReplaceNote(role);
  }
  $('settings-username').textContent = settings.username;
  $('settings-new-username').value = settings.username;

  switchSettingsTab(tab);
  const dialog = $('settings-dialog');
  if (!dialog.open) dialog.showModal();
  syncModalClass();
  window.requestAnimationFrame(() => {
    if (tab === 'characters') $('settings-name-A')?.focus();
    else if (tab === 'account') $('settings-current-password')?.focus();
    else $('settings-format')?.focus();
  });
}

function handleSettingsApiFormEdit(event) {
  const target = event.target;
  if (target?.matches?.('input, select, textarea')) clearInvalid(target);
  hideError($('settings-api-error'));
}

function handleSettingsFormatChange() {
  const select = $('settings-format');
  const next = select.value;
  const prev = state.settingsFormat;
  const endpointInput = $('settings-endpoint');
  const converted = convertEndpointForFormat(endpointInput.value, prev, next);
  if (converted !== endpointInput.value) endpointInput.value = converted;
  state.settingsFormat = next;
  state.modelFetchSeq.settings += 1;
  $('settings-model-list').replaceChildren();
  setHintStatus($('settings-models-status'), '');
  syncSettingsEndpointUI();
}

function handleSettingsEndpointChange() {
  state.modelFetchSeq.settings += 1;
  $('settings-model-list').replaceChildren();
  setHintStatus($('settings-models-status'), '');
  syncSettingsEndpointUI();
}

function validateSettingsApiForm() {
  const format = $('settings-format').value;
  if (format !== 'openai' && format !== 'anthropic') {
    return { error: t('请选择 API 兼容格式。'), field: $('settings-format') };
  }
  const endpoint = $('settings-endpoint').value.trim();
  if (!resolveEndpointClient(format, endpoint)) {
    return {
      error: t('请填写合法的 API 端点（以 http:// 或 https:// 开头，且不要包含用户名或密码）。'),
      field: $('settings-endpoint'),
    };
  }
  const modelError = checkModelClient($('settings-model').value);
  if (modelError) return { error: modelError, field: $('settings-model') };
  const apiKey = $('settings-apikey').value.trim();
  const keyError = checkApiKeyClient(apiKey, !state.settings?.api?.hasApiKey);
  if (keyError) return { error: keyError, field: $('settings-apikey') };
  return {
    format,
    endpoint,
    model: $('settings-model').value.trim(),
    apiKey,
  };
}

async function handleSettingsApiSubmit(event) {
  event.preventDefault();
  if (state.settingsSavingApi) return;
  clearSettingsInvalid();
  hideError($('settings-api-error'));
  const result = validateSettingsApiForm();
  if (result.error) {
    showFormError($('settings-api-error'), result.error, result.field);
    return;
  }
  state.settingsSavingApi = true;
  const button = $('settings-save-api');
  button.disabled = true;
  button.textContent = t('正在保存…');
  const body = { format: result.format, endpoint: result.endpoint, model: result.model };
  if (result.apiKey) body.apiKey = result.apiKey;
  try {
    const data = await apiRequest('/api/settings/api', { method: 'PUT', body });
    if (!state.session) return;
    state.settings = data.settings;
    renderSettingsSummary();
    updateStartAvailability();
    closeSettingsDialog();
    toast(t('接口设置已保存。'), 'success');
  } catch (error) {
    if (state.session) showFormError($('settings-api-error'), error.message, null);
  } finally {
    state.settingsSavingApi = false;
    button.disabled = false;
    button.textContent = t('保存接口设置');
  }
}

async function fetchSettingsModels() {
  if (state.settingsFetchingModels) return;
  const button = $('settings-fetch-models');
  const status = $('settings-models-status');
  const format = $('settings-format').value;
  const endpointRaw = $('settings-endpoint').value.trim();
  const apiKeyRaw = $('settings-apikey').value;

  if (!resolveEndpointClient(format, endpointRaw)) {
    setHintStatus(status, t('请先填写合法的 API 端点，再读取模型列表。'), 'error');
    $('settings-endpoint').focus();
    return;
  }
  const keyError = checkApiKeyClient(apiKeyRaw, false);
  if (keyError) {
    setHintStatus(status, keyError, 'error');
    $('settings-apikey').focus();
    return;
  }

  state.settingsFetchingModels = true;
  state.modelFetchSeq.settings += 1;
  const seq = state.modelFetchSeq.settings;
  button.disabled = true;
  button.textContent = t('读取中…');
  setHintStatus(status, t('正在向接口读取模型列表…'));
  try {
    const body = { format, endpoint: endpointRaw };
    if (apiKeyRaw.trim()) body.apiKey = apiKeyRaw.trim();
    const data = await apiRequest('/api/models', {
      method: 'POST',
      body,
      timeoutMs: 40_000,
    });
    if (seq !== state.modelFetchSeq.settings) return;
    const models = Array.isArray(data.models) ? data.models : [];
    if (models.length === 0) {
      setHintStatus(status, t('接口没有返回任何模型，请手动填写模型名称。'), 'error');
      return;
    }
    const datalist = $('settings-model-list');
    datalist.replaceChildren();
    for (const model of models) {
      const option = document.createElement('option');
      option.value = model;
      datalist.append(option);
    }
    const input = $('settings-model');
    const current = input.value.trim();
    if (!current || current === DEFAULT_MODELS.openai || current === DEFAULT_MODELS.anthropic) {
      const preferred = chooseModelFromList(format, models);
      if (preferred) input.value = preferred;
    }
    setHintStatus(
      status,
      t('已读取 {count} 个模型，当前选择「{model}」。可在输入框中下拉选择。', {
        count: models.length,
        model: input.value || '',
      }),
      'success',
    );
  } catch (error) {
    if (seq === state.modelFetchSeq.settings && state.session) {
      setHintStatus(status, t('读取模型失败：{message}', { message: error.message }), 'error');
    }
  } finally {
    state.settingsFetchingModels = false;
    button.disabled = false;
    button.textContent = t('获取模型');
  }
}

function validateSettingsCharactersForm() {
  const a = checkCharacterName(
    $('settings-name-A').value,
    t('角色 {role} 的角色名', { role: 'A' }),
  );
  if (a.fieldMessage) return { error: a.fieldMessage, field: $('settings-name-A') };
  const b = checkCharacterName(
    $('settings-name-B').value,
    t('角色 {role} 的角色名', { role: 'B' }),
  );
  if (b.fieldMessage) return { error: b.fieldMessage, field: $('settings-name-B') };
  if (a.name.toLocaleLowerCase() === b.name.toLocaleLowerCase()) {
    return {
      error: t('两个角色的名字不能相同，请为它们取不同的名字。'),
      field: $('settings-name-B'),
    };
  }
  return { characters: { A: a.name, B: b.name } };
}

async function handleSettingsCharactersSubmit(event) {
  event.preventDefault();
  if (state.settingsSavingCharacters) return;
  clearSettingsInvalid();
  hideError($('settings-characters-error'));
  const checked = validateSettingsCharactersForm();
  if (checked.error) {
    showFormError($('settings-characters-error'), checked.error, checked.field);
    return;
  }
  const characters = ['A', 'B'].map((role) => {
    const out = { id: role, name: checked.characters[role] };
    const pending = state.settingsFiles[role];
    if (pending.length > 0) {
      out.files = pending.map((file) => ({ name: file.name, content: file.content }));
    }
    return out;
  });
  state.settingsSavingCharacters = true;
  const button = $('settings-save-characters');
  button.disabled = true;
  button.textContent = t('正在保存…');
  try {
    const data = await apiRequest('/api/settings/characters', {
      method: 'PUT',
      body: { characters },
      timeoutMs: 60_000,
    });
    if (!state.session) return;
    state.settings = data.settings;
    renderSettingsSummary();
    updateStartAvailability();
    closeSettingsDialog();
    toast(t('角色设定已保存，将用于之后新建的对话。'), 'success');
  } catch (error) {
    if (state.session) showFormError($('settings-characters-error'), error.message, null);
  } finally {
    state.settingsSavingCharacters = false;
    button.disabled = false;
    button.textContent = t('保存角色设定');
  }
}

async function handleSettingsPasswordSubmit(event) {
  event.preventDefault();
  if (state.settingsSavingPassword) return;
  clearSettingsInvalid();
  hideError($('settings-password-error'));
  const current = $('settings-current-password').value;
  const next = $('settings-new-password').value;
  const confirm = $('settings-confirm-password').value;
  if (!current) {
    showFormError($('settings-password-error'), t('请填写当前密码。'), $('settings-current-password'));
    return;
  }
  const passwordError = checkPasswordClient(next, t('新密码'));
  if (passwordError) {
    showFormError($('settings-password-error'), passwordError, $('settings-new-password'));
    return;
  }
  if (next !== confirm) {
    showFormError(
      $('settings-password-error'),
      t('两次输入的新密码不一致。'),
      $('settings-confirm-password'),
    );
    return;
  }
  state.settingsSavingPassword = true;
  const button = $('settings-save-password');
  button.disabled = true;
  button.textContent = t('正在更新…');
  try {
    await apiRequest('/api/settings/password', {
      method: 'POST',
      body: { currentPassword: current, newPassword: next },
      timeoutMs: 30_000,
    });
    if (!state.session) return;
    closeSettingsDialog();
    toast(t('密码已更新，其他登录会话已失效。'), 'success');
  } catch (error) {
    if (state.session) {
      showFormError(
        $('settings-password-error'),
        error.message,
        error.status === 400 ? $('settings-current-password') : null,
      );
    }
  } finally {
    state.settingsSavingPassword = false;
    button.disabled = false;
    button.textContent = t('更新密码');
  }
}

function validateSettingsUsernameForm() {
  const username = $('settings-new-username').value.trim();
  if (!USERNAME_RE.test(username)) {
    return {
      error: t('用户名需为 2–24 位的字母、数字、中文、下划线、短横线或点号。'),
      field: $('settings-new-username'),
    };
  }
  if (username === state.settings?.username) {
    return { error: t('新用户名与当前用户名相同。'), field: $('settings-new-username') };
  }
  const currentPassword = $('settings-username-password').value;
  if (!currentPassword) {
    return { error: t('请填写当前密码。'), field: $('settings-username-password') };
  }
  return { username, currentPassword };
}

async function handleSettingsUsernameSubmit(event) {
  event.preventDefault();
  if (state.settingsSavingUsername) return;
  clearSettingsInvalid();
  hideError($('settings-username-error'));
  const checked = validateSettingsUsernameForm();
  if (checked.error) {
    showFormError($('settings-username-error'), checked.error, checked.field);
    return;
  }
  state.settingsSavingUsername = true;
  const button = $('settings-save-username');
  button.disabled = true;
  button.textContent = t('正在更新…');
  try {
    const data = await apiRequest('/api/settings/username', {
      method: 'PUT',
      body: { username: checked.username, currentPassword: checked.currentPassword },
      timeoutMs: 30_000,
    });
    if (!state.session) return;
    state.session = data.user;
    state.settings = data.settings;
    storeUsername(data.user.username);
    renderAccount();
    closeSettingsDialog();
    toast(t('用户名已更新，下次登录请使用新用户名。'), 'success');
  } catch (error) {
    if (state.session) {
      const field = error.status === 400 ? $('settings-username-password') : null;
      showFormError(
        $('settings-username-error'),
        error.message,
        field,
      );
    }
  } finally {
    state.settingsSavingUsername = false;
    button.disabled = false;
    button.textContent = t('更新用户名');
  }
}

function handleSettingsFormEdit(errorId) {
  return (event) => {
    const target = event.target;
    if (target?.matches?.('input, select, textarea')) clearInvalid(target);
    hideError($(errorId));
  };
}

/* --------------------------------------------------------------------------
   Event wiring
   -------------------------------------------------------------------------- */

function updateScenarioCount() {
  $('scenario-count').textContent = `${$('scenario').value.length} / ${MAX_SCENARIO_CHARS}`;
}

function bindStaticEvents() {
  // Show/hide password and API key inputs.
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-reveal-target]');
    if (!button) return;
    const target = $(button.dataset.revealTarget);
    if (!target) return;
    const show = target.type === 'password';
    target.type = show ? 'text' : 'password';
    button.textContent = show ? t('隐藏') : t('显示');
    button.setAttribute(
      'aria-label',
      show ? t('隐藏输入内容') : t('显示输入内容'),
    );
  });

  $('boot-retry').addEventListener('click', boot);

  // --- Setup ---
  $('setup-format').addEventListener('change', handleSetupFormatChange);
  $('setup-endpoint').addEventListener('input', handleSetupEndpointChange);
  $('setup-fetch-models').addEventListener('click', fetchSetupModels);
  $('setup-next').addEventListener('click', handleSetupNext);
  $('setup-prev').addEventListener('click', handleSetupPrev);
  $('setup-form').addEventListener('submit', (event) => {
    event.preventDefault();
    handleSetupSubmit(event);
  });
  const handleSetupFormEdit = (event) => {
    const target = event.target;
    if (target?.matches?.('input, select, textarea')) clearInvalid(target);
    hideError($('setup-error'));
  };
  $('setup-form').addEventListener('input', handleSetupFormEdit);
  $('setup-form').addEventListener('change', handleSetupFormEdit);

  // --- Login ---
  $('login-form').addEventListener('submit', handleLoginSubmit);
  const handleLoginFormEdit = (event) => {
    const target = event.target;
    if (target?.matches?.('input')) clearInvalid(target);
    setLoginStatus('');
  };
  $('login-form').addEventListener('input', handleLoginFormEdit);

  // --- App ---
  $('app-open-settings').addEventListener('click', () => openSettingsDialog('api'));
  $('edit-api-link').addEventListener('click', () => openSettingsDialog('api'));
  $('logout-btn').addEventListener('click', handleLogout);
  $('start-btn').addEventListener('click', handleStartDialogue);
  const newScene = document.querySelector('.new-scene');
  const handleDialogueFormEdit = (event) => {
    const target = event.target;
    if (!target?.matches?.('input, select, textarea')) return;
    clearInvalid(target);
    hideError($('start-error'));
    if (target.id === 'scenario') updateScenarioCount();
  };
  newScene.addEventListener('input', handleDialogueFormEdit);
  newScene.addEventListener('change', handleDialogueFormEdit);
  $('context-preset').addEventListener('change', handleContextPresetChange);

  $('history-list').addEventListener('click', (event) => {
    const remove = event.target.closest('.history-delete');
    if (remove) {
      event.preventDefault();
      event.stopPropagation();
      handleDeleteJob(remove.dataset.jobId);
      return;
    }
    const open = event.target.closest('.history-open');
    if (open?.dataset.jobId) openJob(open.dataset.jobId);
  });
  $('transcript').addEventListener('scroll', handleTranscriptScroll, { passive: true });
  $('jump-bottom').addEventListener('click', () => scrollToBottom(true));
  $('stop-btn').addEventListener('click', handleStopJob);
  $('resume-btn').addEventListener('click', handleResumeJob);
  window.addEventListener('beforeunload', () => closeEventSource());
  window.addEventListener('resize', () => {
    if (state.currentJob && state.stickToBottom) scrollToBottom(false);
  });

  // --- Settings dialog ---
  $('settings-close').addEventListener('click', closeSettingsDialog);
  $('settings-dialog').addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeSettingsDialog();
  });
  $('settings-dialog').addEventListener('close', () => {
    resetSettingsDialogState();
    syncModalClass();
  });
  const tabsContainer = document.querySelector('.settings-tabs');
  tabsContainer.addEventListener('click', (event) => {
    const tab = event.target.closest('.settings-tab');
    if (tab?.dataset.tab) switchSettingsTab(tab.dataset.tab);
  });
  tabsContainer.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...document.querySelectorAll('.settings-tab')];
    let index = tabs.findIndex((tab) => tab.dataset.tab === state.settingsTab);
    if (index < 0) index = 0;
    let next = index;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    event.preventDefault();
    switchSettingsTab(tabs[next].dataset.tab, { focusTab: true });
  });

  $('settings-format').addEventListener('change', handleSettingsFormatChange);
  $('settings-endpoint').addEventListener('input', handleSettingsEndpointChange);
  $('settings-fetch-models').addEventListener('click', fetchSettingsModels);
  $('settings-api-form').addEventListener('submit', handleSettingsApiSubmit);
  $('settings-api-form').addEventListener('input', handleSettingsApiFormEdit);
  $('settings-api-form').addEventListener('change', handleSettingsApiFormEdit);
  $('settings-characters-form').addEventListener('submit', handleSettingsCharactersSubmit);
  const handleCharactersFormEdit = handleSettingsFormEdit('settings-characters-error');
  $('settings-characters-form').addEventListener('input', handleCharactersFormEdit);
  $('settings-characters-form').addEventListener('change', handleCharactersFormEdit);
  $('settings-username-form').addEventListener('submit', handleSettingsUsernameSubmit);
  const handleUsernameFormEdit = handleSettingsFormEdit('settings-username-error');
  $('settings-username-form').addEventListener('input', handleUsernameFormEdit);
  $('settings-password-form').addEventListener('submit', handleSettingsPasswordSubmit);
  const handlePasswordFormEdit = handleSettingsFormEdit('settings-password-error');
  $('settings-password-form').addEventListener('input', handlePasswordFormEdit);

  // --- Confirm dialog ---
  $('confirm-ok').addEventListener('click', () => settleConfirm(true));
  $('confirm-cancel').addEventListener('click', () => settleConfirm(false));
  $('confirm-dialog').addEventListener('click', (event) => {
    if (event.target === event.currentTarget) settleConfirm(false);
  });
  $('confirm-dialog').addEventListener('close', () => {
    const resolve = state.confirmResolver;
    state.confirmResolver = null;
    if (resolve) resolve(false);
    syncModalClass();
  });

  // --- File pickers ---
  for (const role of ['A', 'B']) {
    bindFilePicker({
      prefix: 'setup',
      role,
      store: state.setupFiles,
      nameInputId: `setup-name-${role}`,
    });
    bindFilePicker({
      prefix: 'settings',
      role,
      store: state.settingsFiles,
      nameInputId: `settings-name-${role}`,
    });
  }
}

async function init() {
  await initI18n();
  bindStaticEvents();
  boot();
}

init();
