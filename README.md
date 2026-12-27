# dsh-requirement-clarifier · 执行前需求检查与澄清

GitHub 仓库：<https://github.com/Zeroalpha-cn/dsh-requirement-clarifier> · [下载 v1.1.1 安装包](https://github.com/Zeroalpha-cn/dsh-requirement-clarifier/releases/download/v1.1.1/dsh-requirement-clarifier-1.1.1.zip)

DeepSeek Harness（dsh）插件。在用户请求的第一个模型步骤前，用确定性规则检查是否存在**会影响实现结果**的歧义；只有高置信问题才在系统提示词中加入一段简短的澄清指令，由模型使用原生 `ask_user_question` 提问。

## 安装

下载 Release 中的 `dsh-requirement-clarifier-1.1.1.zip`，解压得到 `dsh-requirement-clarifier/`，然后执行：

```powershell
dsh plugin --profile desktop add "<解压目录的绝对路径>"
```

重启 DSH 并刷新对话页。完整步骤和卸载方式见 [INSTALL.md](./INSTALL.md)。

## 工作方式

1. `agent/inbox/claimed` 在 DSH 首次装配系统提示词**之前**触发；插件在这里检查本轮第一条真实用户消息（`source.kind === 'user'`）。
2. 检查结果在本轮内保留：DSH 拼装的 system prompt section 在首步就包含它，模型先读文件也不会把它撤掉。
3. 一旦模型（或其它插件）发起 `user-questions/request`，或回合结束 / 会话销毁，section 立即撤回。
4. 若模型没有提问并继续执行，插件不会强制阻止；它只是提示词建议。DSH 的 `ask_user_question` 仍由模型决定是否调用。

## 默认规则（保守）

默认只有三类问题会阻塞，其余规则仅作非阻塞提示（`includeLowPriority: true` 时出现在 section 中）：

- **missing-input**：请求明确提到附件/截图/文件/链接，但当前消息或近期上下文没有对应输入。
- **ambiguous-pronoun**：`这个/那个/它` 后面没有名词（裸指代），且是修改、删除、发送等动作的对象，近期上下文也解析不了。`这个插件`、`这份代码` 不算。
- **contradiction**：同一条要求内对同一对象/范围给出互相冲突的明确指令。`只修改 X，不要修改其他文件` 不算冲突。

`destructive-risk`、`external-action`、`missing-output`、`missing-scope`、`missing-target` 等较宽的启发式规则默认只进 notes；把 `strictMode` 设为 `true` 才会让它们参与阻塞。注意严格模式可能误报（例如“发布说明”“部署失败”“测试覆盖率”这类名词组合已做排除，但仍不是语义级判断）。

矛盾检测会先分辨否定词的作用范围：“只读分析，不修改任何文件”“不要修改其他文件，只修改 src/a.js”“不要联网搜索，直接写报告”“用中文说明，不要用英文输出”都是明确要求，不会触发冲突；同一句已经给出对象时，后面的裸指代也可以由该对象解析。只有同时要求只读和修改、保留和删除、中文和英文输出等真正冲突才会进入 P0。

## 配置

在 `cordis.patch.yml` 的 `dsh-requirement-clarifier` 行 `config` 中覆盖；插件不声明 Config schema，因此配置直接作为原始对象读取。

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否启用 |
| `strictMode` | `false` | 是否让宽启发式规则参与阻塞 |
| `minPriority` | `P1` | 允许阻塞的最低优先级（P0/P1/P2） |
| `maxQuestions` | `3` | 单次最多提问数 |
| `minConfidence` | `0.6` | 规则置信度下限 |
| `includeLowPriority` | `false` | 是否把非阻塞候选附在 section 中 |
| `maxSectionChars` | `1400` | 注入 section 的最大长度 |
| `recentMessageWindow` | `6` | 保留的近期用户消息条数 |
| `useNativeQuestionUI` | `false` | 实验性：跳过模型指令，在 `agent/pre-step` 直接调用 `ctx.userQuestions.ask` 弹出提问卡；开启时不注入提示词 section |
| `respectSkipForP0` | `false` | 用户说“直接做”时是否也跳过 P0 |
| `skipPatterns` / `destructiveWords` / `externalWords` / `readOnlyWords` / `actionWords` | 见 `lib/config.js` | 词表覆盖 |
| `log` | `false` | 调试日志 |

## 已知限制

- 规则引擎是字符串启发式，不是语义理解；它宁可漏报也不愿打断。需要更主动检查时用 `strictMode`，但请预期误报。
- 默认模式只是**提示模型先问**，不能保证模型一定提问；要由插件直接弹出提问卡（不依赖模型决定）请把 `useNativeQuestionUI` 设为 `true`，并接受它依赖 `userQuestions` 服务与交互界面。
- 状态仅在内存中，按会话保留到 `session/disposed` 或 `turn/end`；插件重载 / 宿主重启后从下一轮开始重新计算。
- 兼容范围：已在 DSH `0.3.0-rc.5` 与 `0.4.0-rc.1`（desktop profile）验证；`engines.dsh` 声明为 `>=0.3.0-rc.5 <0.4.0-0 || ^0.4.0-rc.1`。

## 自检

```bash
node --check lib/index.js && node --check lib/analyzer.js && node --check lib/session-state.js
node tools/smoke.mjs
```
