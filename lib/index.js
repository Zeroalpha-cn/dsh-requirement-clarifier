/**
 * dsh-requirement-clarifier — Cordis 插件入口。
 *
 * 触发逻辑：
 *   agent/inbox/claimed（早于 systemPrompt.assemble，早于 user/message 落盘）
 *       -> checkRequirement() 同步检查要求/上下文/约束
 *       -> systemPrompt.section 注入精简澄清指令（无问题则注入空串）
 *       -> 本轮结果保留到提问或 turn/end（模型先查证也不会丢失指令）
 *       -> 模型通过原生 ask_user_question 一次性提问；或可选 useNativeQuestionUI
 *          在 agent/pre-step 用 agent + signal 调用 ctx.userQuestions.ask()
 *
 * 兼容性约定：
 *  - inject = []，不强制依赖任何宿主服务；找不到 systemPrompt 时回退到
 *    system-prompt/assemble 瀑布流。
 *  - 所有监听器均为协作式：总是调用 next()，不 reject、不改写用户消息、
 *    不替换任何核心服务，因此与 cc-safety-net / dsh-context / dsh-task-toast-summary
 *    等观测型插件并存。
 */

import { checkRequirement } from './analyzer.js';
import { DEFAULT_CONFIG, PRIORITY_RANK, SECTION_NAME, SECTION_ORDER, makeLogger, normalizeConfig } from './config.js';
import { formatAnswerContext, renderPromptSection, toAskUserQuestionRequest } from './prompt.js';
import { createSessionTracker } from './session-state.js';
import { randomUUID } from 'node:crypto';

/** Cordis loader identity; must match package.json name and cordis.patch.yml insert.id. */
export const name = 'dsh-requirement-clarifier';

/** No hard service dependency: activate safely in any dsh profile. */
export const inject = [];

/** Default configuration reference (runtime values are normalized by normalizeConfig). */
export const defaultConfig = {
  enabled: DEFAULT_CONFIG.enabled,
  minPriority: DEFAULT_CONFIG.minPriority,
  maxQuestions: DEFAULT_CONFIG.maxQuestions,
  minConfidence: DEFAULT_CONFIG.minConfidence,
  includeLowPriority: DEFAULT_CONFIG.includeLowPriority,
  maxSectionChars: DEFAULT_CONFIG.maxSectionChars,
  recentMessageWindow: DEFAULT_CONFIG.recentMessageWindow,
  useNativeQuestionUI: DEFAULT_CONFIG.useNativeQuestionUI,
  strictMode: DEFAULT_CONFIG.strictMode,
  respectSkipForP0: DEFAULT_CONFIG.respectSkipForP0,
  log: DEFAULT_CONFIG.log
};

function userMessageFromAnswer(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    // MessageBase requires an id and a source kind known to MessageSourceMap.
    source: { kind: 'user' }
  };
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [rawConfig]
 * @param {{ checkRequirement?: typeof checkRequirement }} [deps] - 测试注入点
 */
