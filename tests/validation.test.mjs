import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ADVANCED,
  resolveEndpoint,
  resolveModelsEndpoint,
  validateAdvanced,
  validateApiConfig,
  validateCharacters,
  validateJobInput,
  validatePassword,
  validateRounds,
  validateScenario,
  validateSettingFiles,
  validateUsername,
} from '../server/validation.js';
import {
  buildCharacterSystemPrompt,
  buildDialogueMessages,
  chooseSummaryEnd,
  cleanMemorySummary,
  cleanModelReply,
  findCompressionCut,
} from '../server/jobs.js';
import {
  CONTEXT_BUDGET_RATIO,
  CONTEXT_WINDOW_DEFAULT,
  estimateTokens,
  estimateWireMessagesTokens,
  inputTokenBudget,
  promptTokenBudget,
} from '../server/tokens.js';
import { sessionCookie } from '../server/util.js';
import { detectLocale } from '../public/i18n.js';

test('轮数默认值、场景与高级设置的校验', () => {
  assert.equal(validateRounds(undefined), 1000);
  assert.equal(validateRounds(''), 1000);
  assert.equal(validateRounds('12'), 12);
  assert.throws(() => validateRounds(0), /1 到 10000/);
  assert.throws(() => validateRounds(10001), /1 到 10000/);
  assert.throws(() => validateRounds(2.5), /整数/);

  const scenario = validateScenario('  雨夜的书店。\r\n第二行  ');
  assert.equal(scenario, '雨夜的书店。\n第二行');
  assert.throws(() => validateScenario('   '), /请填写场景/);
  assert.throws(() => validateScenario('x'.repeat(6001)), /最多/);

  assert.deepEqual(validateAdvanced(undefined), DEFAULT_ADVANCED);
  assert.deepEqual(validateAdvanced({}), DEFAULT_ADVANCED);
  assert.deepEqual(
    validateAdvanced({ temperature: 1.234, maxTokens: 1200, contextWindow: 8192, memory: false }),
    { temperature: 1.23, maxTokens: 1200, contextWindow: 8192, memory: false },
  );
  assert.throws(() => validateAdvanced({ temperature: 2.5 }), /0 到 2/);
  assert.throws(() => validateAdvanced({ maxTokens: 10 }), /64 到 8192/);
  assert.throws(() => validateAdvanced({ contextWindow: 1023 }), /1024 到 2000000/);
  assert.throws(() => validateAdvanced({ contextWindow: 2000001 }), /1024 到 2000000/);
  assert.throws(
    () => validateAdvanced({ contextWindow: 1024, maxTokens: 800 }),
    /上下文窗口过小/,
  );
  assert.equal(validateAdvanced({ contextWindow: 1024, maxTokens: 64 }).contextWindow, 1024);
  assert.throws(() => validateAdvanced({ memory: 'yes' }), /布尔值/);

  const input = validateJobInput({ scenario: '场景', rounds: 5, advanced: { memory: false } });
  assert.equal(input.rounds, 5);
  assert.equal(input.advanced.memory, false);
  assert.equal(input.advanced.contextWindow, DEFAULT_ADVANCED.contextWindow);
});

test('账户、密码与 API 配置的校验', () => {
  assert.equal(validateUsername('  tester_1  '), 'tester_1');
  assert.equal(validateUsername('林夏'), '林夏');
  assert.throws(() => validateUsername('林 夏'), /2–24/);
  assert.throws(() => validateUsername('a'), /2–24/);
  assert.throws(() => validateUsername('a'.repeat(25)), /2–24/);
  assert.throws(() => validatePassword('short'), /至少需要 8/);
  assert.equal(validatePassword('密码密码密码密码'), '密码密码密码密码');

  const openai = validateApiConfig({
    format: 'openai',
    endpoint: 'https://api.example.com/v1',
    apiKey: 'sk-abc',
    model: 'gpt-test',
  });
  assert.equal(openai.endpoint, 'https://api.example.com/v1/chat/completions');
  assert.equal(openai.apiKey, 'sk-abc');
  assert.throws(
    () => validateApiConfig({ format: 'other', endpoint: 'https://x.test', apiKey: 'k', model: 'm' }),
    /OpenAI Chat Completions 或 Anthropic Messages/,
  );
  assert.throws(
    () => validateApiConfig({ format: 'openai', endpoint: 'ftp://x.test', apiKey: 'k', model: 'm' }),
    /http/,
  );
  assert.throws(
    () =>
      validateApiConfig({
        format: 'openai',
        endpoint: 'https://user:pass@x.test/v1',
        apiKey: 'k',
        model: 'm',
      }),
    /用户名或密码/,
  );
  assert.throws(
    () =>
      validateApiConfig({
        format: 'openai',
        endpoint: 'https://x.test/v1/completions',
        apiKey: 'k',
        model: 'm',
      }),
    /Chat Completions/,
  );
  assert.throws(
    () => validateApiConfig({ format: 'openai', endpoint: 'https://x.test/v1', model: 'm' }),
    /API Key/,
  );

  const updated = validateApiConfig(
    {
      format: 'anthropic',
      endpoint: 'https://api.example.com',
      model: 'claude-test',
      apiKey: '',
    },
    { existing: { apiKey: 'sk-old' } },
  );
  assert.equal(updated.endpoint, 'https://api.example.com/v1/messages');
  assert.equal(updated.apiKey, 'sk-old');
});

