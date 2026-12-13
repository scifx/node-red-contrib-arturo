# 更新日志 / Changelog

本项目的所有重要变更都记录在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.0.1] - 2026-12-13

### 修复

- **输出永远是完整消息**：脚本结束时 `msg` 是字典 → 以原消息为底、用脚本里的键覆盖
  （脚本优先，`_msgid`、`topic`、`req`/`res`、自定义字段等没动的键全部保留）；
  是字符串/数字/块等非字典值 → 只替换**原消息**的 `payload`。
  节点不再可能只把 `{ payload }` 发给下游。
- **`sends` 同样如此**：`sends` 里的每条消息都以原消息为底合并，不会只剩你写的那几个键。
- **错误分支（输出 2）保留完整原消息**：`cloneMessage()` 在循环引用 / 无法 JSON 序列化时
  不再退化成 `{ payload }`；`msg.req` / `msg.res` 仍会被还原成真实对象，`http response` 正常回包。
- **先发消息，再报错**：错误时先把完整消息发到输出 2，再触发 `node.error()` / `done(err)`，
  保证 Catch 节点里拿到的就是那条消息。
- **缺少编码快照时**用实时 `msg` 兜底构建输出，任何情况下返回的都是完整消息对象。

### 变更

- **超时默认 `0` = 不限制**（原来默认 `10000` ms）。只有填 `>0` 的毫秒数才启用看门狗；
  `0`、空、负数、非法值都表示不限制，`lib/runner.js` 也只在 `timeout > 0` 时才创建定时器。
- 编辑器默认值 / 占位符 / 帮助文案、以及 `examples/flow.json` 里的 `timeout` 全部改为 `0`。

### 文档与测试

- README 与节点内帮助更新了「输出规则」「错误处理」「超时」等章节。
- 新增 `test/run-tests.js`（`npm test`，29 项：输出规则、超时解析、真实 Arturo 引擎测试）。
- 新增 `test/integration-node-red.js`（`npm run test:integration`，真实 Node-RED 4 项 HTTP 流程测试）。

### 升级提示

- 旧流程里**显式保存过**的 `timeout` 值不会被改动；只有新建节点的默认值变成 `0`（不限制）。
- 脚本用 `msg: #[...]` 整体替换消息时，现在会保留原消息的其余字段；
  想彻底丢弃这条消息仍然用 `msg: null`。

## [1.0.0] - 2026-11-30

首个版本：

- 在独立子进程中执行 Arturo 脚本，**不阻塞** Node-RED 事件循环；真并行，可配置最大并发
- 超时看门狗，超时杀掉整个进程组（自 1.0.1 起默认关闭）
- 与 `function` 节点同构的 `msg` 语义、`sends` 多输出、`flow` / `global` 上下文读写
- `Buffer` / `Date` / `RegExp` 类型保真；`msg.req` / `msg.res` 快照与还原
- 语法错误秒回、错误行号换算成编辑器行号、错误同时触发 `node.error`（Catch 节点可捕获）
