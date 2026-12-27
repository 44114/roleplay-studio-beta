/*
 * Browser-language i18n.
 *
 * Every UI string is written in Simplified Chinese in the DOM/source and acts
 * as its own key. A locale file maps that key to the translated text. Locale
 * files are static JSON so they can ship with the app without any build step.
 */

export const LOCALES = Object.freeze([
  { code: 'zh-CN', label: '简体中文', dir: 'ltr' },
  { code: 'zh-TW', label: '繁體中文', dir: 'ltr' },
  { code: 'en', label: 'English', dir: 'ltr' },
  { code: 'es', label: 'Español', dir: 'ltr' },
  { code: 'fr', label: 'Français', dir: 'ltr' },
  { code: 'de', label: 'Deutsch', dir: 'ltr' },
  { code: 'pt', label: 'Português', dir: 'ltr' },
  { code: 'ru', label: 'Русский', dir: 'ltr' },
  { code: 'ja', label: '日本語', dir: 'ltr' },
  { code: 'ko', label: '한국어', dir: 'ltr' },
  { code: 'ar', label: 'العربية', dir: 'rtl' },
  { code: 'hi', label: 'हिन्दी', dir: 'ltr' },
]);

const SUPPORTED = new Set(LOCALES.map((locale) => locale.code));
const dictionaries = new Map();
let activeLocale = 'en';
let activeDictionary = {};

function normalizeLocale(tag) {
  const raw = String(tag || '').trim().toLowerCase().replace(/_/g, '-');
  if (!raw) return null;
  if (raw === 'zh' || raw.startsWith('zh-')) {
    if (/(?:-tw|-hk|-mo|-hant)(?:-|$)/.test(raw)) return 'zh-TW';
    return 'zh-CN';
  }
  const base = raw.split('-')[0];
  const map = {
    en: 'en',
    es: 'es',
    fr: 'fr',
    de: 'de',
    pt: 'pt',
    ru: 'ru',
    ja: 'ja',
    ko: 'ko',
    ar: 'ar',
    hi: 'hi',
  };
  return map[base] || null;
}

/** Pick the first supported language from navigator.languages. */
export function detectLocale(languages = globalThis.navigator?.languages) {
  const list = Array.isArray(languages) && languages.length > 0
    ? languages
    : [globalThis.navigator?.language];
  for (const tag of list) {
    const locale = normalizeLocale(tag);
    if (locale && SUPPORTED.has(locale)) return locale;
  }
  return 'en';
}

