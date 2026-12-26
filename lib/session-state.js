/**
 * 会话/回合状态跟踪。
 *
 * 为什么用 `agent/inbox/claimed` 而不是 `session/event(user/message)`：
 *   DSH 的 agent loop 顺序是 turn/start → systemPrompt.assemble → agent/pre-step
 *   → step/start → 在 step() 内才追加 user/message。等 user/message 到达时，提示词
 *   早已装配完，且本轮步号已经变成 1，检查结果永远来不及进入系统提示词。
 *   `agent/inbox/claimed` 在 preStep() 的 claim() 内同步发出，早于 assemble，
 *   并带有真实的 { agent, message, turn }，因此在这里完成检查。
 *
 * 规则：
 *  - 只检查人类直接消息（source.kind 为 'user' 或旧 Host 的缺省值）；
 *  - 只检查每轮首次 step 的 claim；中途 steering 不打断；
 *  - 本轮结果保留到模型/原生提问（noteQuestionAsked）或回合结束；
 *  - 检测只运行一次规则引擎，无网络、无写入。
 */

import { renderPromptSection } from './prompt.js';

function sessionIdOf(session) {
  if (!session || typeof session !== 'object') return null;
  return session.id ?? session.header?.id ?? null;
}

/** Resolve the Session from an Agent-like payload (`agent.session`) or a Session-like object. */
function sessionOf(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.session && typeof value.session === 'object') return value.session;
  if (value.header && typeof value.header === 'object' && value.id != null) return value;
  if (value.id != null) return value;
  return null;
}

function textFromContent(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function messageFromEvent(event) {
  const data = event?.data;
  if (!data || typeof data !== 'object') return null;
  if (data.role === 'user' || Array.isArray(data.content)) return data;
  if (data.message && typeof data.message === 'object') return data.message;
  return null;
}

function attachmentStats(content) {
  let attachmentCount = 0;
  let linkCount = 0;
  if (!Array.isArray(content)) return { attachmentCount, linkCount };
  for (const block of content) {
    if (block && (block.type === 'file' || block.type === 'image')) attachmentCount += 1;
    if (block && typeof block.text === 'string') {
      const matches = block.text.match(/https?:\/\/\S+/g);
      if (matches) linkCount += matches.length;
    }
  }
  return { attachmentCount, linkCount };
}

function ownState(states, session) {
  const id = sessionIdOf(session);
  if (id == null) return null;
  let state = states.get(id);
  if (!state) {
    state = {
      id,
      turn: null,
      step: 0,
      askedInTurn: false,
      latestRequest: '',
      recentUserMessages: [],
      recentAssistantMessages: [],
      result: null,
      lastClaimedKey: null,
      cwd: session.header?.cwd ?? session.cwd ?? process.cwd()
    };
    states.set(id, state);
  }
  return state;
}

function pushBounded(list, value, max) {
  if (!value) return;
  list.push(value);
  while (list.length > max) list.shift();
}

export function createSessionTracker({ config, checkRequirement, log = () => {} } = {}) {
  const states = new Map();
  const window = config?.recentMessageWindow ?? 6;

  /** Record durable events: turn boundaries, history for context, and step numbers. */
  function observe(session, event) {
    try {
      const state = ownState(states, session);
      if (!state || !event || typeof event !== 'object') return;
      switch (event.type) {
        case 'turn/start': {
          state.turn = typeof event.data?.turn === 'number' ? event.data.turn : (state.turn ?? 0) + 1;
          state.step = 0;
          state.askedInTurn = false;
          state.latestRequest = '';
          state.result = null;
          state.lastClaimedKey = null;
          break;
        }
        case 'user/message': {
          // Durable history only; the first-step claim already evaluated the new request.
          const message = messageFromEvent(event);
          if (!message) return;
          const kind = message.source?.kind;
          if (kind && kind !== 'user') return;
          pushBounded(state.recentUserMessages, textFromContent(message.content), window);
          break;
        }
        case 'assistant/message': {
          const message = messageFromEvent(event);
          const text = textFromContent(message?.content);
          pushBounded(state.recentAssistantMessages, text, 3);
          break;
        }
        case 'step/start': {
          if (typeof event.data?.step === 'number') state.step = event.data.step;
          break;
        }
        case 'turn/end': {
          state.turn = null;
          state.step = 0;
          state.result = null;
          state.askedInTurn = false;
          state.lastClaimedKey = null;
          break;
        }
        default:
          break;
      }
    } catch (error) {
      log('error', 'session/event observer failed', { message: String(error?.message ?? error) });
    }
  }

  /**
   * Evaluate the first human message claimed for a turn. Called synchronously from
   * the `agent/inbox/claimed` listener, before DSH assembles the step's system prompt.
   */
  function observeClaimed(payload) {
    try {
      const session = sessionOf(payload?.agent) ?? payload?.session ?? null;
      const state = ownState(states, session);
      if (!state) return;
      const message = payload?.message;
      if (!message || typeof message !== 'object') return;
      if (message.role && message.role !== 'user') return;
      const kind = message.source?.kind;
      if (kind && kind !== 'user') {
        log('debug', 'skip non-user message', { kind });
        return;
      }
      const turn = typeof payload?.turn === 'number' ? payload.turn : state.turn;
      if (typeof turn === 'number' && state.turn !== turn) {
        // A claim is authoritative for the boundary even if turn/start was not observed
        // (for example after a resumed in-flight turn).
        state.turn = turn;
        state.step = 0;
        state.askedInTurn = false;
        state.result = null;
        state.latestRequest = '';
        state.lastClaimedKey = null;
      }
      if (state.step !== 0) return; // mid-turn steering: never interrupt
      if (state.askedInTurn || state.result !== null) return;
      const key = `${state.turn}:${message.id ?? ''}`;
      if (message.id && state.lastClaimedKey === key) return;

      const text = textFromContent(message.content);
      if (!text) return;
      state.lastClaimedKey = message.id ? key : null;
      state.latestRequest = text;
      const stats = attachmentStats(message.content);
      state.result = checkRequirement({
        request: text,
        context: {
          cwd: state.cwd,
          sourceKind: kind || 'user',
          alreadyAskedInTurn: state.askedInTurn,
          recentUserMessages: state.recentUserMessages.slice(-window),
          recentAssistantMessages: state.recentAssistantMessages.slice(-3),
          attachmentCount: stats.attachmentCount,
          linkCount: stats.linkCount
        },
        constraints: {}
      });
      if (state.result?.shouldClarify) {
        log('info', 'clarification queued', {
          turn: state.turn,
          questions: state.result.questions.map((q) => `${q.priority}:${q.category}`)
        });
      }
    } catch (error) {
      log('error', 'inbox claim observer failed', { message: String(error?.message ?? error) });
    }
  }

  function noteQuestionAsked(session) {
    const state = ownState(states, session);
    if (!state) return;
    state.askedInTurn = true;
    state.result = null;
  }

  function dispose(session) {
    const id = sessionIdOf(session);
    if (id != null) states.delete(id);
  }

  function resultFor(session) {
    const id = sessionIdOf(session);
    const state = id == null ? null : states.get(id);
    if (!state) return null;
    if (state.turn == null || state.askedInTurn) return null;
    return state.result?.shouldClarify ? state.result : null;
  }

  function sectionFor(session) {
    const result = resultFor(session);
    return result ? renderPromptSection(result, config) : '';
  }

  return {
    states,
    observe,
    observeClaimed,
    noteQuestionAsked,
    dispose,
    resultFor,
    sectionFor,
    ownState
  };
}
