import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ApiError, atomicWrite, nowIso } from './util.js';

/**
 * Disk persistence for the single-account configuration and saved dialogues.
 * The config file contains the API key, so it is written with mode 0600.
 */
export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, 'config.json');
    this.jobsDir = path.join(dataDir, 'jobs');
    this.sessionsPath = path.join(dataDir, 'sessions.json');
    this.config = null;
    this.configQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.dataDir, 0o700).catch(() => {});
    await fs.mkdir(this.jobsDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.jobsDir, 0o700).catch(() => {});
    try {
      const raw = await fs.readFile(this.configPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !parsed.user || !parsed.api || !Array.isArray(parsed.characters)) {
        throw new Error('配置结构不完整');
      }
      this.config = parsed;
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.config = null;
      } else {
        throw new Error(`读取配置文件失败（${this.configPath}）：${error.message}`);
      }
    }
  }

  get initialized() {
    return Boolean(this.config);
  }

  /**
   * Run a serialized config update. The mutator receives a deep clone of the
   * current config and may mutate/return it. The clone is only installed after
   * the new file has been persisted, so a failed write leaves state intact.
   */
  updateConfig(mutator) {
    const run = async () => {
      if (!this.config) throw new ApiError(409, '应用尚未初始化。');
      const draft = structuredClone(this.config);
      const result = await mutator(draft);
      const next = result ?? draft;
      next.updatedAt = nowIso();
      await atomicWrite(this.configPath, JSON.stringify(next, null, 2), { mode: 0o600 });
      this.config = next;
      return this.config;
    };
    const pending = this.configQueue.catch(() => {}).then(run);
    this.configQueue = pending.catch(() => {});
    return pending;
  }

  /** Install the initial configuration, allowing exactly one setup call. */
  installConfig(config) {
    const run = async () => {
      if (this.config) throw new ApiError(409, '应用已经初始化过了，请直接登录。');
      const next = { ...config, version: 1, createdAt: nowIso(), updatedAt: nowIso() };
      await atomicWrite(this.configPath, JSON.stringify(next, null, 2), { mode: 0o600 });
      this.config = next;
      return this.config;
    };
    const pending = this.configQueue.catch(() => {}).then(run);
    this.configQueue = pending.catch(() => {});
    return pending;
  }

  /** Public, secret-free view of configuration used by the browser. */
  publicSettings() {
    if (!this.config) return null;
    return {
      username: this.config.user.username,
      api: {
        format: this.config.api.format,
        endpoint: this.config.api.endpoint,
        resolvedEndpoint: this.config.api.endpoint,
        model: this.config.api.model,
        hasApiKey: Boolean(this.config.api.apiKey),
      },
      characters: this.config.characters.map((character) => ({
        id: character.id,
        name: character.name,
        files: character.files.map((file) => ({
          name: file.name,
          size: file.size,
          chars: file.chars,
        })),
      })),
    };
  }

  /** API config including the key. Never send this object to the browser. */
  runtimeApi() {
    const api = this.config.api;
    return {
      format: api.format,
      endpoint: api.endpoint,
      model: api.model,
      apiKey: api.apiKey,
    };
  }

  async saveJob(storedJob) {
    const filePath = path.join(this.jobsDir, `${storedJob.id}.json`);
    await atomicWrite(filePath, JSON.stringify(storedJob), { mode: 0o600 });
  }

  async deleteJob(jobId) {
    const filePath = path.join(this.jobsDir, `${jobId}.json`);
    await fs.rm(filePath, { force: true });
  }

  async readJobs() {
    const jobs = [];
    let names;
    try {
      names = await fs.readdir(this.jobsDir);
    } catch (error) {
      if (error.code === 'ENOENT') return jobs;
      throw error;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const filePath = path.join(this.jobsDir, name);
      try {
        const raw = await fs.readFile(filePath, 'utf8');
        const job = JSON.parse(raw);
        if (!job || typeof job.id !== 'string' || !Array.isArray(job.messages)) {
          console.warn(`[对话] 忽略无法识别的对话文件：${name}`);
          continue;
        }
        jobs.push(job);
      } catch (error) {
        console.warn(`[对话] 读取对话文件 ${name} 失败：${error.message}`);
      }
    }
    return jobs;
  }
}