export function apply(ctx, rawConfig = {}, deps = {}) {
  const config = normalizeConfig(rawConfig);
  const log = makeLogger(config, ctx);
  const check = typeof deps.checkRequirement === 'function' ? deps.checkRequirement : checkRequirement;
  const tracker = createSessionTracker({
    config,
    checkRequirement: check,
    log
  });

  log('info', 'activating', { minPriority: config.minPriority, maxQuestions: config.maxQuestions });

  if (!config.enabled) {
    return { config, tracker, checkRequirement: check };
  }

  // 1) 观察会话事件只用于回合边界、步号与近期历史；新请求在 claim 时检查。
  ctx.on('session/event', (session, event) => tracker.observe(session, event), { global: true });

  ctx.on('session/disposed', (session) => tracker.dispose(session), { global: true });

  // The first human message of a turn is claimed after turn/start but BEFORE the
  // system prompt is assembled. This is the only point where a prompt section can
  // still be included for the step that will see the user's request.
  ctx.on('agent/inbox/claimed', (payload) => tracker.observeClaimed(payload), { global: true });

  // 2) 模型一旦发起原生提问，本轮不再重复注入澄清（observer 语义，必须 return next()）
  ctx.on('user-questions/request', (request, next) => {
    try {
      const agent = request?.agent;
      tracker.noteQuestionAsked(agent?.session ?? agent ?? request?.session);
    } catch (error) {
      log('error', 'user-questions/request observer failed', { message: String(error?.message ?? error) });
    }
    return next();
  }, { global: true, prepend: true });

  // 3) 模型问答模式：注册执行前提示词 section；无问题时 text 返回 ''（自动撤回指令，零打断）。
  //    原生提问模式下不再注入该指令，避免用户已经被问过、模型又被要求再问一遍。
  if (!config.useNativeQuestionUI) {
    let systemPrompt = null;
    try {
      systemPrompt = ctx.get('systemPrompt', false);
    } catch {
      systemPrompt = null;
    }

    if (typeof systemPrompt?.section === 'function') {
      const stop = systemPrompt.section({
        name: SECTION_NAME,
        order: SECTION_ORDER,
        interpolate: false, // 用户原文中可能含 {{...}}，禁止变量插值以免装配失败
        text: (assemblyContext) => tracker.sectionFor(assemblyContext?.session)
      });
      ctx.effect(() => stop);
    } else {
      // 兼容缺少 systemPrompt 服务接口的 Host：走标准瀑布流
      ctx.on('system-prompt/assemble', async (assembly, context, next) => {
        const result = await next();
        const text = tracker.sectionFor(context?.session);
        if (!text) return result;
        const sections = (Array.isArray(result?.sections) ? result.sections : [])
          .filter((section) => section?.name !== SECTION_NAME);
        return {
          ...result,
          sections: [...sections, {
            name: SECTION_NAME,
            order: SECTION_ORDER,
            text,
            interpolate: false
          }]
        };
      });
    }
  }

  // 4) 可选原生提问卡模式：在第一步执行前直接调用 ctx.userQuestions.ask()
  if (config.useNativeQuestionUI) {
    ctx.on('agent/pre-step', async (payload, next) => {
      const session = payload?.agent?.session ?? payload?.session;
      const result = payload?.step === 1 ? tracker.resultFor(session) : null;
      if (!result?.shouldClarify) return next();

      let userQuestions = null;
      try {
        userQuestions = ctx.get('userQuestions', false);
      } catch {
        userQuestions = null;
      }
      if (typeof userQuestions?.ask !== 'function') return next();

      const request = toAskUserQuestionRequest(result);
      if (!request) return next();

      // Ask natively with the owning live Agent so the answerer is scoped to this
      // session, and pass the step signal so stopping the turn cancels the card.
      let answer = null;
      try {
        tracker.noteQuestionAsked(session);
        answer = await userQuestions.ask({
          ...request,
          agent: payload?.agent,
          signal: payload?.signal
        });
      } catch (error) {
        log('warn', 'native question failed, continuing original flow', {
          message: String(error?.message ?? error)
        });
      }

      // next() is the rest of the waterfall and runs exactly once. A rejected step
      // keeps its rejection; only an admitted 'enter' decision may carry the answer.
      const decision = await next();
      if (!answer || decision?.kind !== 'enter') return decision;
      const text = formatAnswerContext(result, answer);
      if (!text) return decision;
      const messages = Array.isArray(decision.messages) ? decision.messages : [];
      return {
        ...decision,
        messages: [...messages, userMessageFromAnswer(text)]
      };
    }, { prepend: true });
  }

  // 5) 暴露服务，便于其它插件或诊断工具复用检查结果
  try {
    ctx.provide('requirementClarifier', {
      config,
      checkRequirement: check,
      resultFor: tracker.resultFor,
      sectionFor: tracker.sectionFor,
      renderPromptSection,
      toAskUserQuestionRequest,
      PRIORITY_RANK
    });
  } catch (error) {
    log('warn', 'service provide skipped', { message: String(error?.message ?? error) });
  }

  return {
    config,
    tracker,
    checkRequirement: check,
    renderPromptSection,
    toAskUserQuestionRequest
  };
}