test('角色文件的上传限制', () => {
  const files = (count, suffix = 'md') =>
    Array.from({ length: count }, (_, i) => ({ name: `file${i}.${suffix}`, content: `内容 ${i}` }));

  assert.equal(validateSettingFiles(files(10), '角色 A').length, 10);
  assert.throws(() => validateSettingFiles(files(11), '角色 A'), /最多上传 10 份/);
  assert.throws(() => validateSettingFiles([], '角色 A'), /至少需要上传 1 份/);
  assert.throws(() => validateSettingFiles(files(1, 'pdf'), '角色 A'), /仅支持 \.md 和 \.txt/);
  assert.throws(
    () => validateSettingFiles([{ name: 'a.md', content: '   ' }], '角色 A'),
    /内容为空/,
  );
  assert.throws(
    () => validateSettingFiles([{ name: 'a.md', content: 'x'.repeat(200_001) }], '角色 A'),
    /最多/,
  );
  assert.throws(
    () => validateSettingFiles([{ name: 'a.md', content: 'x\0y' }], '角色 A'),
    /二进制/,
  );
  assert.throws(
    () =>
      validateSettingFiles(
        [
          { name: 'a.md', content: 'one' },
          { name: 'A.MD', content: 'two' },
        ],
        '角色 A',
      ),
    /同名/,
  );
  const normalized = validateSettingFiles([{ name: 'lore/a.md', content: '  内容\r\n二  ' }], '角色 A');
  assert.equal(normalized[0].name, 'a.md');
  assert.equal(normalized[0].content, '内容\n二');
  assert.equal(normalized[0].chars, 4);
  assert.equal(normalized[0].size, Buffer.byteLength('内容\n二', 'utf8'));
});

test('两个角色的校验与更新时保留旧文件', () => {
  const existing = validateCharacters([
    { id: 'A', name: '甲', files: [{ name: 'a.md', content: '甲方设定' }] },
    { id: 'B', name: '乙', files: [{ name: 'b.txt', content: '乙方设定' }] },
  ]);
  assert.equal(existing.length, 2);
  assert.equal(existing[0].files[0].content, '甲方设定');
  assert.throws(
    () => validateCharacters([{ id: 'A', name: '甲' }, { id: 'B', name: '乙' }]),
    /至少需要上传 1 份/,
  );
  assert.throws(
    () =>
      validateCharacters([
        { id: 'A', name: '同名', files: [{ name: 'a.md', content: 'x' }] },
        { id: 'B', name: '同名', files: [{ name: 'b.md', content: 'y' }] },
      ]),
    /名字不能相同/,
  );
  const updated = validateCharacters(
    [
      { id: 'B', name: '乙二' },
      { id: 'A', name: '甲二' },
    ],
    { existing },
  );
  assert.deepEqual(updated.map((c) => c.id), ['A', 'B']);
  assert.equal(updated[0].name, '甲二');
  assert.equal(updated[1].name, '乙二');
  assert.equal(updated[0].files[0].chars, existing[0].files[0].chars);
  assert.throws(
    () =>
      validateCharacters(
        [
          { id: 'A', name: '甲', files: [] },
          { id: 'B', name: '乙' },
        ],
        { existing },
      ),
    /至少需要上传 1 份/,
  );
});

