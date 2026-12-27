/**
 * 无 dsh 依赖的本地冒烟测试：
 *   node tools/smoke.mjs
 * 覆盖保守默认规则、严格模式、输出格式、真实事件顺序的会话状态机与 Cordis 入口。
 */

import assert from 'node:assert/strict';
import { apply, defaultConfig, inject, name } from '../lib/index.js';
import { checkRequirement } from '../lib/analyzer.js';
import { normalizeConfig } from '../lib/config.js';
import { formatAnswerContext, renderPromptSection, toAskUserQuestionRequest } from '../lib/prompt.js';
import { createSessionTracker } from '../lib/session-state.js';

let passed = 0;
async function test(label, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${label}`);
  } catch (error) {
    console.error(`FAIL  ${label}\n      ${error?.stack ?? error}`);
    process.exitCode = 1;
  }
}

console.log('dsh-requirement-clarifier smoke tests');

// ---- 1. 默认模式：明确请求与过去被误报的正常请求都应完全放行 ----
const cleanCases = [
  '帮我把 C:/work/src/app.js 里的 formatDate 函数改成 ISO 格式，保存回原文件',
  '读取 README.md，用简体中文总结成 3 条要点，直接在对话里输出',
  '你好',
  '谢谢',
  '什么是 TCP 三次握手？',
  '解释一下这段代码的作用',
  '帮我把 ./docs/readme.md 翻译成英文，保存为 ./docs/readme.en.md',
  '确认删除 ./tmp/cache.txt，已备份，不用再问',
  '直接做，不用问，把 ./a.txt 的内容复制到 ./b.txt',
  '只修改 src/a.js，不要修改其他文件',
  '只修改 src/a.js，其他文件不要动',
  '不要修改其他文件，只修改 src/a.js',
  '不要改 README，只改代码',
  '只读分析，不修改任何文件',
  '不要只读分析，直接修改 src/a.js',
  '不要联网搜索，直接根据本地 README 写报告',
  '修改 src/a.js 后用中文说明，不要用英文输出',
  '不要保留原文件，直接覆盖它',
  '修正这个报告，尽量不要用英文输出',
  '不要删除这个文件，帮我看看为什么测试失败',
  '查看一下测试覆盖率',
  '帮我写一个发布说明文档',
  '检查为什么部署失败了',
  '帮我优化一下这个插件的代码',
  '清理所有旧日志',
  '分析一下这份代码',
  '帮我修复这个 bug',
  '请检查这两个插件的代码是否有问题，并整理一份修改计划',
  'Write a report about this project',
  'Please check whether the code coverage report includes all files'
];
for (const request of cleanCases) {
  await test(`proceed: ${request.slice(0, 34)}`, () => {
    const result = checkRequirement({ request });
    assert.equal(result.shouldClarify, false, `${result.reason} / ${JSON.stringify(result.questions)}`);
    assert.equal(result.decision, 'proceed');
    assert.equal(result.questions.length, 0);
    assert.equal(renderPromptSection(result, normalizeConfig()), '');
  });
}

// ---- 2. 默认只允许三类高置信问题阻塞 ----
await test('ambiguous-pronoun: 裸指代动作且无可解析对象才提问', () => {
  const r = checkRequirement({ request: '把那个删掉' });
  assert.equal(r.shouldClarify, true);
  assert.equal(r.questions[0].category, 'ambiguous-pronoun');
  assert.equal(r.questions[0].priority, 'P1');
  // “这个插件”是带名词的定语，不是裸指代。
  assert.equal(checkRequirement({ request: '帮我修复这个插件的 bug' }).shouldClarify, false);
});

await test('missing-input: 明确引用不存在的附件才提问', () => {
  const r = checkRequirement({
    request: '根据附件内容整理一份清单',
    context: { attachmentCount: 0, linkCount: 0, recentUserMessages: [] }
  });
  assert.equal(r.shouldClarify, true);
  assert.ok(r.questions.some((q) => q.category === 'missing-input'));
});

await test('contradiction: 同句内真实的约束冲突是 P0', () => {
  const r = checkRequirement({ request: '只读不要修改这个文件，但我需要你帮我改一下里面的 bug' });
  assert.equal(r.shouldClarify, true);
  assert.equal(r.questions[0].priority, 'P0');
  assert.match(r.questions[0].category, /^contradiction/);
});

await test('contradiction: 否定作用域与同句对象不误报，真正冲突仍拦截', () => {
  const clean = [
    '只读分析，不修改任何文件',
    '不要只读分析，直接修改 src/a.js',
    '不要修改其他文件，只修改 src/a.js',
    '不要联网搜索，直接根据本地 README 写报告',
    '修改 src/a.js 后用中文说明，不要用英文输出',
    '不要保留原文件，直接覆盖它',
  ];
  for (const request of clean) {
    const r = checkRequirement({ request });
    assert.equal(r.shouldClarify, false, `${request} -> ${JSON.stringify(r.questions)}`);
  }

  const realConflicts = [
    '只读分析，同时修改 src/a.js',
    '保留原文件，同时删除它',
    '请用中文输出，同时用英文输出',
  ];
  for (const request of realConflicts) {
    const r = checkRequirement({ request });
    assert.equal(r.shouldClarify, true, `${request} 应保留真实冲突`);
    assert.match(r.questions[0].category, /^contradiction/);
  }
});

// ---- 3. 旧的宽启发式默认只进 notes；strictMode 才阻塞 ----
await test('destructive-risk: 默认仅笔记，strictMode 阻塞', () => {
  const req = '把项目里所有旧文件都删掉';
  const loose = checkRequirement({ request: req }, { includeLowPriority: true });
  assert.equal(loose.shouldClarify, false);
  assert.ok(loose.notes.some((q) => q.category === 'destructive-risk'));
  const strict = checkRequirement({ request: req }, { strictMode: true });
  assert.equal(strict.shouldClarify, true);
  const q = strict.questions.find((item) => item.category === 'destructive-risk');
  assert.ok(q);
  assert.equal(q.priority, 'P0');
});

await test('external-action: 默认仅笔记，strictMode 阻塞', () => {
  const req = '帮我把结果发出去';
  const loose = checkRequirement({ request: req }, { includeLowPriority: true });
  assert.equal(loose.shouldClarify, false);
  assert.ok(loose.notes.some((q) => q.category === 'external-action'));
  const strict = checkRequirement({ request: req }, { strictMode: true });
  assert.equal(strict.shouldClarify, true);
  assert.equal(strict.questions[0].priority, 'P0');
});

await test('missing-output: 默认仅笔记，strictMode 阻塞', () => {
  const req = '帮我写一份上周工作分析报告';
  const loose = checkRequirement({ request: req }, { includeLowPriority: true });
  assert.equal(loose.shouldClarify, false);
  assert.ok(loose.notes.some((q) => q.category === 'missing-output'));
  assert.equal(checkRequirement({ request: req }, { strictMode: true }).shouldClarify, true);
});

await test('skip phrase: 默认跳过澄清，strictMode 仍保留 P0 破坏性风险', () => {
  const req = '直接做不用问，把所有旧文件全部删除';
  assert.equal(checkRequirement({ request: req }).shouldClarify, false);
  const strict = checkRequirement({ request: req }, { strictMode: true });
  assert.equal(strict.shouldClarify, true);
  assert.ok(strict.questions.some((q) => q.priority === 'P0'));
});

await test('maxQuestions / minPriority / P2 notes 在严格模式下仍有效', () => {
  const many = checkRequirement(
    { request: '直接把所有旧文件删掉，全部改一下，写一份报告，发出去' },
    { strictMode: true, maxQuestions: 2 }
  );
  assert.equal(many.questions.length, 2);
  assert.equal(many.questions[0].priority, 'P0');
  assert.equal(many.questions[1].id, 'q2');
  assert.equal(checkRequirement({ request: '帮我优化一下' }, { strictMode: true, minPriority: 'P0' }).shouldClarify, false);

  const p2 = checkRequirement(
    { request: '把 ./docs/guide.md 写得更好看一些，保存到 ./docs/guide.md' },
    { includeLowPriority: true }
  );
  assert.equal(p2.shouldClarify, false);
  assert.ok(p2.notes.some((n) => n.priority === 'P2'));
});

await test('上下文已有具体路径时不误报 missing-target（严格模式验证）', () => {
  const r = checkRequirement({
    request: '把它的格式整理一下',
    context: { recentUserMessages: ['请处理 ./src/clarifier.js'] }
  }, { strictMode: true });
  assert.equal(r.shouldClarify, false, r.reason);
});

await test('源不是 user 时跳过', () => {
  const r = checkRequirement({ request: '把那个删掉', context: { sourceKind: 'agent.inject' } });
  assert.equal(r.shouldClarify, false);
});

// ---- 4. 输出格式 ----
await test('prompt section 与原生提问载荷格式', () => {
  const r = checkRequirement({ request: '把项目里所有旧文件都删掉' }, { strictMode: true });
  const config = normalizeConfig({ strictMode: true });
  const section = renderPromptSection(r, config);
  assert.match(section, /【执行前需求检查】/);
  assert.match(section, /P0/);
  assert.match(section, /ask_user_question/);
  assert.match(section, /无法从当前上下文或仓库中推断/);
  assert.ok(section.length <= config.maxSectionChars);

  const ask = toAskUserQuestionRequest(r);
  assert.ok(Array.isArray(ask.questions));
  assert.ok(ask.questions.every((q) => q.id && q.question && Array.isArray(q.options)));
  assert.equal(toAskUserQuestionRequest(checkRequirement({ request: '你好' })), null);

  const result = checkRequirement({ request: '根据附件内容整理一份清单' });
  const text = formatAnswerContext(result, { answers: [{ id: result.questions[0].id, selected: [], custom: '不使用附件，直接说明' }] });
  assert.match(text, /不使用附件，直接说明/);
  const defaulted = formatAnswerContext(result, { answers: [{ id: 'unrelated', selected: [], custom: '' }] });
  assert.match(defaulted, /未回答，按默认/);
});

// ---- 5. 会话状态机：按 DSH 的真实顺序驱动 ----
function message(id, text, source = { kind: 'user' }) {
  return { id, role: 'user', source, content: [{ type: 'text', text }] };
}

await test('tracker: claim 早于首次组装；step 后仍保留，提问/回合结束才撤销', () => {
  const tracker = createSessionTracker({ config: normalizeConfig(), checkRequirement });
  const session = { id: 'sess-1', header: { cwd: 'C:/work', id: 'sess-1' } };
  const agent = { id: 'sess-1', session };

  // 真实顺序：turn/start → claim → 首次 assemble → step/start → user/message
  tracker.observe(session, { type: 'turn/start', data: { turn: 1 } });
  assert.equal(tracker.sectionFor(session), '', '首次组装前、claim 前应为空');
  tracker.observeClaimed({ agent, message: message('m1', '把那个删掉'), turn: 1 });
  assert.ok(tracker.sectionFor(session).includes('【执行前需求检查】'));
  tracker.observe(session, { type: 'step/start', data: { turn: 1, step: 1 } });
  assert.ok(tracker.sectionFor(session).includes('【执行前需求检查】'), 'step 1 后仍应保留，直到回答/回合结束');
  tracker.observe(session, { type: 'user/message', data: message('m1', '把那个删掉') });
  assert.ok(tracker.sectionFor(session).includes('【执行前需求检查】'), '落盘的 user/message 不应清空结果');

  tracker.noteQuestionAsked(session);
  assert.equal(tracker.sectionFor(session), '');

  // 回合已在 step 1 之后的 steering claim 不应触发。
  tracker.observe(session, { type: 'turn/start', data: { turn: 2 } });
  tracker.observe(session, { type: 'step/start', data: { turn: 2, step: 1 } });
  tracker.observeClaimed({ agent, message: message('m2', '把那个删掉'), turn: 2 });
  assert.equal(tracker.sectionFor(session), '');

  // turn/end 清理；下一次 claim 重新计算。
  tracker.observe(session, { type: 'turn/start', data: { turn: 3 } });
  tracker.observeClaimed({ agent, message: message('m3', '把那个删掉'), turn: 3 });
  assert.ok(tracker.sectionFor(session).includes('【执行前需求检查】'));
  tracker.observe(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } });
  assert.equal(tracker.sectionFor(session), '');

  // 旧逻辑只观察 user/message（没有 claim）时永远拿不到 section。
  const late = createSessionTracker({ config: normalizeConfig(), checkRequirement });
  late.observe(session, { type: 'turn/start', data: { turn: 4 } });
  late.observe(session, { type: 'user/message', data: message('m4', '把那个删掉') });
  assert.equal(late.sectionFor(session), '');
});

// ---- 6. Cordis 入口与原生模式 ----
function makeCtx({ ask, withSystemPrompt = true } = {}) {
  const listeners = new Map();
  let registeredSection = null;
  let providedService = null;
  const effects = [];
  const ctx = {
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    on(event, fn, options) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push({ fn, options });
    },
    effect(fn) {
      const stop = fn();
      effects.push(stop);
    },
    get(service) {
      if (service === 'systemPrompt') {
        return withSystemPrompt ? { section(def) { registeredSection = def; return () => {}; } } : undefined;
      }
      if (service === 'userQuestions' && typeof ask === 'function') return { ask };
      return undefined;
    },
    provide(service, api) {
      providedService = { service, api };
    }
  };
  return {
    ctx,
    listeners,
    effects,
    getSection: () => registeredSection,
    getProvidedService: () => providedService
  };
}

await test('Cordis apply: 观察 claim / session 事件并注册执行前 section', () => {
  const fake = makeCtx();
  const session = { id: 'e2e', header: { id: 'e2e', cwd: 'C:/work' } };
  const agent = { id: 'e2e', session };

  assert.equal(name, 'dsh-requirement-clarifier');
  assert.deepEqual(inject, []);
  assert.equal(typeof defaultConfig.enabled, 'boolean');
  assert.equal(defaultConfig.strictMode, false);

  const plugin = apply(fake.ctx, { enabled: true });
  assert.ok(fake.listeners.has('session/event'));
  assert.ok(fake.listeners.has('agent/inbox/claimed'));
  assert.equal(fake.listeners.get('agent/inbox/claimed')[0].options?.global, true);
  assert.ok(fake.listeners.has('user-questions/request'));
  assert.ok(fake.getSection());
  assert.equal(fake.getSection().name, 'requirement-clarifier:pre-execution');
  assert.equal(fake.getSection().interpolate, false);
  assert.equal(fake.getProvidedService().service, 'requirementClarifier');
  assert.equal(fake.effects.length, 1);

  const onSessionEvent = fake.listeners.get('session/event')[0].fn;
  const onClaimed = fake.listeners.get('agent/inbox/claimed')[0].fn;
  onSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });
  assert.equal(fake.getSection().text({ session }), '');
  onClaimed({ agent, message: message('m1', '把那个删掉'), turn: 1 });
  assert.match(fake.getSection().text({ session }), /【执行前需求检查】/);
  assert.ok(plugin.tracker);

  onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  onSessionEvent(session, { type: 'turn/start', data: { turn: 2 } });
  onClaimed({ agent, message: message('m2', '读取 ./a.md 并总结成 3 条要点'), turn: 2 });
  assert.equal(fake.getSection().text({ session }), '');
});

await test('原生提问模式：不注册 section，ask 带 agent/signal，答案消息合法且只推进一次 next', async () => {
  let asked = null;
  let nextCalls = 0;
  const fake = makeCtx({
    ask: async (request) => {
      asked = request;
      return { answers: [{ id: 'q1', selected: ['我补充说明'], custom: '' }] };
    }
  });
  apply(fake.ctx, { enabled: true, useNativeQuestionUI: true });
  assert.equal(fake.getSection(), null, '原生模式不应再注入模型提问 section');
  const onClaimed = fake.listeners.get('agent/inbox/claimed')[0].fn;
  const preStep = fake.listeners.get('agent/pre-step')[0].fn;
  const session = { id: 'native', header: { id: 'native', cwd: 'C:/work' } };
  const agent = { id: 'native', session };
  const msg = message('m1', '把那个删掉');
  const signal = new AbortController().signal;

  onClaimed({ agent, message: msg, turn: 1 });
  const decision = await preStep(
    { agent, messages: [msg], turn: 1, step: 1, signal },
    async () => { nextCalls += 1; return { kind: 'enter', messages: [msg] }; }
  );
  assert.equal(nextCalls, 1);
  assert.ok(asked, '应调用 userQuestions.ask');
  assert.equal(asked.agent, agent);
  assert.equal(asked.signal, signal);
  assert.equal(asked.questions.length, 1);
  assert.equal(decision.kind, 'enter');
  assert.equal(decision.messages.length, 2);
  const added = decision.messages[1];
  assert.equal(added.role, 'user');
  assert.equal(typeof added.id, 'string');
  assert.ok(added.id.length > 0);
  assert.equal(added.source.kind, 'user');
  assert.match(added.content[0].text, /需求澄清结果/);
});

await test('原生提问模式：下游 reject 不被改写成带答案的 enter；ask 失败只调用一次 next', async () => {
  let rejectNextCalls = 0;
  const rejecting = makeCtx({ ask: async () => ({ answers: [] }) });
  apply(rejecting.ctx, { enabled: true, useNativeQuestionUI: true });
  const rSession = { id: 'native-reject', header: { id: 'native-reject', cwd: 'C:/work' } };
  const rAgent = { id: 'native-reject', session: rSession };
  const rMsg = message('m1', '把那个删掉');
  rejecting.listeners.get('agent/inbox/claimed')[0].fn({ agent: rAgent, message: rMsg, turn: 1 });
  const rejected = await rejecting.listeners.get('agent/pre-step')[0].fn(
    { agent: rAgent, messages: [rMsg], turn: 1, step: 1, signal: new AbortController().signal },
    async () => { rejectNextCalls += 1; return { kind: 'reject' }; }
  );
  assert.equal(rejectNextCalls, 1);
  assert.equal(rejected.kind, 'reject');
  assert.equal(rejected.messages, undefined);
  assert.equal(rejecting.getSection(), null);

  let failNextCalls = 0;
  const failing = makeCtx({ ask: async () => { throw new Error('NO_PROVIDER'); } });
  apply(failing.ctx, { enabled: true, useNativeQuestionUI: true });
  const fSession = { id: 'native-fail', header: { id: 'native-fail', cwd: 'C:/work' } };
  const fAgent = { id: 'native-fail', session: fSession };
  const fMsg = message('m1', '把那个删掉');
  failing.listeners.get('agent/inbox/claimed')[0].fn({ agent: fAgent, message: fMsg, turn: 1 });
  const fallback = await failing.listeners.get('agent/pre-step')[0].fn(
    { agent: fAgent, messages: [fMsg], turn: 1, step: 1, signal: new AbortController().signal },
    async () => { failNextCalls += 1; return { kind: 'enter', messages: [fMsg] }; }
  );
  assert.equal(failNextCalls, 1);
  assert.equal(fallback.kind, 'enter');
  assert.equal(fallback.messages.length, 1);
});

console.log(`\n${passed} passed${process.exitCode ? ' (with failures)' : ''}`);