async function loadDictionary(code) {
  if (dictionaries.has(code)) return dictionaries.get(code);
  try {
    const response = await fetch(`/locales/${code}.json`, { cache: 'no-cache' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    dictionaries.set(code, data && typeof data === 'object' ? data : {});
  } catch {
    dictionaries.set(code, {});
  }
  return dictionaries.get(code);
}

function lookup(source, locale) {
  if (locale) {
    if (locale === 'zh-CN') return source;
    const dict = dictionaries.get(locale);
    return dict?.[source] ?? (locale === 'en' ? source : dictionaries.get('en')?.[source] ?? source);
  }
  if (activeLocale === 'zh-CN') return source;
  return activeDictionary[source] ?? dictionaries.get('en')?.[source] ?? source;
}

export function t(source, params = {}, locale = null) {
  if (source === null || source === undefined) return '';
  let text = lookup(String(source), locale);
  for (const [key, value] of Object.entries(params || {})) {
    text = text.replaceAll(`{${key}}`, String(value));
  }
  return text;
}

function roleLabel(role, locale) {
  return t('角色 {role}', { role }, locale);
}

function roleNameLabel(role, locale) {
  return t('{label}的角色名', { label: roleLabel(role, locale) }, locale);
}

const SERVER_PATTERNS = [
  {
    pattern: /^登录失败次数过多，请在 (\d+) 秒后重试。$/,
    key: '登录失败次数过多，请在 {seconds} 秒后重试。',
    params: (match) => ({ seconds: match[1] }),
  },
  {
    pattern: /^角色 ([AB]) 至少需要上传 1 份设定文件。$/,
    key: '角色 {role} 至少需要上传 1 份设定文件。',
    params: (match) => ({ role: match[1] }),
  },
  {
    pattern: /^角色 ([AB]) 最多上传 (\d+) 份设定文件。$/,
    key: '角色 {role} 最多上传 {max} 份设定文件。',
    params: (match) => ({ role: match[1], max: match[2] }),
  },
  {
    pattern: /^(角色 [AB])的设定文件缺失。$/,
    key: '{characterLabel}的设定文件缺失。',
    params: (match, locale) => ({ characterLabel: roleLabel(match[1].slice(-1), locale) }),
  },
  {
    pattern: /^(角色 [AB])至少需要上传 (\d+) 份设定文件。$/,
    key: '{characterLabel}至少需要上传 {min} 份设定文件。',
    params: (match, locale) => ({
      characterLabel: roleLabel(match[1].slice(-1), locale),
      min: match[2],
    }),
  },
  {
    pattern: /^(角色 [AB])最多上传 (\d+) 份设定文件。$/,
    key: '{characterLabel}最多上传 {max} 份设定文件。',
    params: (match, locale) => ({
      characterLabel: roleLabel(match[1].slice(-1), locale),
      max: match[2],
    }),
  },
  {
    pattern: /^(角色 [AB])中存在同名设定文件「(.+)」。$/,
    key: '{characterLabel}中存在同名设定文件「{name}」。',
    params: (match, locale) => ({
      characterLabel: roleLabel(match[1].slice(-1), locale),
      name: match[2],
    }),
  },
  {
    pattern: /^请填写(角色 [AB])的角色名。$/,
    key: '请填写{label}。',
    params: (match, locale) => ({ label: roleNameLabel(match[1].slice(-1), locale) }),
  },
  {
    pattern: /^(角色 [AB])的角色名最多 32 个字符。$/,
    key: '{label}最多 32 个字符。',
    params: (match, locale) => ({ label: roleNameLabel(match[1].slice(-1), locale) }),
  },
  {
    pattern: /^(角色 [AB])的角色名不能包含换行或控制字符。$/,
    key: '{label}不能包含换行或控制字符。',
    params: (match, locale) => ({ label: roleNameLabel(match[1].slice(-1), locale) }),
  },
  {
    pattern: /^设定文件「(.+)」格式不支持，仅支持 \.md 和 \.txt 文件。$/,
    key: '设定文件「{name}」格式不支持，仅支持 .md 和 .txt 文件。',
    params: (match) => ({ name: match[1] }),
  },
  {
    pattern: /^设定文件「(.+)」的内容无效。$/,
    key: '设定文件「{name}」的内容无效。',
    params: (match) => ({ name: match[1] }),
  },
  {
    pattern: /^设定文件「(.+)」内容为空。$/,
    key: '设定文件「{name}」内容为空。',
    params: (match) => ({ name: match[1] }),
  },
  {
    pattern: /^设定文件「(.+)」包含二进制内容，无法作为文本读取。$/,
    key: '设定文件「{name}」包含二进制内容，无法作为文本读取。',
    params: (match) => ({ name: match[1] }),
  },
  {
    pattern: /^设定文件「(.+)」过大，单个文件最多 (.+) 个字符。$/,
    key: '设定文件「{name}」过大，单个文件最多 {max} 个字符。',
    params: (match) => ({ name: match[1], max: match[2] }),
  },
  {
    pattern: /^对话轮数需在 (\d+) 到 (\d+) 之间。$/,
    key: '对话轮数需在 {min} 到 {max} 之间。',
    params: (match) => ({ min: match[1], max: match[2] }),
  },
  {
    pattern: /^场景最多 (.+) 个字符。$/,
    key: '场景最多 {max} 个字符。',
    params: (match) => ({ max: match[1] }),
  },
  {
    pattern: /^(.+) 正在思考…$/,
    key: '{name} 正在思考…',
    params: (match) => ({ name: match[1] }),
  },
  {
    pattern: /^「(.+)」正在对话中，请等待本场结束或先停止它。$/,
    key: '「{names}」正在对话中，请等待本场结束或先停止它。',
    params: (match) => ({ names: match[1] }),
  },
  {
    pattern: /^无法保存新的对话：(.+)$/,
    key: '无法保存新的对话：{message}',
    params: (match) => ({ message: match[1] }),
  },
  {
    pattern: /^无法继续这场对话：(.+)$/,
    key: '无法继续这场对话：{message}',
    params: (match) => ({ message: match[1] }),
  },
  {
    pattern: /^无法连接接口（(.+)）。请检查 API 端点、网络或代理设置。请求地址：(.+)$/,
    key: '无法连接接口（{reason}）。请检查 API 端点、网络或代理设置。请求地址：{url}',
    params: (match, locale) => ({
      reason: translateServerText(match[1], locale),
      url: match[2],
    }),
  },
  {
    pattern: /^接口返回 HTTP (\d+)：(.+)$/,
    key: '接口返回 HTTP {status}：{detail}',
    params: (match) => ({ status: match[1], detail: match[2] }),
  },
  {
    pattern: /^接口返回 HTTP (\d+)，响应内容为空。$/,
    key: '接口返回 HTTP {status}，响应内容为空。',
    params: (match) => ({ status: match[1] }),
  },
  {
    pattern: /^接口请求超时（(\d+) 秒未收到完整响应）。请求地址：(.+)$/,
    key: '接口请求超时（{seconds} 秒未收到完整响应）。请求地址：{url}',
    params: (match) => ({ seconds: match[1], url: match[2] }),
  },
  {
    pattern:
      /^接口返回了非 JSON 内容，无法解析模型回复。请求地址：(.+?)。请确认端点地址、模型名称与接口格式是否匹配。$/,
    key: '接口返回了非 JSON 内容，无法解析模型回复。请求地址：{url}。请确认端点地址、模型名称与接口格式是否匹配。',
    params: (match) => ({ url: match[1] }),
  },
  {
    pattern:
      /^接口返回成功，但没有可用的文本内容(.*?)。请检查模型名称是否为对话模型、单条回复上限是否过小。请求地址：(.+)$/,
    key: '接口返回成功，但没有可用的文本内容{finish}。请检查模型名称是否为对话模型、单条回复上限是否过小。请求地址：{url}',
    params: (match) => ({ finish: match[1], url: match[2] }),
  },
  {
    pattern:
      /^接口返回成功，但没有可用的文本内容(.*?)。请检查模型名称与 Anthropic Messages 格式是否匹配。请求地址：(.+)$/,
    key: '接口返回成功，但没有可用的文本内容{reason}。请检查模型名称与 Anthropic Messages 格式是否匹配。请求地址：{url}',
    params: (match) => ({ reason: match[1], url: match[2] }),
  },
  {
    pattern: /^该接口不支持模型列表（(.+?) 返回 404）。请关闭此提示后直接手动填写模型名称。$/,
    key: '该接口不支持模型列表（{url} 返回 404）。请关闭此提示后直接手动填写模型名称。',
    params: (match) => ({ url: match[1] }),
  },
  {
    pattern: /^(.+)。请检查 API Key 是否填写正确。$/,
    key: '{detail}。请检查 API Key 是否填写正确。',
    params: (match, locale) => ({ detail: translateServerText(match[1], locale) }),
  },
  {
    pattern: /^(.+) 请求地址：(.+)$/,
    key: '{detail} 请求地址：{url}',
    params: (match, locale) => ({
      detail: translateServerText(match[1], locale),
      url: match[2],
    }),
  },
];

/** Translate a message produced by the server, including common dynamic forms. */
export function translateServerText(message, locale = null) {
  if (typeof message !== 'string' || !message) return '';
  const target = locale || activeLocale;
  if (target === 'zh-CN') return message;
  const direct = t(message, {}, locale);
  if (direct !== message) return direct;
  for (const rule of SERVER_PATTERNS) {
    const match = message.match(rule.pattern);
    if (!match) continue;
    return t(rule.key, rule.params(match, target), locale);
  }
  return message;
}

export function getLocale() {
  return activeLocale;
}

export function getDirection() {
  return LOCALES.find((locale) => locale.code === activeLocale)?.dir || 'ltr';
}

/** Translate static markup marked with data-i18n and data-i18n-{attr}. */
export function applyStaticTranslations(root = document) {
  if (!root) return;
  for (const element of root.querySelectorAll('[data-i18n]')) {
    if (element.children.length > 0) continue;
    const source = (element.getAttribute('data-i18n') || element.textContent)
      .replace(/\s+/g, ' ')
      .trim();
    if (!source) continue;
    element.textContent = t(source);
  }
  for (const attr of ['aria-label', 'title']) {
    const selector = `[data-i18n-${attr}]`;
    for (const element of root.querySelectorAll(selector)) {
      const source = element.getAttribute(attr);
      if (source) element.setAttribute(attr, t(source));
    }
  }
}

export async function initI18n() {
  activeLocale = detectLocale();
  const en = await loadDictionary('en');
  activeDictionary = activeLocale === 'zh-CN' ? {} : await loadDictionary(activeLocale);
  if (activeLocale === 'en') activeDictionary = en;
  document.documentElement.lang = activeLocale;
  document.documentElement.dir = getDirection();
  applyStaticTranslations(document);
  return activeLocale;
}
