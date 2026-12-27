import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { promisify } from 'node:util';
import { atomicWrite, parseCookies, randomToken } from './util.js';

const scrypt = promisify(scryptCallback);
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LENGTH = 64;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, KEY_LENGTH, SCRYPT_PARAMS);
  return {
    algo: 'scrypt',
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    salt: salt.toString('hex'),
    hash: derived.toString('hex'),
  };
}

export async function verifyPassword(password, stored) {
  if (!stored || stored.algo !== 'scrypt' || typeof stored.hash !== 'string' || typeof stored.salt !== 'string') {
    return false;
  }
  try {
    const expected = Buffer.from(stored.hash, 'hex');
    const derived = await scrypt(password, Buffer.from(stored.salt, 'hex'), expected.length, {
      N: stored.N || SCRYPT_PARAMS.N,
      r: stored.r || SCRYPT_PARAMS.r,
      p: stored.p || SCRYPT_PARAMS.p,
      maxmem: SCRYPT_PARAMS.maxmem,
    });
    return expected.length === derived.length && timingSafeEqual(expected, derived);
  } catch {
    return false;
  }
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * In-memory sessions backed by a hashed session list on disk. Only the raw
 * random token lives in the browser cookie; a database leak reveals no tokens.
 */
export class SessionStore {
  constructor(filePath, { ttlMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
    this.filePath = filePath;
    this.ttlMs = ttlMs;
    this.sessions = new Map();
    this.saveChain = Promise.resolve();
    this.cleanupTimer = null;
  }

  async init() {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const now = Date.now();
      if (Array.isArray(parsed.sessions)) {
        for (const entry of parsed.sessions) {
          if (
            entry &&
            typeof entry.hash === 'string' &&
            typeof entry.expiresAt === 'number' &&
            entry.expiresAt > now
          ) {
            this.sessions.set(entry.hash, {
              createdAt: entry.createdAt || now,
              expiresAt: entry.expiresAt,
            });
          }
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.warn(`[会话] 读取会话文件失败，将使用空会话：${error.message}`);
      }
    }
    this.cleanupTimer = setInterval(() => this.cleanup(), 30 * 60 * 1000);
    this.cleanupTimer.unref?.();
  }

  cleanup() {
    const now = Date.now();
    let changed = false;
    for (const [hash, session] of this.sessions) {
      if (session.expiresAt <= now) {
        this.sessions.delete(hash);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  persist() {
    const payload = JSON.stringify({
      sessions: [...this.sessions].map(([hash, session]) => ({
        hash,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
      })),
    });
    this.saveChain = this.saveChain
      .catch(() => {})
      .then(() => atomicWrite(this.filePath, payload, { mode: 0o600 }))
      .catch((error) => console.warn(`[会话] 保存会话失败：${error.message}`));
    return this.saveChain;
  }

  async create({ ttlMs = this.ttlMs } = {}) {
    this.cleanup();
    const token = randomToken(32);
    const now = Date.now();
    this.sessions.set(hashToken(token), { createdAt: now, expiresAt: now + ttlMs });
    await this.persist();
    return token;
  }

  get(token) {
    if (!token) return null;
    const hash = hashToken(token);
    const session = this.sessions.get(hash);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(hash);
      this.persist();
      return null;
    }
    return session;
  }

  async destroy(token) {
    if (!token) return;
    if (this.sessions.delete(hashToken(token))) await this.persist();
  }

  async destroyAllExcept(token) {
    const keep = token ? hashToken(token) : null;
    let changed = false;
    for (const hash of [...this.sessions.keys()]) {
      if (hash !== keep) {
        this.sessions.delete(hash);
        changed = true;
      }
    }
    if (changed) await this.persist();
  }
}

export function getSessionToken(req, cookieName = 'rp_session') {
  const cookies = parseCookies(req.headers.cookie);
  return cookies[cookieName] || null;
}
