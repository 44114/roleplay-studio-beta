import { randomBytes } from 'node:crypto';
import { ApiError, nowIso, sleep } from './util.js';
import { callModel } from './providers.js';
import { DEFAULT_ADVANCED } from './validation.js';
import {
  COMPRESSION_KEEP_RATIO,
  CONTEXT_WINDOW_DEFAULT,
  CONTEXT_WINDOW_MAX,
  CONTEXT_WINDOW_MIN,
  REQUEST_OVERHEAD_TOKENS,
  estimateMessageTokens,
  estimatePromptTokens,
  estimateTokens,
  estimateWireMessagesTokens,
  inputTokenBudget,
  promptTokenBudget,
  summaryTokenLimit,
} from './tokens.js';

export const TERMINAL_STATUSES = new Set(['completed', 'paused', 'cancelled']);
const MAX_REPLY_CHARS = 12_000;
const MAX_SUMMARY_CHARS = 10_000;
const MAX_COMPRESSION_PASSES = 8;
const PROMPT_TOO_LARGE_MESSAGE =
  '上下文窗口不足：角色设定、场景和系统指令已超出预算，请增大上下文窗口、减少设定文件或降低单条回复上限。';

function newJobId() {
  return `job_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

function mergeRounds(counts) {
  return Math.floor(Math.max(0, counts) / 2);
}

function normalizeLoadedJob(raw) {
  const settings = { ...DEFAULT_ADVANCED, ...(raw.settings || {}) };
  if (
    !Number.isInteger(settings.contextWindow) ||
    settings.contextWindow < CONTEXT_WINDOW_MIN ||
    settings.contextWindow > CONTEXT_WINDOW_MAX
  ) {
    settings.contextWindow = CONTEXT_WINDOW_DEFAULT;
  }
  delete settings.contextMessages;
  const job = {
    id: String(raw.id),
    createdAt: raw.createdAt || nowIso(),
    updatedAt: raw.updatedAt || raw.createdAt || nowIso(),
    finishedAt: raw.finishedAt || null,
    status: ['running', 'completed', 'paused', 'cancelled'].includes(raw.status) ? raw.status : 'paused',
    pauseReason: typeof raw.pauseReason === 'string' ? raw.pauseReason : null,
    rounds: raw.rounds,
    scenario: raw.scenario,
    settings,
    messages: Array.isArray(raw.messages) ? raw.messages : [],
    characters: Array.isArray(raw.characters) ? raw.characters : [],
    api: raw.api || {},
    memory: {
      summary: typeof raw.memory?.summary === 'string' ? raw.memory.summary : '',
      through: Number.isInteger(raw.memory?.through) && raw.memory.through >= 0 ? raw.memory.through : 0,
    },
    usage: {
      calls: Number(raw.usage?.calls) || 0,
      inputTokens: Number(raw.usage?.inputTokens) || 0,
      outputTokens: Number(raw.usage?.outputTokens) || 0,
    },
  };
  return job;
}

function storedJob(job) {
  return {
    id: job.id,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt,
    status: job.status,
    pauseReason: job.pauseReason,
    rounds: job.rounds,
    scenario: job.scenario,
    settings: job.settings,
    messages: job.messages,
    characters: job.characters,
    api: job.api,
    memory: job.memory,
    usage: job.usage,
  };
}

function characterSettingsText(character) {
  return character.files
    .map((file) => `#### 设定文件：${file.name}\n${String(file.content || '').trim()}`)
    .join('\n\n');
}