test('API 端点自动补全且幂等', () => {
  const cases = [
    ['openai', 'https://api.example.com', 'https://api.example.com/v1/chat/completions'],
    ['openai', 'https://api.example.com/v1', 'https://api.example.com/v1/chat/completions'],
    [
      'openai',
      'https://api.example.com/v1/chat/completions',
      'https://api.example.com/v1/chat/completions',
    ],
    ['openai', 'https://api.example.com/api/v1/', 'https://api.example.com/api/v1/chat/completions'],
    ['anthropic', 'https://api.example.com', 'https://api.example.com/v1/messages'],
    ['anthropic', 'https://api.example.com/v1', 'https://api.example.com/v1/messages'],
    ['anthropic', 'https://api.example.com/v1/messages', 'https://api.example.com/v1/messages'],
    ['anthropic', 'https://api.example.com/gateway/v1', 'https://api.example.com/gateway/v1/messages'],
  ];
  for (const [format, input, expected] of cases) {
    assert.equal(resolveEndpoint(format, input), expected);
    assert.equal(resolveEndpoint(format, expected), expected);
  }
  assert.equal(
    resolveModelsEndpoint('openai', 'https://api.example.com/v1'),
    'https://api.example.com/v1/models',
  );
  assert.equal(
    resolveModelsEndpoint('anthropic', 'https://api.example.com/v1/messages'),
    'https://api.example.com/v1/models',
  );
});

function promptFixture(overrides = {}) {
  const messages = Array.from({ length: 12 }, (_, i) => ({
    seq: i + 1,
    round: Math.floor(i / 2) + 1,
    speaker: i % 2 === 0 ? 'A' : 'B',
    name: i % 2 === 0 ? '林夏' : '沈砚',
    content: `第${i + 1}句。`,
    createdAt: '2026-01-01T00:00:00.000Z',
  }));
  const job = {
    scenario: '雨夜旧书店',
    settings: { ...DEFAULT_ADVANCED, memory: true },
    messages,
    memory: { summary: '摘要：此前两人在车站告别。', through: 2 },
    characters: [
      { id: 'A', name: '林夏', files: [{ name: 'a.md', content: 'A 的设定' }] },
      { id: 'B', name: '沈砚', files: [{ name: 'b.txt', content: 'B 的设定' }] },
    ],
    ...overrides,
  };
  return job;
}

test('对话消息从当前角色视角构造，严格交替且不会丢掉未摘要的历史', () => {
  const job = promptFixture();
  const speakerA = job.characters[0];
  const speakerB = job.characters[1];

  // 对于角色 A：自己的话是 assistant，对方的话是 user。memory.through=2，
  // 因此尚未被摘要的历史从第 3 句（index 2）开始。
  const messages = buildDialogueMessages(job, speakerA, speakerB);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[messages.length - 1].role, 'user');
  for (let i = 0; i < messages.length; i += 1) {
    assert.equal(messages[i].role, i % 2 === 0 ? 'user' : 'assistant');
    assert.ok(messages[i].content.trim().length > 0);
  }
  // 角色 A 自己的上一句是 assistant，因此开头会补一条 user 引导。
  assert.match(messages[0].content, /此前已经发生的对话/);
  assert.ok(messages.some((m) => m.role === 'assistant' && m.content.includes('第3句')));
  assert.ok(messages.some((m) => m.role === 'user' && m.content.includes('【沈砚】') && m.content.includes('第4句')));
  assert.match(messages[messages.length - 1].content, /现在轮到你——「林夏」——发言/);
  assert.ok(!messages.some((m) => m.content.includes('第1句')));
  assert.ok(!messages.some((m) => m.content.includes('第2句')));

  const memoryOff = promptFixture({ settings: { ...DEFAULT_ADVANCED, memory: false } });
  const offMessages = buildDialogueMessages(memoryOff, speakerA, speakerB);
  assert.ok(offMessages.some((m) => m.content.includes('第1句')));
  assert.ok(offMessages.some((m) => m.content.includes('第12句')));

  const firstTurnJob = promptFixture({ messages: [], memory: { summary: '', through: 0 } });
  const first = buildDialogueMessages(firstTurnJob, speakerB, speakerA);
  assert.equal(first.length, 1);
  assert.equal(first[0].role, 'user');
  assert.match(first[0].content, /请你以「沈砚」的身份先开口/);

  const fullPrompt = buildCharacterSystemPrompt(job, speakerA, speakerB);
  assert.match(fullPrompt, /雨夜旧书店/);
  assert.match(fullPrompt, /A 的设定/);
  assert.match(fullPrompt, /长期记忆/);
  assert.match(fullPrompt, /摘要：此前两人在车站告别/);
  assert.ok(!fullPrompt.includes('B 的设定'));
});

