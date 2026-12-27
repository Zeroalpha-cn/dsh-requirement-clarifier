/**
 * 自动需求检查与问题筛选引擎（纯确定性规则，无网络/LLM 调用，无副作用）。
 *
 * 目标：
 *  1. 只拦截"会导致错误实现"的缺失、模糊、矛盾与高影响风险；
 *  2. 明确任务、纯问答、已有充分上下文、用户已授权/已回答时一律放行；
 *  3. 输出结构化、按优先级排序、可一键选项回答的澄清问题。
 *
 * 输出合同见 CheckResult（文件末尾）。
 */

import { DEFAULT_CONFIG, PRIORITY_RANK, normalizeConfig } from './config.js';

const MAX_REQUEST_CHARS = 4000;
const PATH_LIKE = /(?:\.{0,2}\/[\w.\-]+|[\w.\-]+\/[\w.\-]+|[A-Za-z]:\\|https?:\/\/|\b[\w\-]+\.(?:md|txt|js|ts|tsx|py|json|yaml|yml|csv|xlsx|docx|pptx|pdf|png|jpg|zip|html|css|sql|sh|ps1)\b)/i;
// 只认"可识别的命名对象"：引号内容、指示代词+名词、代码标识符。
// 故意不匹配"帮我写一份…报告"这类整句，避免把未指明目标的请求误判为已指明。
const CONCRETE_OBJECT = /(?:[`"'《「【][^`"'》」】]{2,}[`"'》」】]|(?:这个|那个|这份|那份|该|当前|原有|目标|指定|上述|同名)[\u4e00-\u9fa5A-Za-z0-9_]{0,8}(?:文件|目录|文件夹|模块|函数|接口|类|表|字段|页面|组件|脚本|项目|报告|文档|表格|清单|方案|代码|配置|服务)|(?:原文件|原件|原稿)|(?:一个|一份|一套|一封|一篇)[\u4e00-\u9fa5A-Za-z0-9_]{0,8}(?:网站|应用|程序|工具|系统|小程序|插件|机器人|游戏|邮件|信件|报告|文档|表格|清单|方案|页面|脚本)|[A-Za-z_][A-Za-z0-9_.-]{2,}(?:\(\))?)/;
const BROAD_SCOPE = /(所有|全部|整个|一切|相关|旧的|多余|任意|一些|若干|全部内容|all|everything|any\s+|\bsome\b)/i;
const VAGUE_PRONOUN = /(这个|那个|它们|它|上面|上述|刚才|前面|后者|前者|这份|那份|这个东西|this\s+one|that\s+one|the\s+above)/i;
const EXPLICIT_CONFIRM = /(确认(?:删除|执行|覆盖|发布|发送)?|已备份|先备份|不用备份|无需备份|我负责|风险已知|explicitly\s+confirmed|confirmed)/i;
const DESTINATION = /([\w.\-]+@[\w.\-]+|https?:\/\/|#[a-z0-9\-]+|@[\w\-]+|[\w\-]+\/[\w\-]+|\bto\s+[A-Za-z0-9_.\-]+|生产环境|正式环境|线上环境|微信群|钉钉|飞书|企业微信|收件人|recipient)/i;
const SPEC_OUTPUT = /(保存(?:到|在|为)|输出到|导出为|写到|放在|路径|文件名|格式|markdown|md|docx|pdf|csv|json|pptx|xlsx|html|excel|word|邮件|信件|短信|公告|表格|一页|不超过|字以内|words|chars|page|file\s+path|直接在对话)/i;
const CWD_RESOLVABLE = /(这个仓库|当前仓库|本仓库|当前项目|本项目|当前目录|工作区|这个工作区|当前文件夹)/;
const SKIP_ANSWER = /^(?:按默认|默认|都可以|随便|第一个|第1个|选A|选B|选C|A|B|C|好|行|可以|是|否|不|确认|继续|不用了|跳过)(?:[。！!\s]|$)/i;
const SHORT_QUESTION = /[?？]$/;

/** High-confidence categories that are allowed to block by default. */
const DEFAULT_BLOCKING_CATEGORY = /^(?:contradiction:|missing-input$|ambiguous-pronoun$)/;

/**
 * Remove negated action spans before looking for a positive directive.
 * Covers both explicit negators (不要/别/禁止...) and a bare 不 directly before
 * an action. Compound actions must precede their shorter form so
 * “不要联网搜索” is removed as a whole instead of leaving “搜索” behind.
 */
const NEGATED_ACTION = '用英文输出|用中文输出|联网搜索|只给方案|只给计划|生成文件|写代码|访问网站|在线查询|用英文|用中文|只读|仅读取|保留|改动|重写|编辑|修复|删除|删掉|移除|清空|覆盖|替换|重置|回滚|格式化|执行|运行|发送|发给|发出去|发到|发布|部署|上线|上传|提交到|通知|付款|转账|搜索|抓取|查询|浏览|输出|修改|改|动|离线';
function stripNegated(text) {
  return text
    .replace(
      new RegExp(`(?:不要|别|不用|无需|不必|不得|禁止|勿|避免)(?:再|直接|随便)?[^，。；;,.!?！？]{0,16}?(?:${NEGATED_ACTION})`, 'g'),
      ' ',
    )
    .replace(
      new RegExp(`不(?:再|直接|随便|进行|做|打算|准备|要|会|得)?(?:任何)?(?:${NEGATED_ACTION})`, 'g'),
      ' ',
    );
}

/** Noun compounds that contain a risk verb but are not the action itself. */
function stripCompounds(text) {
  return text
    .replace(/```[\s\S]*?```|`[^`]*`/g, ' ')
    .replace(
      /覆盖率|覆盖范围|覆盖测试|覆盖报告|发布说明|发布公告|发布通知|发布日志|发布计划|部署失败|部署日志|部署状态|部署计划|部署方案|部署记录|发送记录|发送失败|发送日志|提交记录|提交日志|上传日志|通知内容|通知模板/g,
      ' ',
    );
}

/** A whole-task read-only constraint, not “don't edit this one other file”. */
const GLOBAL_NO_CHANGE = /(?:不要|别|不能|不得|禁止|勿|不|无需)(?:再|直接|随便|进行|做|打算|准备|要|会)?(?:任何)?(?:修改|改动|更改|编辑|写入|动)(?:\s*(?:任何|所有|全部)?\s*(?:文件|内容|东西|代码))?(?=\s*(?:$|[，。,.!?！？；;]))/i;
const AFFIRMATIVE_READ_ONLY = /(?:只读|仅读取|只查看|read[- ]?only)/i;
const NEGATED_ONLINE = /(?:不要|别|不能|禁止|不|无需)(?:再|直接)?(?:联网|搜索|抓取|在线查询|浏览|访问网站)/i;
const PLAN_ONLY_AFFIRMATIVE = /(?:只给方案|仅计划|plan\s+only)/i;
const PLAN_ONLY_NEGATIVE = /(?:先别执行|不要动手|不要开始|do\s+not\s+execute)/i;

/** A no-change statement preceded by “其他/别的...” is scoped, not whole-task. */
function hasGlobalNoChange(text) {
  const re = new RegExp(GLOBAL_NO_CHANGE.source, 'gi');
  let match;
  while ((match = re.exec(text)) !== null) {
    const before = text.slice(Math.max(0, match.index - 12), match.index);
    if (!/(?:其他|其它|别的|其余)/.test(before)) return true;
    if (match[0].length === 0) re.lastIndex += 1;
  }
  return false;
}

/** Choose whether a constraint actually applies, accounting for negation scope. */
function hasAffirmativeConstraint(category, text, positiveText) {
  if (category === 'contradiction:read-only-vs-write') {
    return AFFIRMATIVE_READ_ONLY.test(positiveText) || hasGlobalNoChange(text);
  }
  if (category === 'contradiction:offline-vs-online') {
    return /(?:离线|禁止联网|不查网|offline|no\s+web)/i.test(positiveText) || NEGATED_ONLINE.test(text);
  }
  if (category === 'contradiction:plan-vs-execute') {
    return PLAN_ONLY_AFFIRMATIVE.test(positiveText) || PLAN_ONLY_NEGATIVE.test(text);
  }
  // Positive constraints such as “用中文” or “保留原文件”. Negated forms
  // (“不要用中文”/“不要保留原文件”) were removed by stripNegated.
  return true;
}

const ACTION_AFTER_PRONOUN = /^(?:$|[，。,.!?！？；;、]|(?:删了?|删掉|删除|移除|移|改|修改|编辑|修复|修|覆盖|替换|更新|优化|重构|迁移|整理|清理|清|发送|发给|发出去|发到|发|发布|部署|上线|上传|提交|通知|付款|转账|回滚|重置|格式化|处理|保存|写|合并|关闭|打开|看看|检查|分析|please))/;
const ACTIONABLE_VERB = /(?:删|删掉|删除|移除|改|修改|编辑|修复|重写|覆盖|替换|更新|优化|重构|迁移|整理|清理|发送|发给|发出去|发到|发布|部署|上线|上传|提交到|通知|付款|转账|回滚|重置|格式化|移动|合并|fix|edit|delete|remove|send|publish|deploy|upload|replace|update|optimize|refactor|migrate|clean|reset|overwrite|notify|merge|close|modify|write)/i;

/** A bare "这个/那个/它" used as the object of an actionable verb (not "这个插件"). */
function isBarePronounTarget(text) {
  if (!ACTIONABLE_VERB.test(text)) return false;
  const re = /(?:这个|那个|它们|它|上面|上述|刚才|前面|后者|前者|这份|那份|this\s+one|that\s+one|the\s+above|\bit\b)/ig;
  let match;
  while ((match = re.exec(text))) {
    const rest = text.slice(match.index + match[0].length);
    const tail = rest.replace(/^\s+/, '');
    if (ACTION_AFTER_PRONOUN.test(tail)) return true;
  }
  return false;
}

/** 冲突对：同句内或"当前要求 vs 近期上下文"命中即视为 P0 矛盾 */
const CONTRADICTION_PAIRS = [
  {
    left: /(只读|不要修改|别改|不改动|不要动|不写入|read[- ]?only|do\s+not\s+(?:edit|modify|write))/i,
    right: /(修改|改动|重写|编辑|修复|删除|覆盖|写入|改(?!装|善|天)|edit|modify|rewrite|delete|overwrite)/i,
    category: 'contradiction:read-only-vs-write',
    question: '本次是只读分析，还是允许修改文件？',
    impact: '同一要求中同时出现"只读/不要改"与"修改/删除"指令',
    options: ['仅只读分析并给出方案', '允许修改（请说明范围）', '先给方案，等我确认再改'],
    default: '先给方案，等我确认再改'
  },
  {
    left: /(保留原文件|不要删除|别删|不覆盖|保留原有|keep\s+the\s+original|do\s+not\s+delete)/i,
    right: /(删除|移除|清空|覆盖|替换原|delete|remove|overwrite)/i,
    category: 'contradiction:preserve-vs-delete',
    question: '原文件需要保留还是删除/覆盖？',
    impact: '同时要求保留原文件与删除或覆盖',
    options: ['保留原件，另存新文件', '确认覆盖/删除原件', '先列变更清单再决定'],
    default: '先列变更清单再决定'
  },
  {
    left: /(不要联网|离线|禁止联网|不查网|offline|no\s+web|do\s+not\s+search)/i,
    right: /(搜索|联网|抓取|在线查询|访问网站|web\s+search|fetch|browse)/i,
    category: 'contradiction:offline-vs-online',
    question: '允许联网检索吗？',
    impact: '同时要求离线与联网/搜索',
    options: ['完全离线，仅用本地信息', '允许联网检索', '需要联网时先问我'],
    default: '需要联网时先问我'
  },
  {
    left: /(只给方案|先别执行|不要动手|仅计划|plan\s+only|do\s+not\s+execute)/i,
    right: /(直接执行|开始改|运行|生成文件|写代码|execute\s+now|run\s+it)/i,
    category: 'contradiction:plan-vs-execute',
    question: '这次只出方案，还是直接动手执行？',
    impact: '同时要求"先别执行"与"直接执行/生成"',
    options: ['只给方案，不执行', '直接执行并修改', '先给方案，确认后再执行'],
    default: '先给方案，确认后再执行'
  },
  {
    left: /(用简体中文|中文输出|用中文|in\s+chinese)/i,
    right: /(全英文|只用英文|用英文输出|english\s+only)/i,
    category: 'contradiction:language',
    question: '输出语言以哪种为准？',
    impact: '同一要求中指定了互相冲突的输出语言',
    options: ['简体中文', '英文', '中英对照'],
    default: '简体中文'
  }
];

function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, MAX_REQUEST_CHARS);
}

function lower(value) {
  return cleanText(value).toLowerCase();
}

function polarityViews(request) {
  const lowerRequest = lower(request);
  const compoundFree = stripCompounds(lowerRequest);
  return {
    lowerRequest,
    compoundFree,
    positiveRequest: stripNegated(compoundFree),
  };
}

function includesAny(textLower, words) {
  return words.some((word) => textLower.includes(word));
}

function shortReason(result, reason, skipped = []) {
  return {
    shouldClarify: false,
    decision: 'proceed',
    reason,
    questions: [],
    notes: [],
    skipped,
    metrics: { rulesFired: [], elapsedMs: 0, ...result?.metrics }
  };
}

function makeIssue({ priority, category, header, question, impact, options, default: fallback, confidence, evidence }) {
  return {
    id: '',
    priority,
    category,
    header,
    question,
    impact,
    options,
    default: fallback,
    confidence,
    evidence
  };
}

/** 规则 1：矛盾检测（同句内 + 与近期用户约束） */
function detectContradictions(request, context, config) {
  const issues = [];
  const { lowerRequest, compoundFree, positiveRequest } = polarityViews(request);
  for (const pair of CONTRADICTION_PAIRS) {
    const hasSpecificLeft = ![
      'contradiction:read-only-vs-write',
      'contradiction:offline-vs-online',
      'contradiction:plan-vs-execute',
    ].includes(pair.category);
    const left = hasAffirmativeConstraint(pair.category, compoundFree, positiveRequest)
      && (!hasSpecificLeft || pair.left.test(positiveRequest));
    const right = pair.right.test(positiveRequest);
    if (left && right) {
      issues.push(makeIssue({
        priority: 'P0',
        category: pair.category,
        header: '要求冲突',
        question: pair.question,
        impact: pair.impact,
        options: pair.options,
        default: pair.default,
        confidence: 0.92,
        evidence: '当前要求内部矛盾'
      }));
      continue;
    }
    // Cross-turn conflicts are opt-in (strictMode): a new turn often legitimately
    // changes the previous instruction, so this heuristic is too noisy by default.
    if (!config?.strictMode) continue;
    const recent = Array.isArray(context.recentUserMessages)
      ? context.recentUserMessages.slice(-2).map(lower).join(' ')
      : '';
    if (recent) {
      const recentView = polarityViews(recent);
      const recentLeft = hasAffirmativeConstraint(pair.category, recentView.compoundFree, recentView.positiveRequest)
        && (!hasSpecificLeft || pair.left.test(recentView.positiveRequest));
      if (!recentLeft || !pair.right.test(positiveRequest)) continue;
      issues.push(makeIssue({
        priority: 'P1',
        category: `${pair.category}:context`,
        header: '上下文冲突',
        question: `${pair.question}（此前要求与本次不一致）`,
        impact: '近期上下文中的约束与本次要求冲突',
        options: pair.options,
        default: pair.default,
        confidence: 0.78,
        evidence: '与近期约束冲突'
      }));
    }
  }
  return issues;
}

/** 规则 2：破坏性 / 不可逆动作 */
function detectDestructive(request, _context, config) {
  const text = lower(request);
  const positiveText = stripNegated(stripCompounds(text));
  const hit = config.destructiveWords.find((word) => positiveText.includes(word));
  if (!hit) return [];
  const hasBroadScope = BROAD_SCOPE.test(text);
  const hasTarget = PATH_LIKE.test(request) || CONCRETE_OBJECT.test(request);
  const hasConfirm = EXPLICIT_CONFIRM.test(text);
  if (hasBroadScope && hasConfirm && hasTarget) return [];
  if (hasTarget && hasConfirm) return [];
  // 仅删除可再生的构建/缓存目录，且无"所有/全部"等宽泛词，不算明显风险
  const regenerable = /\b(node_modules|dist|build|\.cache|tmp|temp|__pycache__|\.venv)\b/i.test(request);
  if (regenerable && !hasBroadScope) return [];

  const priority = hasBroadScope || !hasTarget ? 'P0' : 'P1';
  return [makeIssue({
    priority,
    category: 'destructive-risk',
    header: '破坏性范围',
    question: hasTarget
      ? `确认对「${(request.match(PATH_LIKE) || request.match(CONCRETE_OBJECT) || ['该对象'])[0]}」执行 ${hit} 吗？是否需要先备份？`
      : `要 ${hit} 的具体对象/路径是什么？是否先列出清单由我确认？`,
    impact: '删除、覆盖或重置可能不可恢复，当前范围或备份策略未明确',
    options: ['先列清单让我确认', '仅处理指定路径（我会补充）', '已备份，直接执行'],
    default: '先列清单让我确认',
    confidence: hasBroadScope ? 0.9 : 0.72,
    evidence: `命中高风险动作：${hit}`
  })];
}

/** 规则 3：对外动作（发送/发布/部署/支付） */
function detectExternal(request, _context, config) {
  const text = lower(request);
  const positiveText = stripNegated(stripCompounds(text));
  const hit = config.externalWords.find((word) => positiveText.includes(word));
  if (!hit) return [];
  const hasDestination = DESTINATION.test(request) || CONCRETE_OBJECT.test(request);
  const hasConfirm = EXPLICIT_CONFIRM.test(text);
  if (hasConfirm && (hasDestination || /生产|正式|线上|production/i.test(text))) return [];

  return [makeIssue({
    priority: hasDestination ? 'P1' : 'P0',
    category: 'external-action',
    header: '对外动作',
    question: hasDestination
      ? `确认要立即执行 ${hit} 吗？`
      : `${hit} 的目标对象/接收方是谁？`,
    impact: '对外发送或发布会产生真实外部影响，目标或授权未明确',
    options: ['先起草内容供我确认', '指定目标后执行（我补充）', '确认立即执行'],
    default: '先起草内容供我确认',
    confidence: hasDestination ? 0.72 : 0.88,
    evidence: `命中外部动作：${hit}`
  })];
}

/** 规则 4：缺少具体目标/对象 */
function detectMissingTarget(request, context, config) {
  const text = lower(request);
  const hasAction = includesAny(text, config.actionWords);
  if (!hasAction) return [];
  // 对外动作若已有明确目标或用户已确认，目标已由 external-action 规则覆盖
  if (config.externalWords.some((word) => text.includes(word))
    && (DESTINATION.test(request) || EXPLICIT_CONFIRM.test(text))) return [];
  const hasConcrete = PATH_LIKE.test(request) || CONCRETE_OBJECT.test(request)
    || (context.attachmentCount ?? 0) > 0;
  if (hasConcrete) return [];

  // 是否已有上下文可以提供指代对象
  const recentText = (context.recentUserMessages || []).slice(-2).join(' ');
  if (VAGUE_PRONOUN.test(request) && (PATH_LIKE.test(recentText) || CONCRETE_OBJECT.test(recentText))) {
    return [];
  }
  return [makeIssue({
    priority: 'P1',
    category: 'missing-target',
    header: '目标不明确',
    question: '这次要处理的具体对象、文件或路径是哪一个？',
    impact: '缺少明确目标，容易作用到错误的文件或模块',
    options: ['我补充具体路径/名称', '先扫描并列出候选让我选', '按当前打开的文件处理'],
    default: '先扫描并列出候选让我选',
    confidence: 0.82,
    evidence: '存在执行动词但无具体对象或路径'
  })];
}

/** 规则 5：作用范围过宽 */
function detectMissingScope(request, _context, config) {
  const text = lower(request);
  if (!BROAD_SCOPE.test(text)) return [];
  const mutating = /(改|删除|清理|重构|迁移|覆盖|格式化|优化|重写|edit|delete|clean|refactor|migrate|overwrite)/i.test(text);
  if (!mutating) return [];
  if (EXPLICIT_CONFIRM.test(text) && PATH_LIKE.test(request)) return [];

  return [makeIssue({
    priority: 'P1',
    category: 'missing-scope',
    header: '作用范围',
    question: '这次改动覆盖哪些范围？是否包含子目录/历史文件？',
    impact: '宽泛量词叠加写操作，可能波及预期之外的文件',
    options: ['仅当前目标文件', '仅当前目录（不含子目录）', '包含递归子目录（先列清单）'],
    default: '仅当前目标文件',
    confidence: 0.76,
    evidence: '宽泛范围词 + 写操作'
  })];
}

/** 规则 6：交付形式/保存位置缺失 */
function detectMissingOutput(request, _context, config) {
  const text = lower(request);
  // 纯发送/发布动作不涉及"生成内容的交付形式"
  if (config.externalWords.some((word) => text.includes(word)) && !/(生成|写(?:一?份|个)?|创建|make|generate|write)/i.test(text)) {
    return [];
  }
  const creating = /(生成|写(?:一?份|个)?|创建|导出|输出|做一?份|报告|文档|方案|总结|清单|表格|ppt|代码|脚本|页面|图|make|generate|create|export|write)/i.test(text);
  if (!creating) return [];
  if (SPEC_OUTPUT.test(request)) return [];
  if (PATH_LIKE.test(request)) return [];
  if (request.length <= 6) return [];

  return [makeIssue({
    priority: 'P1',
    category: 'missing-output',
    header: '交付形式',
    question: '结果需要什么形式、保存在哪里？',
    impact: '输出格式或落盘位置未定，可能生成不符合预期的内容或文件',
    options: ['直接在对话中给出', '保存为 Markdown 文件', '保存为指定格式（我补充说明）'],
    default: '直接在对话中给出',
    confidence: 0.7,
    evidence: '生成/创建类任务缺少格式与位置说明'
  })];
}

/** 规则 7：指代不明且上下文无法消解 */
function detectAmbiguousPronoun(request, context) {
  const text = cleanText(request);
  // Only a bare "这个/那个/它" in object position. "这个插件" or "这份代码"
  // is an attributive phrase with its own noun and must not block.
  if (!isBarePronounTarget(text)) return [];
  // 同句已有路径或可由工作目录解析的对象（"这个仓库/当前项目"）不算指代不明
  if (PATH_LIKE.test(text) || CWD_RESOLVABLE.test(text) || CONCRETE_OBJECT.test(text)) return [];
  if (/(其它文件|其他文件|其它|其他)/.test(text) && CONCRETE_OBJECT.test(text)) return [];
  const recent = (context.recentUserMessages || []).slice(-2).join(' ');
  const assistant = (context.recentAssistantMessages || []).slice(-1).join(' ');
  const resolvable = PATH_LIKE.test(recent) || CONCRETE_OBJECT.test(recent)
    || PATH_LIKE.test(assistant) || CONCRETE_OBJECT.test(assistant);
  if (resolvable) return [];
  return [makeIssue({
    priority: 'P1',
    category: 'ambiguous-pronoun',
    header: '指代对象',
    question: '「这个/它/上面」具体指哪一个对象？',
    impact: '上下文中找不到明确指代，容易操作错对象',
    options: ['我补充说明', '按最近处理过的对象', '先列出候选让我确认'],
    default: '先列出候选让我确认',
    confidence: 0.8,
    evidence: '动作指向裸指代且近期上下文无可解析对象'
  })];
}

/** 规则 8：引用了不存在的附件/链接 */
function detectMissingAttachment(request, context) {
  if (!/(附件|截图|这张图|这份文件|该链接|上面的图|attached|the\s+link|this\s+image)/i.test(request)) return [];
  if ((context.attachmentCount ?? 0) > 0 || (context.linkCount ?? 0) > 0) return [];
  const recent = (context.recentUserMessages || []).join(' ');
  if (PATH_LIKE.test(recent)) return [];
  return [makeIssue({
    priority: 'P1',
    category: 'missing-input',
    header: '缺少输入',
    question: '提到的附件/链接/文件没有随消息提供，是否重新上传或给出路径？',
    impact: '缺少关键输入，执行会基于错误假设或失败',
    options: ['我重新提供', '改用文字描述', '按现有上下文推断'],
    default: '我重新提供',
    confidence: 0.85,
    evidence: '引用了输入材料但会话中不存在'
  })];
}

/** 规则 9：主观质量标准（仅 P2，默认不打断） */
function detectVagueCriteria(request) {
  const hit = /(好看|优雅|合适|适当|更好|更顺|优化|提升|改善|精简|美观|user[- ]?friendly|cleaner)/i.exec(request);
  if (!hit) return [];
  const measurable = /(\d+|百分比|%|毫秒|ms|秒|字以内|条以内|指标|标准|规范|fps|kb|mb)/i.test(request);
  if (measurable) return [];
  return [makeIssue({
    priority: 'P2',
    category: 'vague-criteria',
    header: '验收标准',
    question: `「${hit[0]}」的验收标准是什么？`,
    impact: '主观描述可能导致反复返工，但通常可边做边确认',
    options: ['按行业通用最佳实践', '性能/可读性优先', '我补充具体指标'],
    default: '按行业通用最佳实践',
    confidence: 0.62,
    evidence: '缺少可衡量标准'
  })];
}

const RULES = [
  detectContradictions,
  detectDestructive,
  detectExternal,
  detectMissingTarget,
  detectMissingScope,
  detectMissingOutput,
  detectAmbiguousPronoun,
  detectMissingAttachment,
  detectVagueCriteria
];

/**
 * 主入口：检查当前要求、上下文与约束，返回筛选后的澄清问题。
 *
 * @param {{ request: string, context?: object, constraints?: object }} input
 * @param {object} [rawConfig]
 * @returns {CheckResult}
 */
export function checkRequirement(input, rawConfig = {}) {
  const started = Date.now();
  const config = normalizeConfig(rawConfig);
  const request = cleanText(input?.request);
  const context = input && typeof input.context === 'object' && input.context !== null ? input.context : {};
  const constraints = input && typeof input.constraints === 'object' && input.constraints !== null ? input.constraints : {};

  const baseMetrics = { rulesFired: [], elapsedMs: 0 };
  if (!config.enabled) return shortReason(null, '插件已禁用');
  if (!request) return shortReason(null, '空请求，无需检查');
  if (context.sourceKind && context.sourceKind !== 'user') {
    return shortReason(null, `非用户直接指令（source=${context.sourceKind}），跳过检查`);
  }
  if (context.alreadyAskedInTurn) return shortReason(null, '本轮已经向用户提问，避免重复打断');

  const textLower = lower(request);
  const hasSkip = config.skipPatterns.some((pattern) => textLower.includes(pattern));
  const positiveText = stripNegated(stripCompounds(textLower));
  const hasDestructive = config.destructiveWords.some((word) => positiveText.includes(word));
  const hasExternal = config.externalWords.some((word) => positiveText.includes(word));
  const hasHighImpact = hasDestructive || hasExternal;

  // 用户明确要求不打断：仅保留 P0 破坏性/外部风险（且 respectSkipForP0=false）
  if (hasSkip) {
    if (config.respectSkipForP0 || !hasHighImpact) {
      return shortReason(null, '用户明确要求直接执行，跳过澄清');
    }
  }

  // 纯问答 / 寒暄 / 对上一问的短回复：不构成任务
  const isReadOnly = includesAny(textLower, config.readOnlyWords);
  const hasAction = includesAny(textLower, config.actionWords);
  if (!hasHighImpact && (!hasAction || (isReadOnly && !hasAction))) {
    return shortReason(null, '问答或寒暄类消息，无需澄清');
  }
  if (!hasHighImpact && SKIP_ANSWER.test(request)) return shortReason(null, '看起来是对澄清问题的回答');
  if (!hasHighImpact && request.length <= 12 && SHORT_QUESTION.test(request)) {
    return shortReason(null, '简短追问，无需澄清');
  }
  if (!hasHighImpact && request.length <= 20) {
    const lastAssistant = (context.recentAssistantMessages || [])[0] || '';
    if (SHORT_QUESTION.test(lastAssistant.trim())) {
      return shortReason(null, '对上一轮助手提问的简短回复');
    }
  }
  // 用户自定义约束里已经显式给出"不提问"
  if (constraints.noClarification === true) return shortReason(null, '会话约束禁止澄清提问');

  // 执行规则并收集候选
  const candidates = RULES.flatMap((rule) => {
    try {
      return rule(request, { ...context, constraints }, config) || [];
    } catch {
      return [];
    }
  });

  // 问题筛选（按顺序应用，保证不误打断）
  const minRank = PRIORITY_RANK[config.minPriority] ?? PRIORITY_RANK.P1;
  const confident = candidates.filter((issue) => issue.confidence >= config.minConfidence);
  const rankEligible = confident.filter((issue) => PRIORITY_RANK[issue.priority] >= minRank);
  // Default: only the high-confidence categories may block. strictMode keeps the
  // broader heuristic set (destructive / external / missing output / scope ...).
  const eligible = config.strictMode
    ? rankEligible.filter((issue) => issue.priority === 'P0' || issue.priority === 'P1')
    : rankEligible.filter((issue) => DEFAULT_BLOCKING_CATEGORY.test(issue.category));

  if (hasSkip) {
    // "直接做/不用问" 跳过默认澄清；严格模式只保留 P0。
    const kept = eligible.filter((issue) => issue.priority === 'P0');
    if (!config.strictMode || kept.length === 0) return shortReason(null, '用户明确要求直接执行，跳过澄清');
    eligible.length = 0;
    eligible.push(...kept);
  }

  // 去重：同类别只保留最高优先级/最高置信度的一条
  const byCategory = new Map();
  for (const issue of eligible) {
    const prev = byCategory.get(issue.category);
    if (!prev || PRIORITY_RANK[issue.priority] > PRIORITY_RANK[prev.priority]
      || (PRIORITY_RANK[issue.priority] === PRIORITY_RANK[prev.priority] && issue.confidence > prev.confidence)) {
      byCategory.set(issue.category, issue);
    }
  }

  const sorted = [...byCategory.values()].sort((a, b) =>
    (PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority]) || (b.confidence - a.confidence));

  // 只有 P0/P1 才会触发打断；P2 仅作为可选非阻塞备注
  const blocking = sorted
    .filter((issue) => issue.priority === 'P0' || issue.priority === 'P1')
    .slice(0, config.maxQuestions)
    .map((issue, index) => ({
      ...issue,
      id: `q${index + 1}`
    }));

  // Non-blocking notes: in strict mode only P2; by default every candidate that is
  // not one of the blocking categories (e.g. destructive/external/missing-output).
  const noteCandidates = config.strictMode
    ? confident.filter((issue) => issue.priority === 'P2')
    : confident.filter((issue) => !DEFAULT_BLOCKING_CATEGORY.test(issue.category));
  const noteByCategory = new Map();
  for (const issue of noteCandidates) {
    if (eligible.some((q) => q.category === issue.category)) continue;
    const prev = noteByCategory.get(issue.category);
    if (!prev || PRIORITY_RANK[issue.priority] > PRIORITY_RANK[prev.priority]
      || (PRIORITY_RANK[issue.priority] === PRIORITY_RANK[prev.priority] && issue.confidence > prev.confidence)) {
      noteByCategory.set(issue.category, issue);
    }
  }
  const notes = config.includeLowPriority && !hasSkip
    ? [...noteByCategory.values()]
      .sort((a, b) => (PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority]) || (b.confidence - a.confidence))
      .slice(0, 2)
      .map((issue, index) => ({ ...issue, id: `n${index + 1}` }))
    : [];

  const rulesFired = [...new Set([...blocking, ...notes].map((issue) => issue.category))];
  const shouldClarify = blocking.length > 0;

  return {
    shouldClarify,
    decision: shouldClarify ? 'ask' : 'proceed',
    reason: shouldClarify
      ? `检测到 ${blocking.length} 个影响实现结果的高优先级未决问题（${rulesFired.join(', ')}）`
      : '未检测到会影响实现结果的明显问题，直接执行',
    questions: blocking,
    notes,
    skipped: confident
      .filter((issue) => ![...blocking, ...notes].some((kept) => kept.category === issue.category))
      .map((issue) => issue.category),
    metrics: {
      rulesFired,
      candidateCount: candidates.length,
      elapsedMs: Date.now() - started
    }
  };
}

/**
 * @typedef {object} CheckResult
 * @property {boolean} shouldClarify - 是否需要暂停执行并向用户提问
 * @property {'ask'|'proceed'} decision
 * @property {string} reason
 * @property {Array<{id:string,priority:'P0'|'P1'|'P2',category:string,header:string,question:string,impact:string,options:string[],default:string,confidence:number,evidence:string}>} questions
 * @property {Array<object>} notes - 非阻塞备注（默认空）
 * @property {string[]} skipped - 被筛选规则剔除的类别
 * @property {{rulesFired:string[],candidateCount?:number,elapsedMs:number}} metrics
 */

export { DEFAULT_CONFIG };
