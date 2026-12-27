import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectLocale } from '../public/i18n.js';

const LOCALE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'locales');
const cache = new Map();

function dictionary(locale) {
  if (locale === 'zh-CN') return {};
  if (cache.has(locale)) return cache.get(locale);
  let data = {};
  try {
    data = JSON.parse(readFileSync(path.join(LOCALE_DIR, `${locale}.json`), 'utf8'));
  } catch {
    data = {};
  }
  cache.set(locale, data);
  return data;
}

/** Resolve the request's Accept-Language header to one of the supported locales. */
export function requestLocale(req) {
  const header = req?.headers?.['accept-language'];
  if (!header) return 'zh-CN';
  const tags = String(header)
    .split(',')
    .map((part) => part.split(';')[0].trim())
    .filter(Boolean);
  if (tags.length === 0 || tags.every((tag) => tag === '*')) return 'zh-CN';
  return detectLocale(tags);
}

function fill(text, params) {
  let out = text;
  for (const [key, value] of Object.entries(params || {})) {
    out = out.replaceAll(`{${key}}`, String(value));
  }
  return out;
}

/** Translate a source string for a server-generated artifact such as an export. */
export function serverT(locale, source, params = {}) {
  if (!source) return '';
  let text = source;
  if (locale !== 'zh-CN') {
    const dict = dictionary(locale);
    const english = dictionary('en');
    text = dict[source] ?? english[source] ?? source;
  }
  return fill(text, params);
}
