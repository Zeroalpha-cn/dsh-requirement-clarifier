# 安装 `dsh-requirement-clarifier`

适用于 DeepSeek Harness（dsh）`0.3.0-rc.5` 与 `0.4.0-rc.1` 的 desktop profile。

## 安装

1. 从 [Releases](https://github.com/Zeroalpha-cn/dsh-requirement-clarifier/releases) 下载 `dsh-requirement-clarifier-1.1.1.zip`，解压得到 `dsh-requirement-clarifier/` 目录。
2. 把目录放到长期稳定的位置（不要放进 `.dsh\profiles\desktop`，也不要给目录名加版本号）。
3. 用 DSH 自带的 CLI 安装：

```powershell
dsh plugin --profile desktop add "<解压目录的绝对路径>"
```

`dsh.cmd` 的常见位置是 DSH 安装目录下的 `resources/runtime/cli/bin/dsh.cmd`；桌面版用户也可以关闭并重启 DSH。

4. 完全退出并重新启动 DSH，再刷新对话页。

## 确认安装

- desktop profile 的 `package.json` 中 `dependencies.dsh-requirement-clarifier` 存在；
- `dsh.profile.bundles` 包含 `dsh-requirement-clarifier`；
- 在插件管理器中该插件显示为启用。

## 默认行为

默认 `useNativeQuestionUI: false`：插件会在首轮注入「执行前需求检查」指令，由模型调用 `ask_user_question` 提问。要直接由插件弹卡，可把配置文件中的 `useNativeQuestionUI` 设为 `true`（依赖当前 DSH 的用户提问服务）。

## 卸载

```powershell
dsh plugin --profile desktop remove dsh-requirement-clarifier
```

卸载只会移除插件本身，不会修改会话记录。