test('token 预算裁剪历史并保持严格交替', () => {
  const longMessages = Array.from({ length: 20 }, (_, i) => ({
    seq: i + 1,
    round: Math.floor(i / 2) + 1,
    speaker: i % 2 === 0 ? 'A' : 'B',
    name: i % 2 === 0 ? '林夏' : '沈砚',
    content: `第${i + 1}句：${'雨'.repeat(120)}`,
    createdAt: '2026-01-01T00:00:00.000Z',
  }));
  const job = promptFixture({
    messages: longMessages,
    memory: { summary: '旧摘要', through: 0 },
    settings: { ...DEFAULT_ADVANCED, contextWindow: 4096, maxTokens: 256, memory: true },
  });
  const speakerA = job.characters[0];
  const speakerB = job.characters[1];
  const built = buildDialogueMessages(job, speakerA, speakerB, { start: 0, tokenBudget: 600 });
  assert.ok(built.length > 0);
  assert.ok(estimateWireMessagesTokens(built) <= 600);
  assert.equal(built[0].role, 'user');
  assert.equal(built[built.length - 1].role, 'user');
  for (let i = 0; i < built.length; i += 1) {
    assert.equal(built[i].role, i % 2 === 0 ? 'user' : 'assistant');
  }
  assert.ok(built.some((m) => m.content.includes('第20句')));
  assert.ok(!built.some((m) => m.content.includes('第1句')));
  assert.match(built[built.length - 1].content, /现在轮到你——「林夏」——发言/);

  const cut = findCompressionCut(job, 600);
  assert.ok(cut > 0 && cut <= 19);
  const end = chooseSummaryEnd(job, cut, 2000);
  assert.ok(end > 0 && end <= cut);
});

test('模型回复清理与长期记忆清理', () => {
  assert.equal(cleanModelReply('林夏：雨还在下。', '林夏'), '雨还在下。');
  assert.equal(cleanModelReply('林夏: “嗯。”', '林夏'), '“嗯。”');
  assert.equal(cleanModelReply('【林夏】\n我抬头。', '林夏'), '我抬头。');
  assert.equal(cleanModelReply('```markdown\n林夏：你好。\n```', '林夏'), '你好。');
  assert.equal(cleanModelReply('   ', '林夏'), '');
  assert.equal(cleanModelReply('**林夏**：转身。', '林夏'), '转身。');
  // 只清理开头，不误伤正文。
  assert.equal(cleanModelReply('她说：“林夏：这个名字真好听。”', '林夏'), '她说：“林夏：这个名字真好听。”');

  assert.equal(cleanMemorySummary('长期记忆：两人相遇。'), '两人相遇。');
  assert.equal(cleanMemorySummary('【更新后的长期记忆】\n两人约定再见。'), '两人约定再见。');
  assert.equal(cleanMemorySummary('```\n两人约定再见。\n```'), '两人约定再见。');
});

test('70% token 预算与默认设置保持一致', () => {
  assert.equal(CONTEXT_BUDGET_RATIO, 0.7);
  assert.equal(DEFAULT_ADVANCED.contextWindow, CONTEXT_WINDOW_DEFAULT);
  assert.equal(DEFAULT_ADVANCED.contextWindow, 32768);
  assert.equal(DEFAULT_ADVANCED.memory, true);
  assert.equal(promptTokenBudget(DEFAULT_ADVANCED), 22937);
  assert.equal(inputTokenBudget(100000, 1000), 70000);
  assert.equal(inputTokenBudget(4096, 800), 2867);
  assert.equal(inputTokenBudget(4096, 4000), 0);
  assert.equal(estimateTokens('雨夜旧书店'), 6);
  assert.equal(estimateTokens('hello'), 2);
});

test('会话 Cookie：记住登录 30 天，未记住时为浏览器会话 Cookie', () => {
  assert.equal(
    sessionCookie('rp_session', 'token-1', 30 * 24 * 60 * 60),
    'rp_session=token-1; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000',
  );
  assert.equal(
    sessionCookie('rp_session', 'token-2', null),
    'rp_session=token-2; Path=/; HttpOnly; SameSite=Lax',
  );
  assert.equal(
    sessionCookie('rp_session', '', 0),
    'rp_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
  );
});

test('浏览器语言映射到 12 种支持语言', () => {
  assert.equal(detectLocale(['zh-CN', 'en']), 'zh-CN');
  assert.equal(detectLocale(['zh-TW']), 'zh-TW');
  assert.equal(detectLocale(['zh-Hant-HK']), 'zh-TW');
  assert.equal(detectLocale(['en-US']), 'en');
  assert.equal(detectLocale(['ja-JP']), 'ja');
  assert.equal(detectLocale(['ko-KR']), 'ko');
  assert.equal(detectLocale(['es-MX']), 'es');
  assert.equal(detectLocale(['fr-FR']), 'fr');
  assert.equal(detectLocale(['de-DE']), 'de');
  assert.equal(detectLocale(['pt-BR']), 'pt');
  assert.equal(detectLocale(['ru-RU']), 'ru');
  assert.equal(detectLocale(['ar-SA']), 'ar');
  assert.equal(detectLocale(['hi-IN']), 'hi');
  assert.equal(detectLocale(['xx-YY']), 'en');
});