/** Build the role-specific system prompt for one speaker. */
export function buildCharacterSystemPrompt(job, speaker, other) {
  const memoryBlock =
    job.settings.memory && job.memory.summary
      ? `\n\n【长期记忆｜更早发生的剧情】\n${job.memory.summary}\n`
      : '';
  return [
    `你正在参演一场双人角色扮演对话。你从此刻起完全成为「${speaker.name}」，以第一人称即兴演出，绝不能以 AI、助手、作者或旁白的身份说话，也不要提及“扮演”“设定”“提示词”等戏外概念。`,
    `【场景】\n${job.scenario}`,
    `【你的角色设定｜${speaker.name}】\n${characterSettingsText(speaker)}`,
    `【与你对戏的角色】\n对方是「${other.name}」。对方的发言会以「【${other.name}】」开头出现在对话记录里。你只回应对方，不要替对方说话，也不要写对方的名字标签。`,
    memoryBlock.trim() ? memoryBlock.trim() : '',
    [
      '【演出要求】',
      `1. 只输出「${speaker.name}」接下来的一段发言；对白之间可以穿插动作、神态、心理与环境描写，文风自然、有画面感。`,
      '2. 每次回复一般控制在 60–300 字；除非情节需要，不要写成长篇独白。要推动对话或情节发展，不复述前文。',
      '3. 牢记并延续前文已经发生的事件、关系、承诺与情绪，不编造与角色设定或前文矛盾的内容。',
      '4. 只写你自己的台词与动作；不要输出标题、角色名标签、序号、Markdown 代码块或任何戏外说明。',
      '5. 直接开始演出，不要以“好的”“明白”等回应开头。',
    ].join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Convert recent transcript lines into alternating user/assistant messages
 * from the current speaker's point of view. Own lines become assistant turns,
 * the other character's lines become labelled user turns, and a final user
 * instruction asks for the next reply. Consecutive same-role messages are
 * merged so strict APIs (Anthropic) always see a valid alternation.
 */
function buildDialogueMessagesFrom(job, speaker, other, recent, lastContentOverride = null) {
  const mapped = recent.map((message, index) => {
    const content =
      index === recent.length - 1 && lastContentOverride !== null
        ? lastContentOverride
        : message.content;
    return message.speaker === speaker.id
      ? { role: 'assistant', content }
      : { role: 'user', content: `【${message.name}】\n${content}` };
  });
  const merged = [];
  for (const message of mapped) {
    const last = merged[merged.length - 1];
    if (last && last.role === message.role) {
      last.content += `\n\n${message.content}`;
    } else {
      merged.push({ ...message });
    }
  }

  if (merged.length === 0) {
    return [
      {
        role: 'user',
        content: `对话现在开始。请你以「${speaker.name}」的身份先开口，写出你的第一段发言。只输出「${speaker.name}」的台词与动作，不要替「${other.name}」说话，不要加角色名标签。`,
      },
    ];
  }
  if (merged[0].role !== 'user') {
    merged.unshift({ role: 'user', content: '（以下是我们此前已经发生的对话，请接着继续。）' });
  }

  const instruction = `现在轮到你——「${speaker.name}」——发言。请接着「${other.name}」的话，只写出你接下来的台词与动作描写。不要替「${other.name}」说话，不要加角色名标签。`;
  const last = merged[merged.length - 1];
  if (last.role === 'user') last.content += `\n\n${instruction}`;
  else merged.push({ role: 'user', content: instruction });
  return merged;
}

export function buildDialogueMessages(job, speaker, other, options = {}) {
  const all = job.messages;
  const defaultStart = job.settings.memory ? job.memory.through : 0;
  const requestedStart = Number.isInteger(options.start) ? options.start : defaultStart;
  const start = Math.max(0, Math.min(all.length, requestedStart));
  const budget = Number.isFinite(options.tokenBudget) ? options.tokenBudget : null;

  if (budget === null || budget <= 0) {
    return buildDialogueMessagesFrom(job, speaker, other, all.slice(start));
  }
  if (start >= all.length) {
    return buildDialogueMessagesFrom(job, speaker, other, []);
  }

  // Pick a suffix of the unsummarized history first, then verify the exact
  // wire representation. This keeps the hot path linear for long transcripts.
  let candidateStart = all.length;
  let used = 0;
  for (let i = all.length - 1; i >= start; i -= 1) {
    const cost = estimateMessageTokens(all[i].content, all[i].name) + 8;
    if (candidateStart < all.length && used + cost > budget) break;
    used += cost;
    candidateStart = i;
  }

  let built = buildDialogueMessagesFrom(job, speaker, other, all.slice(candidateStart));
  while (estimateWireMessagesTokens(built) > budget && candidateStart < all.length - 1) {
    candidateStart += 1;
    built = buildDialogueMessagesFrom(job, speaker, other, all.slice(candidateStart));
  }
  if (estimateWireMessagesTokens(built) <= budget) return built;

  // Only the newest message remains. Keep its tail so the latest context is
  // preserved, trimming it only enough to fit the hard token budget.
  const newest = all[all.length - 1];
  const chars = Array.from(newest.content);
  let lo = 0;
  let hi = chars.length;
  let best = null;
  while (lo <= hi) {
    const keep = Math.floor((lo + hi) / 2);
    const content = chars.slice(chars.length - keep).join('');
    const candidate = buildDialogueMessagesFrom(job, speaker, other, [newest], content);
    if (estimateWireMessagesTokens(candidate) <= budget) {
      best = candidate;
      lo = keep + 1;
    } else {
      hi = keep - 1;
    }
  }
  return best ?? buildDialogueMessagesFrom(job, speaker, other, [newest], '');
}

function stripCodeFence(text) {
  const match = text.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
  return match ? match[1].trim() : text;
}

/** Remove wrappers a model may add around its line, then cap the length. */
export function cleanModelReply(text, characterName) {
  let out = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  if (!out) return '';
  out = stripCodeFence(out);
  const labels = [
    `${characterName}：`,
    `${characterName}:`,
    `【${characterName}】`,
    `[${characterName}]`,
    `**${characterName}**：`,
    `**${characterName}**:`,
    `「${characterName}」：`,
    `「${characterName}」:`,
  ];
  for (let round = 0; round < 2; round += 1) {
    let stripped = false;
    for (const label of labels) {
      if (out.startsWith(label)) {
        out = out.slice(label.length).trimStart();
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  return out.slice(0, MAX_REPLY_CHARS).trim();
}

export function cleanMemorySummary(text) {
  let out = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  if (!out) return '';
  out = stripCodeFence(out);
  const labels = [
    '【长期记忆】',
    '【更新后的长期记忆】',
    '更新后的长期记忆：',
    '更新后的长期记忆:',
    '长期记忆：',
    '长期记忆:',
    '完整长期记忆：',
    '完整长期记忆:',
  ];
  for (let round = 0; round < 2; round += 1) {
    let stripped = false;
    for (const label of labels) {
      if (out.startsWith(label)) {
        out = out.slice(label.length).trimStart();
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  return out.slice(0, MAX_SUMMARY_CHARS).trim();
}

export function summarySystemPrompt() {
  return [
    '你是一名严谨的剧本记录员，负责为一场双人角色扮演维护“长期记忆”。',
    '请把【已有长期记忆】与【新增对话】合并成一份更新后的完整记忆，供两位角色在后续演出中参考。',
    '要求：',
    '- 只记录已经发生的事实：关键事件、地点变化、关系进展、承诺与约定、秘密与误会、未解决的悬念、重要物品及情绪走向。',
    '- 使用第三人称与简体中文，用角色名指代人物；不要编造、猜测、评价或续写剧情。',
    '- 保留已有记忆中仍然有效的信息，删除已被推翻或已解决且不再重要的内容。',
    '- 输出 1–3 段或若干短条目，控制在 700 字以内；不要写“好的”或任何标题。',
  ].join('\n');
}

export function summaryUserPrompt(job, end) {
  const chunk = job.messages.slice(job.memory.through, end);
  const transcript = chunk.map((message) => `${message.name}：${message.content}`).join('\n\n');
  return [
    `【场景】\n${job.scenario}`,
    `【角色】\n${job.characters.map((character) => character.name).join('、')}`,
    `【已有长期记忆】\n${job.memory.summary || '（暂无）'}`,
    `【新增对话】\n${transcript}`,
    '请输出合并后的完整长期记忆。',
  ].join('\n\n');
}

/**
 * Choose where to split the unsummarized transcript for compression. Older
 * messages are folded into memory; recent messages are kept for the live
 * prompt. Keeping roughly half of the available history budget gives the next
 * replies some headroom before another compression pass is needed.
 */
export function findCompressionCut(job, availableHistoryTokens) {
  const start = job.settings.memory ? job.memory.through : 0;
  const messages = job.messages;
  if (start >= messages.length) return start;
  const keepTarget = Math.max(
    0,
    Math.floor(Math.max(0, availableHistoryTokens) * COMPRESSION_KEEP_RATIO),
  );
  let cut = messages.length;
  let used = 0;
  for (let i = messages.length - 1; i >= start; i -= 1) {
    const cost = estimateMessageTokens(messages[i].content, messages[i].name) + 8;
    if (cut < messages.length && used + cost > keepTarget) break;
    used += cost;
    cut = i;
  }
  return cut;
}

/**
 * Pick the largest old-message batch that still fits the summary request's
 * own input budget.
 */
export function chooseSummaryEnd(job, cut, summaryBudget) {
  const start = Math.max(0, job.memory.through);
  const limit = Math.min(cut, job.messages.length - 1);
  if (limit <= start) return start;
  const system = summarySystemPrompt();
  const baseUser = summaryUserPrompt(job, start);
  let used = estimateTokens(system) + estimateTokens(baseUser) + REQUEST_OVERHEAD_TOKENS;
  let end = start;
  while (end < limit) {
    const message = job.messages[end];
    const lineTokens = estimateTokens(`${message.name}：${message.content}`) + 2;
    if (used + lineTokens > summaryBudget) break;
    used += lineTokens;
    end += 1;
  }
  while (end > start) {
    const user = summaryUserPrompt(job, end);
    if (
      estimatePromptTokens(system, [{ role: 'user', content: user }]) <= summaryBudget
    ) {
      break;
    }
    end -= 1;
  }
  return end;
}

export class JobManager {
  constructor({ store }) {
    this.store = store;
    this.jobs = new Map();
    this.runningJobId = null;
  }

  async init() {
    const loaded = await this.store.readJobs();
    for (const raw of loaded) {
      const job = normalizeLoadedJob(raw);
      if (job.id && !this.jobs.has(job.id)) {
        this.jobs.set(job.id, this._prepare(job));
      }
    }
    for (const job of this.jobs.values()) {
      if (job.status !== 'running') continue;
      if (job.messages.length >= job.rounds * 2) {
        job.status = 'completed';
        job.pauseReason = null;
      } else {
        job.status = 'paused';
        job.pauseReason =
          '服务重启导致生成中断，对话记录已安全保存。点击「继续生成」可从断点接着写。';
      }
      job.activity = null;
      job.finishedAt = nowIso();
      job.updatedAt = job.finishedAt;
      try {
        await this._persist(job);
      } catch (error) {
        console.warn(`[对话 ${job.id}] 启动恢复时保存失败：${error.message}`);
      }
    }
  }

  _prepare(job) {
    job._listeners = new Set();
    job._abort = null;
    job._runPromise = null;
    job._saveChain = Promise.resolve();
    job.cancelRequested = false;
    job.activity = null;
    return job;
  }

  _get(id) {
    const job = this.jobs.get(id);
    if (!job) throw new ApiError(404, '没有找到这场对话，可能已被删除。');
    return job;
  }

  _persist(job) {
    const payload = storedJob(job);
    const pending = job._saveChain
      .catch(() => {})
      .then(() => this.store.saveJob(payload));
    job._saveChain = pending.catch(() => {});
    return pending;
  }

  _emit(job, type, data) {
    for (const listener of [...job._listeners]) {
      try {
        listener(type, data);
      } catch (error) {
        console.warn(`[对话 ${job.id}] 推送事件失败：${error.message}`);
      }
    }
  }

  _statusPayload(job) {
    return {
      id: job.id,
      status: job.status,
      pauseReason: job.pauseReason,
      activity: job.activity,
      rounds: job.rounds,
      messagesCount: job.messages.length,
      roundsCompleted: mergeRounds(job.messages.length),
      totalMessages: job.rounds * 2,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt,
      usage: { ...job.usage },
      memoryThrough: job.memory.through,
      memorySummarized: Boolean(job.memory.summary),
    };
  }

  _emitStatus(job) {
    this._emit(job, 'status', this._statusPayload(job));
  }

  toPublic(job) {
    return {
      id: job.id,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt,
      status: job.status,
      pauseReason: job.pauseReason || null,
      activity: job.activity || null,
      rounds: job.rounds,
      messagesCount: job.messages.length,
      roundsCompleted: mergeRounds(job.messages.length),
      totalMessages: job.rounds * 2,
      scenario: job.scenario,
      settings: { ...job.settings },
      messages: job.messages.map((message) => ({ ...message })),
      characters: job.characters.map((character) => ({
        id: character.id,
        name: character.name,
        files: character.files.map((file) => ({
          name: file.name,
          size: file.size,
          chars: file.chars,
        })),
      })),
      api: { ...job.api },
      memory: { summary: job.memory.summary, through: job.memory.through },
      usage: { ...job.usage },
    };
  }

  toSummary(job) {
    return {
      id: job.id,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt,
      status: job.status,
      pauseReason: job.pauseReason || null,
      rounds: job.rounds,
      messagesCount: job.messages.length,
      roundsCompleted: mergeRounds(job.messages.length),
      scenario: job.scenario,
      characters: job.characters.map((character) => ({ id: character.id, name: character.name })),
      api: { format: job.api.format, model: job.api.model },
      usage: { ...job.usage },
    };
  }

  list() {
    return [...this.jobs.values()]
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .map((job) => this.toSummary(job));
  }

  get(id) {
    const job = this.jobs.get(id);
    return job ? this.toPublic(job) : null;
  }

  statusFor(id) {
    const job = this.jobs.get(id);
    return job ? this._statusPayload(job) : null;
  }

  subscribe(id, listener) {
    const job = this._get(id);
    job._listeners.add(listener);
    return () => job._listeners.delete(listener);
  }

  async start({ rounds, scenario, advanced }) {
    if (!this.store.initialized) throw new ApiError(409, '应用尚未初始化。');
    if (this.runningJobId) {
      const running = this.jobs.get(this.runningJobId);
      throw new ApiError(
        409,
        running
          ? `「${running.characters[0]?.name || '角色 A'} × ${running.characters[1]?.name || '角色 B'}」正在对话中，请等待本场结束或先停止它。`
          : '已有一场对话正在进行，请稍后再试。',
        { jobId: this.runningJobId },
      );
    }

    let id = newJobId();
    while (this.jobs.has(id)) id = newJobId();
    const config = this.store.config;
    const now = nowIso();
    const job = {
      id,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
      status: 'running',
      pauseReason: null,
      rounds,
      scenario,
      settings: { ...advanced },
      messages: [],
      characters: structuredClone(config.characters),
      api: {
        format: config.api.format,
        endpoint: config.api.endpoint,
        model: config.api.model,
      },
      memory: { summary: '', through: 0 },
      usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
    };
    this._prepare(job);
    this.jobs.set(id, job);
    this.runningJobId = id;
    try {
      await this._persist(job);
    } catch (error) {
      this.jobs.delete(id);
      this.runningJobId = null;
      throw new ApiError(500, `无法保存新的对话：${error.message}`);
    }
    const result = this.toPublic(job);
    this._launch(job);
    return result;
  }

  async resume(id) {
    const job = this._get(id);
    if (this.runningJobId) {
      throw new ApiError(409, '已有一场对话正在进行，请等待它结束或先停止它。', {
        jobId: this.runningJobId,
      });
    }
    if (job.status === 'running') throw new ApiError(409, '这场对话已经在进行中。');
    if (job.status === 'completed') throw new ApiError(409, '这场对话已经完成，不需要继续生成。');
    if (job.messages.length >= job.rounds * 2) {
      job.status = 'completed';
      job.pauseReason = null;
      job.finishedAt = nowIso();
      job.updatedAt = job.finishedAt;
      await this._persist(job);
      this._emitStatus(job);
      return this.toPublic(job);
    }

    const previousStatus = job.status;
    const previousPauseReason = job.pauseReason;
    const previousFinishedAt = job.finishedAt;
    const previousUpdatedAt = job.updatedAt;
    const previousApi = job.api;
    // Resuming reads the current API configuration (including a rotated key);
    // keep the public metadata in sync with the interface that will be used.
    const currentApi = this.store.runtimeApi();
    job.api = {
      format: currentApi.format,
      endpoint: currentApi.endpoint,
      model: currentApi.model,
    };
    job.status = 'running';
    job.pauseReason = null;
    job.finishedAt = null;
    job.updatedAt = nowIso();
    this.runningJobId = id;
    try {
      await this._persist(job);
    } catch (error) {
      job.status = previousStatus;
      job.pauseReason = previousPauseReason;
      job.finishedAt = previousFinishedAt;
      job.updatedAt = previousUpdatedAt;
      job.api = previousApi;
      this.runningJobId = null;
      throw new ApiError(500, `无法继续这场对话：${error.message}`);
    }
    const result = this.toPublic(job);
    this._launch(job);
    return result;
  }

  async cancel(id) {
    const job = this._get(id);
    if (job.status !== 'running') return this.toPublic(job);
    job.cancelRequested = true;
    try {
      job._abort?.abort();
    } catch {
      // ignore
    }
    if (job._runPromise) {
      await Promise.race([job._runPromise.catch(() => {}), sleep(3000)]);
    }
    return this.toPublic(job);
  }

  async remove(id) {
    const job = this._get(id);
    if (job.status === 'running' || this.runningJobId === id) {
      throw new ApiError(409, '请先停止这场正在进行的对话，再删除它。');
    }
    await this.store.deleteJob(id);
    this.jobs.delete(id);
  }

  /**
   * Gracefully pause active jobs before the process exits. Persisted messages
   * remain, and the next boot can continue from the same breakpoint.
   */
  async shutdown(reason) {
    const running = [...this.jobs.values()].filter((job) => job.status === 'running');
    for (const job of running) {
      job.status = 'paused';
      job.pauseReason = reason;
      job.finishedAt = nowIso();
      job.updatedAt = job.finishedAt;
      job.activity = null;
      try {
        job._abort?.abort();
      } catch {
        // ignore
      }
      try {
        await this._persist(job);
      } catch (error) {
        console.warn(`[对话 ${job.id}] 关闭时保存失败：${error.message}`);
      }
    }
    const waits = running.map((job) => job._runPromise).filter(Boolean);
    if (waits.length > 0) {
      await Promise.race([Promise.allSettled(waits), sleep(1600)]);
    }
  }

  _launch(job) {
    job._abort = new AbortController();
    this.runningJobId = job.id;
    const run = this._run(job);
    job._runPromise = run;
  }

  async _run(job) {
    try {
      await this._drive(job);
    } catch (error) {
      if (job.cancelRequested) {
        await this._finish(job, 'cancelled', null);
      } else {
        const message = String(error?.message || error || '未知错误').slice(0, 3000);
        console.warn(`[对话 ${job.id}] 生成中断：${message}`);
        await this._finish(job, 'paused', message);
      }
    } finally {
      if (this.runningJobId === job.id) this.runningJobId = null;
      job._runPromise = null;
      job._abort = null;
    }
  }

  async _finish(job, status, pauseReason) {
    if (job.status !== 'running') return;
    job.status = status;
    job.pauseReason = pauseReason || null;
    job.activity = null;
    job.finishedAt = nowIso();
    job.updatedAt = job.finishedAt;
    job.cancelRequested = false;
    try {
      await this._persist(job);
    } catch (error) {
      console.warn(`[对话 ${job.id}] 保存结束状态失败：${error.message}`);
    }
    this._emitStatus(job);
  }

  async _drive(job) {
    const total = job.rounds * 2;
    while (job.messages.length < total) {
      if (job.cancelRequested) {
        await this._finish(job, 'cancelled', null);
        return;
      }

      const speakerId = job.messages.length % 2 === 0 ? 'A' : 'B';
      const speaker = job.characters.find((character) => character.id === speakerId);
      const other = job.characters.find((character) => character.id !== speakerId);
      if (!speaker || !other) throw new Error('角色设定缺失，无法继续生成。');
      const round = Math.floor(job.messages.length / 2) + 1;
      const api = this.store.runtimeApi();
      const budget = promptTokenBudget(job.settings);
      if (budget <= 0) throw new Error(PROMPT_TOO_LARGE_MESSAGE);

      job.activity = `${speaker.name} 正在思考…`;
      this._emitStatus(job);

      if (job.settings.memory) {
        job = await this._compressContext(job, speaker, other, api);
        if (job.cancelRequested) {
          await this._finish(job, 'cancelled', null);
          return;
        }
        job.activity = `${speaker.name} 正在思考…`;
        this._emitStatus(job);
      }

      const system = buildCharacterSystemPrompt(job, speaker, other);
      const historyBudget = budget - estimateTokens(system) - REQUEST_OVERHEAD_TOKENS;
      if (historyBudget <= 0) throw new Error(PROMPT_TOO_LARGE_MESSAGE);
      const messages = buildDialogueMessages(job, speaker, other, {
        start: job.settings.memory ? job.memory.through : 0,
        tokenBudget: historyBudget,
      });
      if (estimatePromptTokens(system, messages) > budget) {
        throw new Error(PROMPT_TOO_LARGE_MESSAGE);
      }
      const result = await callModel({
        ...api,
        system,
        messages,
        temperature: job.settings.temperature,
        maxTokens: job.settings.maxTokens,
        signal: job._abort?.signal,
      });
      if (job.cancelRequested) {
        await this._finish(job, 'cancelled', null);
        return;
      }

      const content = cleanModelReply(result.text, speaker.name);
      if (!content) throw new Error('模型返回了空内容，请检查模型与接口配置。');

      job.messages.push({
        seq: job.messages.length + 1,
        round,
        speaker: speakerId,
        name: speaker.name,
        content,
        createdAt: nowIso(),
      });
      job.usage.calls += 1;
      job.usage.inputTokens += result.usage.inputTokens;
      job.usage.outputTokens += result.usage.outputTokens;
      job.activity = null;
      job.updatedAt = nowIso();
      await this._persist(job);
      this._emit(job, 'message', { ...job.messages[job.messages.length - 1] });
      this._emitStatus(job);

      if (job.messages.length >= total) {
        await this._finish(job, 'completed', null);
        return;
      }
    }

    if (job.status === 'running') await this._finish(job, 'completed', null);
  }

  async _compressContext(job, speaker, other, api) {
    let announced = false;
    for (let pass = 0; pass < MAX_COMPRESSION_PASSES; pass += 1) {
      if (job.cancelRequested) return job;
      const budget = promptTokenBudget(job.settings);
      if (budget <= 0) break;
      const system = buildCharacterSystemPrompt(job, speaker, other);
      const fullMessages = buildDialogueMessages(job, speaker, other, {
        start: job.memory.through,
      });
      if (estimatePromptTokens(system, fullMessages) <= budget) break;

      const availableHistory = budget - estimateTokens(system) - REQUEST_OVERHEAD_TOKENS;
      if (availableHistory <= 0) break;
      const cut = findCompressionCut(job, availableHistory);
      if (cut <= job.memory.through) break;
      const summaryBudget = inputTokenBudget(
        job.settings.contextWindow,
        summaryTokenLimit(job.settings),
      );
      const end = chooseSummaryEnd(job, cut, summaryBudget);
      if (end <= job.memory.through) break;

      if (!announced) {
        announced = true;
        job.activity = '正在整理长期记忆…';
        this._emitStatus(job);
      }
      try {
        const summaryResult = await this._summarize(job, end, api, job._abort?.signal);
        if (job.cancelRequested) return job;
        job.memory.summary = summaryResult.text;
        job.memory.through = end;
        job.usage.calls += 1;
        job.usage.inputTokens += summaryResult.usage.inputTokens;
        job.usage.outputTokens += summaryResult.usage.outputTokens;
        job.updatedAt = nowIso();
        await this._persist(job);
        this._emitStatus(job);
      } catch (error) {
        if (job.cancelRequested || error?.cancelled) throw error;
        console.warn(
          `[对话 ${job.id}] 自动压缩失败，将在后续轮次重试（本次继续前会按预算裁剪）：${error.message}`,
        );
        break;
      }
    }
    if (announced) {
      job.activity = null;
      this._emitStatus(job);
    }
    return job;
  }

  async _summarize(job, end, api, signal) {
    const system = summarySystemPrompt();
    const user = summaryUserPrompt(job, end);
    const result = await callModel({
      ...api,
      system,
      messages: [{ role: 'user', content: user }],
      temperature: 0.2,
      maxTokens: summaryTokenLimit(job.settings),
      signal,
    });
    const text = cleanMemorySummary(result.text);
    if (!text) throw new Error('模型返回了空的长期记忆。');
    return { ...result, text };
  }
}
