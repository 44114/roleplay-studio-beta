import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ALT_TEST_KEY,
  TEST_KEY,
  TEST_MODEL,
  collectSse,
  delay,
  finalStatusEvent,
  requestJson,
  startAppServer,
  startMockProvider,
  validSetupBody,
  waitForJob,
} from './helpers.mjs';

test('Roleplay Studio 完整流程', { timeout: 120_000 }, async (t) => {
  const mock = await startMockProvider();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mujian-e2e-'));
  let app = null;
  let cookie = null;
  let openAiJobId = null;
  let openAiScenario = null;

  try {
    app = await startAppServer({ dataDir });

    await t.test('静态页面与未初始化状态', async () => {
      const page = await fetch(`${app.baseUrl}/`);
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.doesNotMatch(html, /幕间/);
      assert.match(html, /初始化/);
      assert.match(html, /data-i18n/);
      for (const localeCode of ['en', 'zh-TW', 'es', 'fr', 'de', 'pt', 'ja', 'ko', 'ru', 'ar', 'hi']) {
        const localeResponse = await fetch(`${app.baseUrl}/locales/${localeCode}.json`);
        assert.equal(localeResponse.status, 200, `locale ${localeCode} status`);
        assert.match(localeResponse.headers.get('content-type'), /application\/json/);
        const locale = await localeResponse.json();
        assert.equal(typeof locale['角色 A'], 'string', `locale ${localeCode} has UI keys`);
      }
      const enLocale = await (await fetch(`${app.baseUrl}/locales/en.json`)).json();
      assert.equal(enLocale['角色 A'], 'Character A');
      const i18n = await fetch(`${app.baseUrl}/i18n.js`);
      assert.equal(i18n.status, 200);
      assert.match(html, /<title>Login<\/title>/);
      const loginSection = html.match(/<main id="view-login"[\s\S]*?<\/main>/)?.[0];
      assert.ok(loginSection, '页面应包含登录视图');
      const loginText = loginSection
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      assert.equal(loginText, 'Login Username Password Remember me Login');
      assert.doesNotMatch(loginSection, /login-aside|login-card|login-quote|显示密码/);
      assert.match(html, /id="settings-username-form"/);
      assert.match(html, /id="settings-new-username"/);
      assert.match(html, /id="settings-username-password"/);
      assert.doesNotMatch(html, /用户名不可修改/);
      const css = await fetch(`${app.baseUrl}/styles.css`);
      assert.equal(css.status, 200);
      assert.match(css.headers.get('content-type'), /text\/css/);
      const boot = await requestJson(app.baseUrl, '/api/bootstrap');
      assert.equal(boot.status, 200);
      assert.equal(boot.data.initialized, false);
      assert.equal(boot.data.authenticated, false);
      assert.equal(boot.data.user, null);
    });

    await t.test('初始化请求的各项校验与上传限制', async () => {
      const postSetup = (body) =>
        requestJson(app.baseUrl, '/api/setup', { method: 'POST', body });

      const tooMany = validSetupBody(mock.baseUrl);
      tooMany.characters[0].files = Array.from({ length: 11 }, (_, i) => ({
        name: `lore-${i}.md`,
        content: `第 ${i} 份设定`,
      }));
      let res = await postSetup(tooMany);
      assert.equal(res.status, 400);
      assert.match(res.data.error, /最多上传 10 份/);

      const badExt = validSetupBody(mock.baseUrl);
      badExt.characters[1].files[0].name = 'shenyan.pdf';
      res = await postSetup(badExt);
      assert.equal(res.status, 400);
      assert.match(res.data.error, /仅支持 \.md 和 \.txt/);

      const noFiles = validSetupBody(mock.baseUrl);
      noFiles.characters[0].files = [];
      res = await postSetup(noFiles);
      assert.equal(res.status, 400);
      assert.match(res.data.error, /至少需要上传 1 份/);

      const noKey = validSetupBody(mock.baseUrl);
      noKey.api.apiKey = '';
      res = await postSetup(noKey);
      assert.equal(res.status, 400);
      assert.match(res.data.error, /API Key/);

      const sameNames = validSetupBody(mock.baseUrl);
      sameNames.characters[1].name = sameNames.characters[0].name;
      res = await postSetup(sameNames);
      assert.equal(res.status, 400);
      assert.match(res.data.error, /名字不能相同/);

      const badEndpoint = validSetupBody(mock.baseUrl);
      badEndpoint.api.endpoint = 'not-a-valid-url';
      res = await postSetup(badEndpoint);
      assert.equal(res.status, 400);
      assert.match(res.data.error, /合法的 URL/);

      const badFormat = validSetupBody(mock.baseUrl);
      badFormat.api.format = 'gemini';
      res = await postSetup(badFormat);
      assert.equal(res.status, 400);
      assert.match(res.data.error, /OpenAI Chat Completions 或 Anthropic Messages/);

      const boot = await requestJson(app.baseUrl, '/api/bootstrap');
      assert.equal(boot.data.initialized, false);
    });

    await t.test('完成初始化：密钥与设定内容不回传浏览器', async () => {
      const res = await requestJson(app.baseUrl, '/api/setup', {
        method: 'POST',
        body: validSetupBody(mock.baseUrl),
      });
      assert.equal(res.status, 200);
      assert.equal(res.data.ok, true);
      cookie = res.cookie;
      assert.ok(cookie?.startsWith('rp_session='));
      assert.ok(
        res.headers
          .getSetCookie()
          .some((value) => value.startsWith('rp_session=') && /Max-Age=2592000/.test(value)),
      );
      assert.ok(
        res.headers.getSetCookie().some((value) => /HttpOnly/i.test(value) && /SameSite=Lax/i.test(value)),
      );
      const settings = res.data.settings;
      assert.equal(settings.username, 'tester');
      assert.equal(settings.api.format, 'openai');
      assert.equal(settings.api.endpoint, `${mock.baseUrl}/v1/chat/completions`);
      assert.equal(settings.api.resolvedEndpoint, settings.api.endpoint);
      assert.equal(settings.api.model, TEST_MODEL);
      assert.equal(settings.api.hasApiKey, true);
      assert.deepEqual(
        settings.characters.map((c) => c.name),
        ['林夏', '沈砚'],
      );
      assert.deepEqual(
        settings.characters[0].files.map((file) => file.name),
        ['linxia.md', 'habits.txt'],
      );
      assert.ok(!res.text.includes(TEST_KEY));
      assert.ok(!res.text.includes('ROLE-A-SECRET'));
      assert.ok(!res.text.includes('ROLE-B-SECRET'));

      const again = await requestJson(app.baseUrl, '/api/setup', {
        method: 'POST',
        body: validSetupBody(mock.baseUrl),
      });
      assert.equal(again.status, 409);
      assert.match(again.data.error, /已经初始化/);

      const configStat = await stat(path.join(dataDir, 'config.json'));
      assert.equal(configStat.mode & 0o777, 0o600);
      const jobsStat = await stat(path.join(dataDir, 'jobs'));
      assert.equal(jobsStat.mode & 0o777, 0o700);
      const sessionsStat = await stat(path.join(dataDir, 'sessions.json'));
      assert.equal(sessionsStat.mode & 0o777, 0o600);
    });

    await t.test('登录态保护与模型列表查询', async () => {
      let res = await requestJson(app.baseUrl, '/api/settings');
      assert.equal(res.status, 401);
      res = await requestJson(app.baseUrl, '/api/jobs');
      assert.equal(res.status, 401);
      res = await requestJson(app.baseUrl, '/api/settings', { cookie });
      assert.equal(res.status, 200);
      assert.ok(!res.text.includes(TEST_KEY));
      assert.ok(!res.text.includes('ROLE-A-SECRET'));

      res = await requestJson(app.baseUrl, '/api/models', {
        method: 'POST',
        body: { format: 'openai', endpoint: `${mock.baseUrl}/v1` },
      });
      assert.equal(res.status, 401);

      res = await requestJson(app.baseUrl, '/api/models', {
        method: 'POST',
        cookie,
        body: { format: 'openai', endpoint: `${mock.baseUrl}/v1` },
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.data.models, ['claude-mock', 'mock-fast', 'mock-model']);
      assert.ok(mock.state.modelsCalls >= 1);

      const boot = await requestJson(app.baseUrl, '/api/bootstrap', { cookie });
      assert.equal(boot.data.initialized, true);
      assert.equal(boot.data.authenticated, true);
      assert.equal(boot.data.user.username, 'tester');
      assert.equal(boot.data.settings.api.hasApiKey, true);

      const jobs = await requestJson(app.baseUrl, '/api/jobs', { cookie });
      assert.deepEqual(jobs.data.jobs, []);
    });

    await t.test('OpenAI Chat Completions：创建任务与 SSE 流式生成', async () => {
      mock.state.resetStats();
      mock.state.failDialogue = false;
      mock.state.failSummary = false;
      mock.state.delayMs = 100;
      openAiScenario = '雨夜的旧书店，一封迟到十年的信。';
      const start = await requestJson(app.baseUrl, '/api/jobs', {
        method: 'POST',
        cookie,
        body: {
          rounds: 2,
          scenario: openAiScenario,
          advanced: { temperature: 0.8, maxTokens: 320, contextWindow: 8192, memory: false },
        },
      });
      assert.equal(start.status, 201);
      const job = start.data.job;
      openAiJobId = job.id;
      assert.equal(job.status, 'running');
      assert.equal(job.rounds, 2);
      assert.equal(job.messages.length, 0);
      assert.deepEqual(
        job.characters.map((c) => c.name),
        ['林夏', '沈砚'],
      );
      assert.equal(job.settings.temperature, 0.8);
      assert.equal(job.settings.contextWindow, 8192);
      assert.equal(job.settings.memory, false);

      const events = await collectSse(app.baseUrl, `/api/jobs/${job.id}/events`, cookie);
      assert.equal(events[0].event, 'snapshot');
      const snapshot = events[0].data;
      assert.equal(snapshot.id, job.id);
      assert.ok(Array.isArray(snapshot.messages));
      const liveMessages = events.filter((event) => event.event === 'message').map((event) => event.data);
      // 正常情况下应能看到实时 message 事件；即使极快完成，也要有完整记录。
      assert.ok(liveMessages.length > 0, '应至少收到一条实时 message 事件');

      const final = finalStatusEvent(events);
      assert.ok(final, '应收到最终状态事件');
      assert.equal(final.data.status, 'completed');
      assert.equal(final.data.messagesCount, 4);
      assert.equal(final.data.roundsCompleted, 2);
      assert.equal(final.data.usage.calls, 4);

      const jobRes = await requestJson(app.baseUrl, `/api/jobs/${job.id}`, { cookie });
      assert.equal(jobRes.status, 200);
      const full = jobRes.data.job;
      assert.equal(full.status, 'completed');
      assert.equal(full.messages.length, 4);
      assert.deepEqual(
        full.messages.map((message) => message.seq),
        [1, 2, 3, 4],
      );
      assert.deepEqual(
        full.messages.map((message) => message.speaker),
        ['A', 'B', 'A', 'B'],
      );
      assert.deepEqual(
        full.messages.map((message) => message.name),
        ['林夏', '沈砚', '林夏', '沈砚'],
      );
      assert.deepEqual(
        full.messages.map((message) => message.round),
        [1, 1, 2, 2],
      );
      assert.ok(full.messages.every((message) => message.content.trim().length > 0));
      assert.equal(full.usage.calls, 4);
      assert.equal(full.usage.inputTokens, 52);
      assert.equal(full.usage.outputTokens, 36);
      assert.equal(full.memory.summary, '');

      assert.equal(mock.state.dialogueCalls, 4);
      assert.equal(mock.state.summaryCalls, 0);
      assert.equal(mock.state.requests.length, 4);
      assert.ok(mock.state.requests.every((request) => request.format === 'openai' && !request.summary));
      assert.deepEqual(
        mock.state.requests.map((request) => request.speaker),
        ['林夏', '沈砚', '林夏', '沈砚'],
      );
      assert.deepEqual(mock.state.errors, []);

      assert.ok(!JSON.stringify(full).includes(TEST_KEY));
      assert.ok(!JSON.stringify(full).includes('ROLE-A-SECRET'));
      assert.ok(!JSON.stringify(full).includes('ROLE-B-SECRET'));

      const history = await requestJson(app.baseUrl, '/api/jobs', { cookie });
      const summary = history.data.jobs.find((entry) => entry.id === job.id);
      assert.ok(summary);
      assert.equal(summary.status, 'completed');
      assert.equal(summary.roundsCompleted, 2);
      assert.ok(!JSON.stringify(history.data).includes('ROLE-A-SECRET'));
      mock.state.delayMs = 0;
    });

    await t.test('导出 Markdown / TXT / JSON', async () => {
      const base = app.baseUrl;
      const mdRes = await fetch(`${base}/api/jobs/${openAiJobId}/export?format=md`, {
        headers: { cookie },
      });
      assert.equal(mdRes.status, 200);
      assert.match(mdRes.headers.get('content-type'), /text\/markdown/);
      assert.match(mdRes.headers.get('content-disposition'), /attachment; filename="roleplay-job_.*\.md"/);
      const md = await mdRes.text();
      assert.match(md, /# 角色对话记录/);
      assert.match(md, /林夏 × 沈砚/);
      assert.ok(md.includes(openAiScenario));
      assert.match(md, /### 第 1 轮/);
      assert.match(md, /### 第 2 轮/);
      assert.match(md, /OpenAI Chat Completions/);

      const txtRes = await fetch(`${base}/api/jobs/${openAiJobId}/export?format=txt`, {
        headers: { cookie },
      });
      assert.equal(txtRes.status, 200);
      assert.match(txtRes.headers.get('content-type'), /text\/plain/);
      const txt = await txtRes.text();
      assert.match(txt, /\[第 1 轮\]/);
      assert.ok(txt.includes(openAiScenario));

      const enMdRes = await fetch(`${base}/api/jobs/${openAiJobId}/export?format=md`, {
        headers: { cookie, 'accept-language': 'en-US' },
      });
      const enMd = await enMdRes.text();
      assert.match(enMd, /# Character dialogue records/);
      assert.match(enMd, /## Scene/);
      assert.match(enMd, /### Round 1/);

      const jsonRes = await fetch(`${base}/api/jobs/${openAiJobId}/export?format=json`, {
        headers: { cookie },
      });
      assert.equal(jsonRes.status, 200);
      const jsonText = await jsonRes.text();
      const exported = JSON.parse(jsonText);
      assert.equal(exported.id, openAiJobId);
      assert.equal(exported.messages.length, 4);
      assert.ok(!jsonText.includes(TEST_KEY));
      assert.ok(!jsonText.includes('ROLE-A-SECRET'));
      assert.ok(!Object.hasOwn(exported.characters[0].files[0], 'content'));
      assert.ok(!Object.hasOwn(exported.api, 'apiKey'));

      const badFormat = await fetch(`${base}/api/jobs/${openAiJobId}/export?format=pdf`, {
        headers: { cookie },
      });
      assert.equal(badFormat.status, 400);
      const noAuth = await fetch(`${base}/api/jobs/${openAiJobId}/export?format=md`);
      assert.equal(noAuth.status, 401);
    });

    await t.test('删除已完成的对话', async () => {
      let res = await requestJson(app.baseUrl, `/api/jobs/${openAiJobId}`, { method: 'DELETE' });
      assert.equal(res.status, 401);
      res = await requestJson(app.baseUrl, `/api/jobs/${openAiJobId}`, {
        method: 'DELETE',
        cookie,
      });
      assert.equal(res.status, 200);
      res = await requestJson(app.baseUrl, `/api/jobs/${openAiJobId}`, { cookie });
      assert.equal(res.status, 404);
      res = await requestJson(app.baseUrl, `/api/jobs/${openAiJobId}/export?format=md`, { cookie });
      assert.equal(res.status, 404);
    });

    await t.test('接口失败时暂停，修复后从断点继续', async () => {
      mock.state.resetStats();
      mock.state.failDialogue = true;
      mock.state.failSummary = false;
      mock.state.delayMs = 0;
      const start = await requestJson(app.baseUrl, '/api/jobs', {
        method: 'POST',
        cookie,
        body: {
          rounds: 3,
          scenario: '清晨的站台，雾气很重。',
          advanced: { memory: false },
        },
      });
      assert.equal(start.status, 201);
      const jobId = start.data.job.id;
      const pausedEvents = await collectSse(app.baseUrl, `/api/jobs/${jobId}/events`, cookie);
      const pausedFinal = finalStatusEvent(pausedEvents);
      assert.ok(pausedFinal);
      assert.equal(pausedFinal.data.status, 'paused');
      assert.match(pausedFinal.data.pauseReason, /HTTP 401/);

      const paused = await requestJson(app.baseUrl, `/api/jobs/${jobId}`, { cookie });
      assert.equal(paused.data.job.status, 'paused');
      assert.match(paused.data.job.pauseReason, /HTTP 401/);
      assert.equal(paused.data.job.messages.length, 0);
      assert.equal(mock.state.dialogueCalls, 0);

      mock.state.failDialogue = false;
      const resume = await requestJson(app.baseUrl, `/api/jobs/${jobId}/resume`, {
        method: 'POST',
        cookie,
      });
      assert.equal(resume.status, 200);
      const resumedEvents = await collectSse(app.baseUrl, `/api/jobs/${jobId}/events`, cookie);
      const resumedFinal = finalStatusEvent(resumedEvents);
      assert.ok(resumedFinal);
      assert.equal(resumedFinal.data.status, 'completed');

      const done = await requestJson(app.baseUrl, `/api/jobs/${jobId}`, { cookie });
      assert.equal(done.data.job.status, 'completed');
      assert.equal(done.data.job.messages.length, 6);
      assert.deepEqual(
        done.data.job.messages.map((message) => message.seq),
        [1, 2, 3, 4, 5, 6],
      );
      assert.equal(mock.state.dialogueCalls, 6);
      assert.deepEqual(mock.state.errors, []);
    });

    await t.test('停止后继续，同一时间只允许一场进行中的对话', async () => {
      mock.state.resetStats();
      mock.state.failDialogue = false;
      mock.state.failSummary = false;
      mock.state.delayMs = 220;
      const start = await requestJson(app.baseUrl, '/api/jobs', {
        method: 'POST',
        cookie,
        body: {
          rounds: 4,
          scenario: '午后的图书馆，一本没有署名的日记。',
          advanced: { memory: false },
        },
      });
      assert.equal(start.status, 201);
      const jobId = start.data.job.id;
      const ssePromise = collectSse(app.baseUrl, `/api/jobs/${jobId}/events`, cookie);
      await delay(70);

      const conflict = await requestJson(app.baseUrl, '/api/jobs', {
        method: 'POST',
        cookie,
        body: { rounds: 2, scenario: '另一场对话', advanced: { memory: false } },
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.data.jobId, jobId);

      const delRunning = await requestJson(app.baseUrl, `/api/jobs/${jobId}`, {
        method: 'DELETE',
        cookie,
      });
      assert.equal(delRunning.status, 409);

      const cancel = await requestJson(app.baseUrl, `/api/jobs/${jobId}/cancel`, {
        method: 'POST',
        cookie,
      });
      assert.equal(cancel.status, 200);
      assert.equal(cancel.data.job.status, 'cancelled');

      const events = await ssePromise;
      const cancelledFinal = finalStatusEvent(events);
      assert.ok(cancelledFinal);
      assert.equal(cancelledFinal.data.status, 'cancelled');
      assert.equal(cancelledFinal.data.messagesCount, 0);

      mock.state.delayMs = 0;
      const resume = await requestJson(app.baseUrl, `/api/jobs/${jobId}/resume`, {
        method: 'POST',
        cookie,
      });
      assert.equal(resume.status, 200);
      const resumedEvents = await collectSse(app.baseUrl, `/api/jobs/${jobId}/events`, cookie);
      const final = finalStatusEvent(resumedEvents);
      assert.ok(final);
      assert.equal(final.data.status, 'completed');

      const done = await requestJson(app.baseUrl, `/api/jobs/${jobId}`, { cookie });
      assert.equal(done.data.job.messages.length, 8);
      assert.equal(new Set(done.data.job.messages.map((message) => message.seq)).size, 8);
      assert.equal(mock.state.dialogueCalls, 8);
      assert.deepEqual(mock.state.errors, []);
    });

    await t.test('修改为 Anthropic Messages、更换 API Key、更新角色设定', async () => {
      let res = await requestJson(app.baseUrl, '/api/settings/api', {
        method: 'PUT',
        cookie,
        body: {
          format: 'anthropic',
          endpoint: `${mock.baseUrl}/v1`,
          model: 'mock-fast',
          apiKey: ALT_TEST_KEY,
        },
      });
      assert.equal(res.status, 200);
      assert.equal(res.data.settings.api.format, 'anthropic');
      assert.equal(res.data.settings.api.endpoint, `${mock.baseUrl}/v1/messages`);
      assert.equal(res.data.settings.api.model, 'mock-fast');
      assert.equal(res.data.settings.api.hasApiKey, true);
      assert.ok(!res.text.includes(TEST_KEY));
      assert.ok(!res.text.includes(ALT_TEST_KEY));

      const modelsBefore = mock.state.modelsCalls;
      res = await requestJson(app.baseUrl, '/api/models', {
        method: 'POST',
        cookie,
        body: { format: 'anthropic', endpoint: `${mock.baseUrl}/v1` },
      });
      assert.equal(res.status, 200);
      assert.ok(mock.state.modelsCalls > modelsBefore);

      res = await requestJson(app.baseUrl, '/api/settings/characters', {
        method: 'PUT',
        cookie,
        body: {
          characters: [
            { id: 'A', name: '林夏' },
            { id: 'B', name: '沈砚之' },
          ],
        },
      });
      assert.equal(res.status, 200);
      assert.equal(res.data.settings.characters[0].name, '林夏');
      assert.equal(res.data.settings.characters[1].name, '沈砚之');
      assert.equal(res.data.settings.characters[0].files.length, 2);
      assert.equal(res.data.settings.characters[1].files.length, 1);

      const replacementFile = {
        name: 'linxia-v2.md',
        content: 'ROLE-A-NEW-SECRET：林夏的新设定，风格更明快。',
      };
      res = await requestJson(app.baseUrl, '/api/settings/characters', {
        method: 'PUT',
        cookie,
        body: {
          characters: [
            { id: 'A', name: '林夏', files: [replacementFile] },
            { id: 'B', name: '沈砚之' },
          ],
        },
      });
      assert.equal(res.status, 200);
      assert.deepEqual(
        res.data.settings.characters[0].files.map((file) => file.name),
        ['linxia-v2.md'],
      );
      assert.equal(res.data.settings.characters[1].files.length, 1);
      assert.ok(!res.text.includes('ROLE-A-NEW-SECRET'));
      assert.ok(!res.text.includes('ROLE-A-SECRET'));

      const tooManyFiles = Array.from({ length: 11 }, (_, i) => ({
        name: `x-${i}.txt`,
        content: `内容 ${i}`,
      }));
      res = await requestJson(app.baseUrl, '/api/settings/characters', {
        method: 'PUT',
        cookie,
        body: {
          characters: [
            { id: 'A', name: '林夏', files: tooManyFiles },
            { id: 'B', name: '沈砚之' },
          ],
        },
      });
      assert.equal(res.status, 400);
      assert.match(res.data.error, /最多上传 10 份/);

      res = await requestJson(app.baseUrl, '/api/settings/characters', {
        method: 'PUT',
        cookie,
        body: {
          characters: [
            { id: 'A', name: '林夏', files: [] },
            { id: 'B', name: '沈砚之' },
          ],
        },
      });
      assert.equal(res.status, 400);
      assert.match(res.data.error, /至少需要上传 1 份/);

      res = await requestJson(app.baseUrl, '/api/settings/characters', {
        method: 'PUT',
        cookie,
        body: {
          characters: [
            { id: 'A', name: '同名' },
            { id: 'B', name: '同名' },
          ],
        },
      });
      assert.equal(res.status, 400);
      assert.match(res.data.error, /名字不能相同/);

      res = await requestJson(app.baseUrl, '/api/settings', { cookie });
      assert.equal(res.data.settings.characters[1].name, '沈砚之');
    });

    await t.test('Anthropic Messages：按 70% token 预算自动压缩长期记忆', async () => {
      mock.state.resetStats();
      mock.state.failDialogue = false;
      mock.state.failSummary = false;
      mock.state.delayMs = 0;
      const start = await requestJson(app.baseUrl, '/api/jobs', {
        method: 'POST',
        cookie,
        body: {
          rounds: 20,
          scenario: '下雪的清晨，两人在即将关闭的车站告别。',
          advanced: { temperature: 1.2, maxTokens: 64, contextWindow: 2048, memory: true },
        },
      });
      assert.equal(start.status, 201);
      const jobId = start.data.job.id;
      const events = await collectSse(app.baseUrl, `/api/jobs/${jobId}/events`, cookie);
      const final = finalStatusEvent(events);
      assert.ok(final);
      assert.equal(final.data.status, 'completed');
      assert.equal(final.data.messagesCount, 40);

      const jobRes = await requestJson(app.baseUrl, `/api/jobs/${jobId}`, { cookie });
      const job = jobRes.data.job;
      assert.equal(job.status, 'completed');
      assert.equal(job.messages.length, 40);
      assert.equal(job.settings.memory, true);
      assert.equal(job.settings.contextWindow, 2048);
      assert.equal(job.messages[1].name, '沈砚之');
      const summaryCalls = mock.state.summaryCalls;
      assert.ok(summaryCalls >= 1, '上下文达到预算后应自动压缩');
      assert.equal(job.usage.calls, 40 + summaryCalls);
      assert.equal(job.usage.inputTokens, (40 + summaryCalls) * 13);
      assert.equal(job.usage.outputTokens, (40 + summaryCalls) * 9);
      assert.ok(job.memory.through > 0);
      assert.ok(job.memory.through < 40);
      assert.match(job.memory.summary, /第 \d+ 版长期记忆/);

      assert.equal(mock.state.dialogueCalls, 40);
      assert.equal(mock.state.requests.length, 40 + summaryCalls);
      assert.ok(mock.state.requests.every((request) => request.format === 'anthropic'));
      assert.ok(
        mock.state.requests.every((request) => request.estimatedInputTokens <= 1433),
        '每次请求的估算输入 token 不应超过 2048 * 70%',
      );
      const summaryRequest = mock.state.requests.find((request) => request.summary);
      assert.ok(summaryRequest);
      assert.deepEqual(summaryRequest.roles, ['user']);
      assert.deepEqual(mock.state.errors, []);
      assert.ok(!JSON.stringify(job).includes(TEST_KEY));
      assert.ok(!JSON.stringify(job).includes('ROLE-A-SECRET'));
    });

    await t.test('服务重启后仍能登录并从断点继续', async () => {
      mock.state.resetStats();
      mock.state.failDialogue = false;
      mock.state.failSummary = false;
      mock.state.delayMs = 300;
      const start = await requestJson(app.baseUrl, '/api/jobs', {
        method: 'POST',
        cookie,
        body: {
          rounds: 3,
          scenario: '午夜的天台，城市灯火通明。',
          advanced: { memory: false },
        },
      });
      assert.equal(start.status, 201);
      const jobId = start.data.job.id;
      const mid = await waitForJob(
        app.baseUrl,
        jobId,
        cookie,
        (job) => job.messages.length >= 1 || job.status === 'completed',
        { timeoutMs: 10_000 },
      );
      assert.ok(mid.messages.length >= 1);
      assert.notEqual(mid.status, 'completed');

      await app.stop();
      app = await startAppServer({ dataDir });
      mock.state.delayMs = 0;

      const boot = await requestJson(app.baseUrl, '/api/bootstrap', { cookie });
      assert.equal(boot.data.authenticated, true);
      const pausedRes = await requestJson(app.baseUrl, `/api/jobs/${jobId}`, { cookie });
      assert.equal(pausedRes.status, 200);
      const paused = pausedRes.data.job;
      assert.equal(paused.status, 'paused');
      assert.match(paused.pauseReason, /服务已停止/);
      assert.ok(paused.messages.length >= 1 && paused.messages.length < 6);

      const resume = await requestJson(app.baseUrl, `/api/jobs/${jobId}/resume`, {
        method: 'POST',
        cookie,
      });
      assert.equal(resume.status, 200);
      const events = await collectSse(app.baseUrl, `/api/jobs/${jobId}/events`, cookie);
      const final = finalStatusEvent(events);
      assert.ok(final);
      assert.equal(final.data.status, 'completed');

      const done = await requestJson(app.baseUrl, `/api/jobs/${jobId}`, { cookie });
      assert.equal(done.data.job.messages.length, 6);
      assert.deepEqual(
        done.data.job.messages.map((message) => message.seq),
        [1, 2, 3, 4, 5, 6],
      );
      assert.equal(mock.state.dialogueCalls, 6);
      assert.deepEqual(mock.state.errors, []);
    });

    await t.test('修改密码、退出并重新登录', async () => {
      let res = await requestJson(app.baseUrl, '/api/settings/password', {
        method: 'POST',
        cookie,
        body: { currentPassword: 'wrong-password', newPassword: 'new-password-10' },
      });
      assert.equal(res.status, 400);
      assert.match(res.data.error, /当前密码不正确/);

      res = await requestJson(app.baseUrl, '/api/settings/password', {
        method: 'POST',
        cookie,
        body: { currentPassword: 'correct-horse-9', newPassword: 'short' },
      });
      assert.equal(res.status, 400);
      assert.match(res.data.error, /至少需要 8/);

      res = await requestJson(app.baseUrl, '/api/settings/password', {
        method: 'POST',
        cookie,
        body: { currentPassword: 'correct-horse-9', newPassword: 'new-password-10' },
      });
      assert.equal(res.status, 200);

      res = await requestJson(app.baseUrl, '/api/settings', { cookie });
      assert.equal(res.status, 200);

      const oldCookie = cookie;
      res = await requestJson(app.baseUrl, '/api/logout', { method: 'POST', cookie });
      assert.equal(res.status, 200);
      res = await requestJson(app.baseUrl, '/api/settings', { cookie: oldCookie });
      assert.equal(res.status, 401);

      res = await requestJson(app.baseUrl, '/api/login', {
        method: 'POST',
        body: { username: 'tester', password: 'correct-horse-9' },
      });
      assert.equal(res.status, 401);
      assert.match(res.data.error, /用户名或密码不正确/);

      res = await requestJson(app.baseUrl, '/api/login', {
        method: 'POST',
        body: { username: 'tester', password: 'new-password-10' },
      });
      assert.equal(res.status, 200);
      assert.ok(res.cookie?.startsWith('rp_session='));
      assert.notEqual(res.cookie, oldCookie);
      const sessionWithoutRemember = res.headers
        .getSetCookie()
        .find((value) => value.startsWith('rp_session='));
      assert.ok(sessionWithoutRemember);
      assert.doesNotMatch(sessionWithoutRemember, /Max-Age/i);
      cookie = res.cookie;
      res = await requestJson(app.baseUrl, '/api/settings', { cookie });
      assert.equal(res.status, 200);

      res = await requestJson(app.baseUrl, '/api/logout', { method: 'POST', cookie });
      assert.equal(res.status, 200);
      res = await requestJson(app.baseUrl, '/api/login', {
        method: 'POST',
        body: { username: 'tester', password: 'new-password-10', remember: true },
      });
      assert.equal(res.status, 200);
      assert.ok(res.cookie?.startsWith('rp_session='));
      const rememberedCookie = res.headers
        .getSetCookie()
        .find((value) => value.startsWith('rp_session='));
      assert.ok(rememberedCookie);
      assert.match(rememberedCookie, /HttpOnly/);
      assert.match(rememberedCookie, /SameSite=Lax/);
      assert.match(rememberedCookie, /Max-Age=2592000/);
      cookie = res.cookie;
      res = await requestJson(app.baseUrl, '/api/settings', { cookie });
      assert.equal(res.status, 200);
    });

    await t.test('设置中修改用户名，后续使用新用户名登录', async () => {
      let res = await requestJson(app.baseUrl, '/api/settings/username', {
        method: 'PUT',
        cookie,
        body: { username: 'director-lin', currentPassword: 'wrong-password' },
      });
      assert.equal(res.status, 400);
      assert.match(res.data.error, /当前密码不正确/);

      res = await requestJson(app.baseUrl, '/api/settings/username', {
        method: 'PUT',
        cookie,
        body: { username: 'x', currentPassword: 'new-password-10' },
      });
      assert.equal(res.status, 400);
      assert.match(res.data.error, /2–24/);

      res = await requestJson(app.baseUrl, '/api/settings/username', {
        method: 'PUT',
        cookie,
        body: { username: 'tester', currentPassword: 'new-password-10' },
      });
      assert.equal(res.status, 400);
      assert.match(res.data.error, /新用户名与当前用户名相同/);

      res = await requestJson(app.baseUrl, '/api/settings/username', {
        method: 'PUT',
        cookie,
        body: { username: 'director-lin', currentPassword: 'new-password-10' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.data.user.username, 'director-lin');
      assert.equal(res.data.settings.username, 'director-lin');
      assert.equal(res.data.settings.api.hasApiKey, true);
      assert.ok(!res.text.includes(ALT_TEST_KEY));
      assert.ok(!res.text.includes('new-password-10'));

      res = await requestJson(app.baseUrl, '/api/bootstrap', { cookie });
      assert.equal(res.status, 200);
      assert.equal(res.data.authenticated, true);
      assert.equal(res.data.user.username, 'director-lin');

      res = await requestJson(app.baseUrl, '/api/settings', { cookie });
      assert.equal(res.status, 200);
      assert.equal(res.data.settings.username, 'director-lin');

      res = await requestJson(app.baseUrl, '/api/login', {
        method: 'POST',
        body: { username: 'tester', password: 'new-password-10' },
      });
      assert.equal(res.status, 401);
      assert.match(res.data.error, /用户名或密码不正确/);

      res = await requestJson(app.baseUrl, '/api/login', {
        method: 'POST',
        body: { username: 'director-lin', password: 'new-password-10' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.data.user.username, 'director-lin');
      assert.ok(res.cookie?.startsWith('rp_session='));
      cookie = res.cookie;
    });

    await t.test('服务端日志与 mock 不包含密钥或设定内容', async () => {
      const output = app.output();
      assert.ok(!output.includes(TEST_KEY));
      assert.ok(!output.includes(ALT_TEST_KEY));
      assert.ok(!output.includes('ROLE-A-SECRET'));
      assert.ok(!output.includes('ROLE-A-NEW-SECRET'));
      assert.ok(!output.includes('ROLE-B-SECRET'));
      assert.ok(!output.includes('correct-horse-9'));
      assert.ok(!output.includes('new-password-10'));
      assert.deepEqual(mock.state.errors, []);
    });
  } finally {
    if (app) await app.stop().catch(() => {});
    await mock.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});
