/**
 * 输出格式层：
 *  1. renderPromptSection() -> 注入 system-prompt 的精简执行前检查指令（无问题时返回 ''）
 *  2. toAskUserQuestionRequest() -> 映射为 dsh 原生 user-questions 请求结构
 *  3. formatAnswerContext() -> 原生提问得到答案后，回灌给模型的精简上下文
 */

const LETTERS = 'ABCDEFG';

function clampText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** 渲染为 system-prompt 的独立 section；无高优先级问题时返回空串（完全不注入、不打断）。 */
export function renderPromptSection(result, config = {}) {
  if (!result || !result.shouldClarify || !Array.isArray(result.questions) || result.questions.length === 0) {
    return '';
  }
  const maxChars = Number.isFinite(config.maxSectionChars) ? config.maxSectionChars : 1400;
  const lines = [
    '【执行前需求检查】',
    `当前请求存在 ${result.questions.length} 个会影响实现结果的未决问题。执行任何文件修改或命令前，请先调用 ask_user_question 一次性澄清；不要自行假设关键约束。`,
    ''
  ];

  for (let i = 0; i < result.questions.length; i++) {
    const q = result.questions[i];
    const options = Array.isArray(q.options) ? q.options : [];
    const optionText = options.map((opt, idx) => `${LETTERS[idx] || idx + 1} ${clampText(opt, 36)}`).join(' / ');
    lines.push(`${i + 1}. [${q.priority}·${q.header || q.category}] ${clampText(q.question, 120)}`);
    if (q.impact) lines.push(`   影响：${clampText(q.impact, 90)}`);
    if (optionText) lines.push(`   可选项：${optionText}（默认：${clampText(q.default || options[0], 36)}）`);
  }

  if (Array.isArray(result.notes) && result.notes.length > 0) {
    lines.push('', `非阻塞提示（不必单独提问）：${result.notes.map((n) => clampText(n.question, 60)).join('；')}`);
  }

  lines.push(
    '',
    '可用 ask_user_question 的 options 字段给出上述选项，每条一个问题，等待回答后再执行。',
    '只有确实会改变实现结果、且无法从当前上下文或仓库中推断的问题才值得提问；能自行查证或影响不大的先查证、先执行。',
    '若用户回复「按默认 / 直接做 / 不用问」，则按各题默认选项立即执行且不再追问；'
    + '若用户补充了具体约束，以用户回答为准。'
  );

  const text = lines.join('\n');
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

/** 映射为 @deepseek-ai/dsh-user-questions 的 AskUserQuestionRequest 结构。 */
export function toAskUserQuestionRequest(result) {
  if (!result || !result.shouldClarify) return null;
  return {
    questions: result.questions.map((q) => ({
      id: q.id,
      header: clampText(q.header || q.category, 16),
      question: clampText(q.question, 160),
      detail: q.impact ? clampText(`${q.impact}（默认：${q.default}）`, 240) : undefined,
      options: (q.options || []).map((label) => ({ label: clampText(label, 60) }))
    }))
  };
}

/** 把原生提问的答案压缩成一条 user 角色补充消息，回灌给模型继续原任务。 */
export function formatAnswerContext(result, answer) {
  if (!answer || !Array.isArray(answer.answers) || answer.answers.length === 0) return '';
  const byId = new Map(answer.answers.map((item) => [item.id, item]));
  const lines = ['【需求澄清结果】以下为用户对执行前检查问题的回答，请据此继续执行原任务：'];
  for (const q of result.questions) {
    const item = byId.get(q.id);
    const value = item
      ? [...(item.selected || []), item.custom].filter(Boolean).join(' / ')
      : '';
    lines.push(`- ${q.question} → ${value || `未回答，按默认（${q.default}）`}`);
  }
  return lines.join('\n');
}
