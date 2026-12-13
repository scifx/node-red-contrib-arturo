# node-red-contrib-arturo

> 在 Node-RED 里用 [Arturo](https://arturo-lang.io) 语言处理消息的节点 —— 等价替换 `function` 节点，
> 但脚本运行在**独立的子进程**里，**永远不会阻塞 Node-RED**。
>
> **版本**：1.1.0（变更见 [CHANGELOG.md](CHANGELOG.md)）
>
> **前置条件**：本机需要已安装 Arturo（`arturo --version` 能跑）。本节点不打包、也不下载二进制，
> 默认用 `PATH` 上的 `arturo`，也可用 `ARTURO_BIN` 或节点属性指定绝对路径。

```arturo
; 一个 arturo 节点里的代码长这样
text: to :string msg\payload
msg\payload: #[
    "upper": upper text
    "length": size text
    "words": size split.words text
]
```

---

## 为什么需要它

Node-RED 是**单线程**的。`function` 节点里的代码直接跑在主进程的事件循环上，所以：

* 一个 `while(true)`、一次大 JSON 解析、一次同步加密 → **整个 Node-RED 卡死**，所有流程、所有 HTTP 请求、编辑器心跳都一起停摆；
* 多个 function 节点根本不存在"并行"，只能排队；
* 脚本里的未捕获异常有可能拖垮运行时。

本节点换了一种执行模型：**每条消息 → 一个独立的 Arturo 子进程 → 结果回到 Node-RED**。
全部异步（`child_process.spawn` + `fs.promises`），因此：

| | function 节点 | arturo 节点 |
|---|---|---|
| 死循环 / 重 CPU 脚本 | 卡死整个 Node-RED | 只占一个子进程（可设置超时杀掉） |
| 并行度 | 无（单线程排队） | 真并行，可配置并发上限 |
| 脚本崩溃 | 可能影响运行时 | 只影响这一条消息 |
| 语言 | JavaScript | Arturo |
| 每条消息开销 | ~0 | 约 7 ms（进程启动 + 两次 JSON 落盘） |

---

## 特性

* ✅ **不阻塞**：脚本在子进程里跑，事件循环始终空闲（实测：3 个重 CPU 脚本并行时，事件循环最大延迟 **2 ms**）
* ✅ **真并行**：多条消息同时执行，可设置最大并发数
* ✅ **超时看门狗（默认关闭）**：默认 `0` = 不限制运行时间；填 `>0` 的毫秒数则超时强制杀掉整个进程组，避免死循环拖死流程
* ✅ **语法错误秒回**：Arturo VM 在解析失败后会挂住，本节点检测到 parse error 立即终止并报错（约 160 ms 出结果）
* ✅ **错误行号已换算**：报错时直接显示你在编辑器里写的第几行 + 代码片段
* ✅ **与 function 节点同构的消息语义**：`return msg` / `return data` 都能用；改 `msg` 也行；**发出去的一定是完整消息**（不会只剩 `payload`）；`return null` 丢弃；可发多条 / 多发到输出 2
* ✅ **上下文**：读 `flow` / `global` 快照，写 `flowSet` / `globalSet` / `flowUnset` / `globalUnset`
* ✅ **类型保真**：`Buffer`、`Date`、`RegExp` 穿越进程边界后自动还原
* ✅ **兼容 http in/out**：`msg.req` / `msg.res` 会被还原成真实对象，`http response` 节点照常工作
* ✅ **零 npm 依赖**：不打包、也不下载任何二进制，直接用你系统里已安装的 Arturo（`PATH` / `ARTURO_BIN` / 节点指定路径）
* ✅ **出错同时触发 `node.error`**：Catch 节点仍可捕获

---

## 安装

### 1. 装到你的 Node-RED 用户目录（推荐）

```bash
# 假设这个包在 ~/node-red-contrib-arturo
cd ~/.node-red
npm install /home/你的用户名/node-red-contrib-arturo

# 然后重启 Node-RED
node-red
```

> Windows 用户把路径换成 `C:\path\to\node-red-contrib-arturo`（`cd %USERPROFILE%\.node-red`）。

### 2. 全局安装（如果你的 Node-RED 是全局装的）

```bash
npm install -g /path/to/node-red-contrib-arturo
```

### 3. 离线安装（用打包好的 tgz，无需源码目录）

```bash
cd ~/.node-red
npm install /path/to/node-red-contrib-arturo-1.1.0.tgz
# 重启 node-red 即可
```

### 4. 手动安装

把整个目录复制到 `~/.node-red/node_modules/node-red-contrib-arturo/`，重启 Node-RED。

### 5. 验证

打开编辑器，左侧调色板 **function** 分类下会出现 **“arturo”** 节点。
拖一个出来，双击 → 点 **“检测”** 按钮，应显示：

```
✓ Arturo 0.10.0 — /usr/local/bin/arturo (PATH)
```

### 6. 前置条件：本机要有 Arturo（本节点不打包、也不下载二进制）

节点自己不会带 Arturo，也不联网下载，它只用你机器上已有的 `arturo` 可执行文件，按以下顺序查找：

1. 节点属性里的 **“Arturo 路径”**（绝对路径，或 `PATH` 上的命令名）
2. 环境变量 `ARTURO_BIN`
3. **`PATH` 上的 `arturo`**
4. 几个常见安装位置（`~/.arturo/bin/arturo`、`~/.local/bin/arturo`、`/usr/local/bin/arturo` 等）

安装 Arturo（任选其一）：

```bash
# Linux / macOS 官方安装脚本
curl -sSL https://get.arturo-lang.io | sh

# macOS Homebrew
brew install arturo

# Arch Linux
yay -S arturo

# 或者从 GitHub Releases 下载预编译包，解压后放到 PATH 里
# https://github.com/arturo-lang/arturo/releases
arturo --version     # 先确认能跑
```

> **给以服务方式运行的 Node-RED 的提示**：systemd / Docker / pm2 之类启动的 Node-RED
> 往往拿不到你 shell 里的 `PATH`。这种情况下最省事的做法是在环境里写死：
>
> ```bash
> export ARTURO_BIN=/home/you/.arturo/bin/arturo     # 然后重启 node-red
> ```
>
> 或者直接在节点属性里填 “Arturo 路径”。两种方式都支持。
>
> **注意**：官方 Linux 的 “full” 构建依赖 GTK/WebKit，无图形界面的服务器上建议用
> `arturo-*-linux-amd64-mini.zip`（零额外依赖）。本节点在 full / mini / 0.10.0 / 0.10.1 上均已通过测试。

---

## 快速上手

1. 拖一个 `inject` → `arturo` → `debug`
2. inject 里把 payload 设成 `hello`
3. arturo 节点里写：

```arturo
msg\payload: upper to :string msg\payload
```

4. Deploy，点 inject 左侧按钮 → debug 面板显示 `HELLO`。

也可以直接导入示例流程：**菜单 → 导入 → 选择 `examples/flow.json`**（包含 7 个可直接运行的例子）。

---

## 节点用法手册

### 可用的变量

| 变量 | 说明 |
|---|---|
| `msg` | 收到的消息（字典）。**改它就是改输出**，也可以 `return` 别的值 |
| `flow` | flow 上下文快照（字典，只读） |
| `global` | global 上下文快照（字典，只读） |
| `node` | 本节点信息：`node\id`、`node\name`、`node\type` |
| `sends` | 可选，用来发多条消息 / 发到输出 2 |
| `flowSet` `/` `globalSet` | 可选，要写入上下文的键值 |
| `flowUnset` `/` `globalUnset` | 可选，要删除的上下文键 |

取值与赋值都用 Arturo 的路径语法：`msg\payload`、`msg\payload\user\name`、`flow\counter`。

> 键名不是合法标识符时（如 `a-b`、`_msgid` 一般没问题，但含空格或点的键）用 `get msg "键"` 读。

### 输出规则（和 function 节点一致）

方式一：直接改 `msg`（最省事）：

```arturo
msg\payload: "done"
msg\topic: "arturo"
```

方式二：`return`（和 function 节点一模一样）：

```arturo
msg\payload: "done"
return msg
```

```arturo
data: msg
data\payload: "well"
return data
```

```arturo
; 丢弃这条消息（不发送）
return null

; 或者
msg: null
```

**`return` 的规则：**

* `return <字典>` → 作为输出消息（仍然是**完整消息**：以原消息为底合并，`_msgid`、`req`/`res` 等都在）；
* `return <字符串/数字/块>` → 放进原消息的 `payload`；
* `return null` → 丢弃这条消息（不发送）；
* **不写 `return`** → 用脚本结束时的 `msg`（老写法完全不受影响）；
* `return` 会**立即结束脚本**：它后面的代码不再执行，但变量作用域、`sends`、`flowSet` 和报错行号都不受影响；
* `return` 用在 `if [...]` / `unless` / `while` / `do` / `try` 这些普通块里也能提前结束脚本；
* 你自己在 `function [...]`、`$[...]`、`map ... 'n [...]` 这类**函数/lambda 里**写的 `return` 仍然是 Arturo 原生语义（只返回那个函数），节点不会改写它。

> Arturo 本身只在函数里允许 `return`；本节点会把**脚本级**的 `return` 改写成内部辅助调用，
> 所以你在节点里写的 `return msg` 能按函数节点的方式工作。

**输出的永远是完整消息，不会只剩 `msg.payload`：**

* 脚本结束时 `msg` 是字典 → 它就是输出消息；如果它是你新建的字典，会**叠加在原消息之上**
  （你写的键优先，原消息里你没动的键 —— `_msgid`、`topic`、`req`/`res`、自定义字段 —— 都会保留），
  所以 `msg: #["payload": "x"]` 也不会把整条消息缩成一个 payload；
* 脚本结束时 `msg` 是字符串/数字/块等非字典值 → 它被放进**原消息**的 `payload`，其它字段照旧保留；
* 出错/超时走输出 2 时，发出去的同样是**完整原消息** + `msg.error`。

发多条消息 / 发到输出 2：

```arturo
'sends ++ #[port: 0 msg: #["payload": "第一条"]]
'sends ++ #[port: 0 msg: #["payload": "第二条"]]
'sends ++ #[port: 1 msg: #["payload": "发到错误输出"]]
```

只要 `sends` 非空，就只按 `sends` 发送（顺序保持一致），`msg` 本身不再自动发送。
`sends` 里的每条消息同样是**完整消息**（以原消息为底，用你写的键覆盖），不会只剩你写的那几个键。

### 上下文

```arturo
; 读（快照）
count: 0
if key? flow "hits" [
    count: flow\hits
]

; 写
flowSet\hits: count + 1
globalSet\lastSeen: to :string now

; 删
'flowUnset ++ "obsoleteKey"
```

返回的是快照：脚本运行期间别人改了上下文你读不到，你只写回自己显式 set 的键
（不会覆盖同一时刻其它节点写入的键）。想关闭上下文注入：取消勾选 “注入并回写 flow/global 上下文”。

### 错误处理

脚本出错 / 超时，会同时：

* 把**完整原消息**（`_msgid`、`topic`、自定义字段…… 一个不少，不会只剩 `payload`）发到**输出 2**，
  并挂上一个 `msg.error`：

```json
{
  "source": "arturo",
  "kind": "runtime",            // runtime | syntax | timeout | binary | output
  "message": "Arturo Arithmetic Error: Division by zero (line 3)",
  "line": 3,                    // 已换算成编辑器行号
  "snippet": "► 3 │ msg\\payload: a / b",
  "details": "完整的 Arturo 原始错误输出",
  "stdout": "脚本 print 的内容"
}
```

* 调用 `node.error(...)`（**Catch 节点可以捕获**），节点下方显示红色状态；错误消息会**先**发到输出 2，
  再触发 `node.error`，所以 Catch 节点里一定拿得到那条消息。

### 类型是怎么穿越进程边界的

消息以 JSON 形式传给子进程，以下类型会被编码后再还原：

| JS 类型 | Arturo 里看到的样子 | 回来后 |
|---|---|---|
| `Buffer` | `#["__nrArturoType": "buffer" "base64": "aGVsbG8="]` | 还原成 `Buffer` |
| `Date` | `#["__nrArturoType": "date" "iso": "2026-11-28T…"]` | 还原成 `Date` |
| `RegExp` | `#["__nrArturoType": "regexp" "source": "…" "flags": "gi"]` | 还原成 `RegExp` |
| 函数 / Stream | 丢弃（`node.debug` 里有提示） | 顶层键会用原对象还原 |
| 循环引用 | 标记为 `#["__nrArturoType": "circular"]` | 顶层键用原对象还原 |
| `msg.req` / `msg.res` | 只读快照（method/url/query/headers/params/body…） | **还原成真实对象**，`http response` 正常 |

Buffer 的用法：

```arturo
; 把 Buffer 当文本读
text: decode msg\payload\base64
msg\payload: #["text": text "bytes": size text]

; 生成一个 Buffer 回传（encode 是 base64 编码）
msg\other: #["__nrArturoType": "buffer" "base64": encode "hello"]
```

### 节点选项

| 选项 | 默认 | 说明 |
|---|---|---|
| 超时 (ms) | `0` | `0` = 不限制运行时间；填 `>0` 的毫秒数则超时后杀掉脚本进程组，消息走错误分支 |
| 最大并发 | `0` | `0` = 不限（消息按到达顺序并发执行）；设为 `8` 这类值可削峰 |
| Arturo 路径 | 空 | 空 = 自动查找；可填绝对路径或 PATH 上的命令名 |
| 工作目录 | 空 | 空 = 用临时目录（脚本结束自动删除）；填了则脚本里的相对路径相对它解析 |
| 注入并回写上下文 | 开 | 关闭可减少开销（大上下文场景） |
| 把 print 写入日志 | 开 | 脚本里 `print` 的内容写到 Node-RED 日志 |
| 显示运行状态/耗时 | 关 | 节点下方显示 `12 ms` 之类的状态 |

---

## 示例

`examples/flow.json` 里的 7 个例子（都已实测跑通）：

```arturo
; ① 文本处理
text: to :string msg\payload
msg\payload: #["text": text "upper": upper text "length": size text "words": size split.words text]

; ② 字典与计算
person: #["name": "Ada" "age": 37]
msg\payload: #["greeting": "Hi " ++ person\name "adult": person\age >= 18 "nextYear": person\age + 1]

; ③ 列表处理（map）
msg\payload: map msg\payload 'n [n * n]

; ④ 上下文计数器
count: 1
if key? flow "hits" [ count: flow\hits + 1 ]
flowSet\hits: count
msg\payload: #["hits": count]

; ⑤ CPU 重活（不会卡住 Node-RED）
i: 0
while [i < 3000000] [i: i + 1]
msg\payload: #["iterations": i]

; ⑥ 出错演示（跑到输出 2）
a: 10
b: 0
msg\payload: a / b

; ⑦ return 写法（和 function 节点一样）
data: msg
data\payload: #["returned": true "upper": upper to :string data\payload]
return data
```

更多（已验证的）片段：

```arturo
; 正则提取
text: to :string msg\payload
msg\payload: #["digits": match text "\\d+" "tags": match text "#\\w+"]

; 求和 / 循环
total: 0
loop 1..10 'i [ total: total + i ]
msg\payload: total

; 时间
msg\payload: #["iso": to :string now "year": to :string .format: "yyyy" now]

; 读工作目录下的文件
msg\payload: read "data.json"
```

> **注意 Arturo 的两个坑**：① 没有运算符优先级，是从右往左求值，`n % 2 = 0` 要写成 `(n % 2) = 0`；
> ② 没有 `else` 关键字，条件分支写两个 `if`（或 `if not? ...`）。学语言本身推荐
> [scifx/arturo-language-skill](https://github.com/scifx/arturo-language-skill)，里面可以用
> `info 'word` / `info.get 'word | get 'example` 离线查任何内置函数的官方示例。

---

## 为什么不阻塞：原理与实测

每条消息的执行是这样的，全部异步：

```
Node-RED 事件循环                     Arturo 子进程
─────────────────────────────────────────────────────────────
msg 到达
  ├─ 异步写  __nr_in.json  ─────────►
  ├─ spawn(arturo __nr_main.art) ───►  读取输入 → 执行你的代码
  ├─ 回到事件循环（处理其它消息/流程）       │
  │                                   写 __nr_out.json → 退出
  ├─ 异步读回结果  ◄──────────────────┘
  └─ 还原 msg → node.send() → done()
```

* 子进程以 `detached` 方式启动；设置了超时（`>0`）时，超时用 `process.kill(-pid)` 杀掉**整个进程组**（含脚本派生的子进程）；
  超时为 `0`（默认）时不启动看门狗，脚本可以一直跑；
* 临时文件在 `os.tmpdir()/node-red-arturo-*`，用完即删；
* stdout/stderr 各截断到 1 MB，防止日志把内存打爆。

**本项目跑出来的实测数据**（本机，Node 20 / Linux x64，Arturo 0.10.0 从 `PATH` 调用）：

| 场景 | 结果 |
|---|---|
| 单条消息端到端 | ≈ 7.3 ms（顺序 100 条 727 ms） |
| 100 条并发 | 392 ms（≈ 255 msg/s） |
| 3 个重 CPU 脚本并行时事件循环最大延迟 | **2 ms**（20 ms 定时器持续正常触发） |
| 4 个 `pause 600` 脚本并行 | 621 ms（≈ 一个脚本的耗时，说明真并行） |
| 死循环 `while [true]` + 超时 400 ms | 404 ms 被杀，报 `timeout`（超时默认 `0` = 不杀） |
| 语法错误 | 162 ms 报 `syntax`（不会等到超时） |

> 吞吐能力受限于进程启动 + 两次 JSON 落盘。若你要每秒上万条，本节点不是最优解
> （那种场景建议在 function 节点里做轻量处理，或把重活批量化）。

---

## 与 function 节点的对照

| function 节点 | arturo 节点 |
|---|---|
| `msg.payload = x` | `msg\payload: x` |
| `delete msg.x` | `msg\x: null`（置空；如需删除键用 `'flowUnset` 那类列表语义见文档） |
| `return msg;` | `return msg`（或直接改 `msg`，脚本结束自动发送） |
| `return null;` | `return null`（或 `msg: null`） |
| `return data;` | `return data`（发出去的仍是完整消息） |
| `node.send([[m1],[m2]])` | `'sends ++ #[port: 0 msg: …]` |
| `flow.get/set` | `flow\key` / `flowSet\key` |
| `node.error(err, msg)` | 脚本抛错 / 超时自动触发 |
| `console.log(x)` | `print x` |
| 同步执行，阻塞事件循环 | 子进程执行，事件循环无事 |
| 可用 npm 模块 | 不可用（用 Arturo 标准库 + `read`/`write` 文件） |

---

## 测试

测试分两组，都**不依赖任何第三方包**：

```bash
cd node-red-contrib-arturo

# 引擎测试（43 项）：输出规则 / return 改写 / 超时解析（不需要 Arturo）
#   + examples/flow.json 全部示例、return 语义、完整消息、超时、上下文、类型保真（需要 Arturo）
ARTURO_BIN=/path/to/arturo npm test        # 不设 ARTURO_BIN 时也能跑，只是跳过需要 Arturo 的那部分

# 真实 Node-RED 端到端测试（5 项）：自动起一个临时 Node-RED，部署 HTTP 流程后逐项断言
npm install node-red                       # 只有集成测试需要
ARTURO_BIN=/path/to/arturo npm run test:integration
```

两组测试都会自己找 Arturo（节点设置 → `ARTURO_BIN` → `PATH` → 常见安装位置）；
找不到时打印安装提示并跳过，不会失败。

本机实测结果（Node 22 / Linux x64 / Node-RED 5.0.10 / Arturo 0.10.1-dev+43）：

```
43/43 passed  (engine)      5/5 passed  (real Node-RED)
```

---

## 常见问题

**Q: 节点报 “No Arturo runtime found”？**
本节点不打包二进制、也不下载二进制。先 `arturo --version` 确认本机装了 Arturo，
然后按顺序给它一条路：节点属性里的 “Arturo 路径” → `ARTURO_BIN` 环境变量 → `PATH`。
点节点里的 “检测” 按钮会列出每个候选来源和失败原因（比如 `PATH: arturo → not found`）。

**Q: 为什么节点输出里没有我 `msg` 之外的东西 / 会不会只剩 `payload`？**
不会。输出消息始终是完整的消息对象：脚本给 `msg` 赋字典时，以原消息为底、用脚本里的键覆盖；
赋非字典值时只替换 `payload`。错误分支（输出 2）同样保留整条原消息。

**Q: 脚本里 `print` 的东西去哪了？**
默认写到 Node-RED 日志（`node.log`）。想拿它当数据用，请赋值给 `msg` 而不是 print。

**Q: 为什么会话超时被杀？**
只有你把 “超时 (ms)” 设成了大于 `0` 的值才会被杀（默认 `0` = 不限制）。
默认配置下脚本不会被超时杀掉，若脚本卡住，通常是死循环，或在等交互输入
（Arturo 的 `input` 在子进程里读不到 stdin，会一直等）——可以给这类脚本加超时或用 `exit` 结束。

**Q: 我能读 Node-RED 的 `msg.req` 里的东西吗？**
可以读快照：`msg\req\query\id`、`msg\req\headers\host` 等；但**不能改**（写回时会被真实对象覆盖）。

**Q: 消息里有函数、Stream 怎么办？**
这些无法穿越进程边界：会被丢弃并在调试日志里提示；顶层键会用原对象还原，避免 `http`、`file` 类节点失效。

**Q: 高并发下要不要限制？**
默认不限。如果上游突发几万条，建议把 “最大并发” 设为 CPU 核数 × 2 左右，避免进程风暴。

---

## 目录结构

```
node-red-contrib-arturo/
├── nodes/arturo.js              节点运行时逻辑（消息编解码、上下文、输出路由、错误）
├── nodes/arturo.html            编辑器界面 + 帮助
├── lib/runner.js                子进程执行引擎（spawn/超时/杀进程/错误解析）
├── lib/wrapper.js               生成被执行的 Arturo 包装脚本（行号映射）
├── lib/serialize.js             msg ↔ JSON 的编码/解码（Buffer/Date/循环引用…）
├── lib/message.js               输出消息规则（始终完整消息）、req/res 快照与还原
├── lib/binary.js                运行时查找与探测（节点设置 / ARTURO_BIN / PATH / 常见安装位置）
├── lib/limiter.js               并发信号量
├── examples/flow.json           可直接导入的示例流程（7 个）
├── test/run-tests.js            `npm test`：输出规则 + 超时 + 真实 Arturo 引擎测试
├── test/integration-node-red.js `npm run test:integration`：临时真实 Node-RED 端到端测试
├── CHANGELOG.md                 更新日志
└── README.md
```

## 更新日志

见 [CHANGELOG.md](CHANGELOG.md)。当前版本 **1.1.0**（默认超时 `0` = 不限制、输出始终是完整消息、支持 `return`）。

## 许可

MIT。Arturo 语言本身来自 [arturo-lang/arturo](https://github.com/arturo-lang/arturo)（MIT License）。
本节点不附带任何 Arturo 二进制。
