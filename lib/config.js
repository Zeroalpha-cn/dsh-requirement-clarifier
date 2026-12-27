/**
 * 配置归一化：不依赖 dsh 的 schemastery / zod，保证跨 0.2.x / 0.3.x 兼容。
 * 所有阈值都以"宁可不问，也不要误打断"为默认值。
 */

export const SECTION_NAME = 'requirement-clarifier:pre-execution';
export const SECTION_ORDER = 9800; // 靠近提示词尾部，执行前可见；位于 STRUCTURED_OUTPUT 之前

export const PRIORITY_RANK = Object.freeze({ P0: 3, P1: 2, P2: 1 });

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  /** 只有 P0/P1 会打断用户；P2 仅在 includeLowPriority=true 时作为非阻塞备注输出 */
  minPriority: 'P1',
  /** 单次最多提出几个问题，避免问卷式打断 */
  maxQuestions: 3,
  /** 规则置信度下限（0~1） */
  minConfidence: 0.6,
  /** 是否把 P2 问题作为非阻塞提示附在输出中（仍不暂停执行） */
  includeLowPriority: false,
  /** 注入提示词的最大字符数 */
  maxSectionChars: 1400,
  /** 上下文回溯的用户消息条数 */
  recentMessageWindow: 6,
  /** 实验性：直接调用 ctx.userQuestions.ask 弹出原生提问卡，而不是由模型调用 ask_user_question */
  useNativeQuestionUI: false,
  /** 严格模式：额外的启发式规则（目标/交付形式/破坏性/对外动作）也允许中断；默认只保留高置信规则 */
  strictMode: false,
  /** 用户说"直接做/不用问"时，是否连 P0 高风险也一并跳过（默认不跳过） */
  respectSkipForP0: false,
  /** 用户显式要求跳过澄清的语句 */
  skipPatterns: [
    '不用问', '不要问', '别问', '直接做', '直接执行', '直接改', '按默认', '按你说的做',
    '你决定', '你自己定', '自己判断', '无需确认', '不用确认', '别打扰', '跳过确认',
    'skip clarification', 'no questions', 'just do it', 'go ahead', 'proceed directly',
    'use your judgment', 'don\'t ask'
  ],
  /** 命中即视为高风险动作，需优先核对范围 */
  destructiveWords: [
    '删除', '删掉', '移除', '清空', '覆盖', '重置', '格式化', '回滚', '丢弃', '卸载',
    'force push', 'git reset --hard', 'drop table', 'truncate', 'rm -rf', 'del /s', 'del /f'
  ],
  /** 命中即视为对外动作，需核对目标与授权 */
  externalWords: [
    '发送', '发给', '发出去', '发到', '发邮件', '发消息', '推送到', '发布', '部署', '上线', '提交到',
    '上传', '付款', '转账', '通知', 'send to', 'publish', 'deploy', 'push to', 'email to'
  ],
  /** 纯读取/问答类动词，默认不构成"任务"，不触发检查 */
  readOnlyWords: [
    '解释', '说明', '介绍', '翻译', '是什么', '为什么', '怎么', '如何', '能不能',
    '可以吗', '几号', '多少', '查询', '查一下', '看看', '列出', '读取', '打开',
    '显示', '告诉我', '举例子', '有没有', 'explain', 'what is', 'why is', 'how does',
    'show me', 'tell me', 'list '
  ],
  /** 执行类动词，用于判断"这是一个任务" */
  actionWords: [
    '写', '做', '改', '修改', '修正', '优化', '重构', '修复', '整理', '生成', '创建', '新建',
    '分析', '处理', '转换', '输出', '保存', '合并', '迁移', '配置', '安装', '升级', '清理', '实现', '开发',
    '设计', '生成', '导出', '汇总', '统计', '排查', '调整', '部署', '发送', '发布',
    'build', 'create', 'write', 'edit', 'fix', 'refactor', 'generate', 'analyze',
    'migrate', 'clean', 'delete', 'remove', 'deploy', 'send', 'publish'
  ],
  log: false
});

function toStringArray(value, fallback) {
  if (!Array.isArray(value)) return fallback;
  const cleaned = value.filter((item) => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim().toLowerCase());
  return cleaned.length > 0 ? cleaned : fallback;
}

export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const priority = typeof input.minPriority === 'string'
    ? input.minPriority.toUpperCase()
    : DEFAULT_CONFIG.minPriority;
  const numberIn = (key, min, max) => {
    const v = input[key];
    return typeof v === 'number' && Number.isFinite(v)
      ? Math.min(max, Math.max(min, v))
      : DEFAULT_CONFIG[key];
  };
  const boolIn = (key) => typeof input[key] === 'boolean' ? input[key] : DEFAULT_CONFIG[key];

  return {
    enabled: boolIn('enabled'),
    minPriority: Object.hasOwn(PRIORITY_RANK, priority) ? priority : DEFAULT_CONFIG.minPriority,
    maxQuestions: Math.floor(numberIn('maxQuestions', 1, 6)),
    minConfidence: numberIn('minConfidence', 0, 1),
    includeLowPriority: boolIn('includeLowPriority'),
    maxSectionChars: Math.floor(numberIn('maxSectionChars', 300, 4000)),
    recentMessageWindow: Math.floor(numberIn('recentMessageWindow', 1, 20)),
    useNativeQuestionUI: boolIn('useNativeQuestionUI'),
    strictMode: boolIn('strictMode'),
    respectSkipForP0: boolIn('respectSkipForP0'),
    log: boolIn('log'),
    skipPatterns: toStringArray(input.skipPatterns, DEFAULT_CONFIG.skipPatterns),
    destructiveWords: toStringArray(input.destructiveWords, DEFAULT_CONFIG.destructiveWords),
    externalWords: toStringArray(input.externalWords, DEFAULT_CONFIG.externalWords),
    readOnlyWords: toStringArray(input.readOnlyWords, DEFAULT_CONFIG.readOnlyWords),
    actionWords: toStringArray(input.actionWords, DEFAULT_CONFIG.actionWords)
  };
}

export function makeLogger(config, ctx) {
  return (level, message, detail) => {
    if (!config.log) return;
    const sink = ctx?.logger?.[level] ?? ctx?.logger?.info;
    if (typeof sink === 'function') {
      try {
        sink.call(ctx.logger, `[requirement-clarifier] ${message}${detail ? ' ' + JSON.stringify(detail) : ''}`);
      } catch {
        // 日志失败绝不影响主流程
      }
    }
  };
}
