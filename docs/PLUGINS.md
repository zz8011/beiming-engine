# 写一个渲染后端插件

北冥可以装别人写的渲染后端，不用改北冥的代码。插件是一个目录，里面有一份清单 `plugin.json` 和一个入口文件。装上之后，能力清单里看得到它，影片里镜头的 `backend` 写它的名字就能试渲和出片。

可以照着改的完整例子：[examples/plugins/solid-color/](../examples/plugins/solid-color/)（不用显卡，按帧号出渐变色）。

## 本地装上试一遍

```bash
beiming plugin add examples/plugins/solid-color   # 核对清单和入口文件摘要，通过后登记
beiming plugin list                               # 看状态；--json 给机器读
beiming capabilities                              # [渲染后端] 里出现 ext.solid-color，标“可用”
beiming plugin remove solid-color                 # 去掉登记（不删插件目录里的文件）
```

- 登记表在数据目录下的 `plugins.json`：`--data-dir` 指定的目录，否则环境变量 `BEIMING_HOME`，否则家目录下的 `.beiming`。想先在一个干净的地方试，就设 `BEIMING_HOME` 到一个空目录。
- `plugin add` 的相对路径按你敲命令时所在的目录算。
- 插件在**启动时**装载：`beiming capabilities` 每次都重新装；`beiming mcp connect` 连的常驻进程是第一次连时起的，装了新插件要等它退出（所有连接都断开）后再连。
- 装不上的插件不影响别的插件和北冥自带的后端：它在能力清单里标出状态和原因，启动时在标准错误输出打一行。

用插件出片：镜头写 `"backend": "ext.solid-color"`（清单里的 `backendId`）。镜头的 `module` 字段仍要写（影片格式要求它），插件自己决定用不用；北冥不替插件去找这个文件。

## 清单 plugin.json

格式是 `plugin-manifest/1.0`。每个字段：

| 字段 | 必填 | 意思 |
|---|---|---|
| `format` | 是 | 固定写 `"plugin-manifest/1.0"` |
| `id` | 是 | 插件名，小写字母开头，只用小写字母、数字、`.` `_` `-`，2 到 64 个字符。`plugin list`、`plugin remove` 用它；同名的再 `add` 一次会替换旧登记 |
| `version` | 是 | 版本号，按语义化版本写，如 `1.0.0` |
| `kind` | 是 | 插件种类。这一版只装 `render-backend`（渲染后端） |
| `license` | 是 | 许可，写 SPDX 标识，如 `MIT`、`Apache-2.0`。GPL、AGPL、LGPL、EPL、OSL、EUPL、SSPL 这些强 copyleft 许可不许和北冥同进程装，必须写 `subprocess` 隔离（这一版还装不了，见下文） |
| `isolation` | 否 | 隔离方式，不写就是 `in-process`（和北冥同一个进程）。这一版只装 `in-process` |
| `entry` | 是 | 入口文件，相对插件目录的路径，如 `backend.mjs`。不能是绝对路径，不能用 `..` 或符号链接指到插件目录外面 |
| `executorDigest` | 是 | 摘要锁：入口文件内容的 sha256，写成 `sha256:<64 位小写十六进制>`，算法见下一节 |
| `backendId` | 是 | 后端标识，镜头的 `backend` 填它。必须是 `ext.<名字>`（如 `ext.solid-color`）或 `beiming-<名字>`；不能和北冥自带的后端重名，也不能用它们的别名（如 `ext.raea`、`ext.pt`、`ext.vork`、`ext.blender`） |
| `caps` | 否 | 能力描述（`caps/1.0`）：`renderMode`、`deviceClass`、`transport`、`formats` 等。写了就会被校验（这一版还不会出现在能力清单里，能力清单只列后端的名字和可用状态），`caps.backendId` 不写或和 `backendId` 一样 |

## 入口文件要导出什么

入口文件是一个 ES 模块（`.mjs`），导出一个函数：

```js
export function createRenderBackend({ manifest }) {
  return {
    id: manifest.backendId,           // 必须等于清单的 backendId
    deviceClass: 'cpu',               // 'cpu' 或 'gpu'
    capabilities: { aov: [], sceneQuery: [] },   // 可选
    async open(shot, signal) {        // 每个镜头开一次
      const [width, height] = shot.output.size; // 这次要出的宽高（试渲时是缩小后的）
      return {
        async renderFrame(frame) {    // 整片帧号
          return { frame, width, height, colorSpace: 'srgb', format: 'rgba8', pixels /* Uint8Array，长度 width*height*4 */ };
        },
        async close() {},
      };
    },
  };
}
```

- `createRenderBackend` 可以是异步函数。`manifest` 是校验过的清单。
- `shot` 里还有 `id`、`in`、`out`、`module`、`params`、`colorRef` 等镜头字段。
- `renderFrame` 返回的一帧：`format` 可以是 `rgba8`（`pixels` 用 `Uint8Array`）、`rgba16f`（`Uint16Array`）、`gbrpf32le`（`Float32Array`，三通道）；`colorSpace` 是 `srgb` 或 `linear-rec709`。试渲目前只出 `rgba8` + `srgb`。
- 同一帧每次渲染结果要逐字节相同：北冥按逐帧哈希判断画面有没有变。
- 入口文件最好只用 Node 自带的模块，不 import 北冥仓库里的文件：北冥内部的文件路径不是对外接口，随时会变。

## 摘要锁

`executorDigest` 是入口文件**当前内容**的 sha256。算法：

```bash
shasum -a 256 backend.mjs        # macOS / Linux
# Windows PowerShell：Get-FileHash backend.mjs -Algorithm SHA256（输出改成小写）
```

把得到的 64 位十六进制写成 `"sha256:<它>"`。`plugin add` 会自己算一遍：和清单对不上就拒绝登记，并把算出的值告诉你。

登记时北冥还会记下这个摘要。之后每次启动都重新算：入口文件被改过（和登记时、和清单都要一样）就不装这个插件，能力清单里标“摘要变了”。确认改动是你自己做的，就改清单的 `executorDigest`，再 `beiming plugin add` 一次。

注意：只锁入口文件本身。入口再 import 的其他文件不在锁里，改了它们不会被发现；要锁住就把代码都放在入口文件里。用 git 发插件时，Windows 上的换行转换会改文件内容、让摘要对不上，入口文件要按原样（LF 换行）检出。

## 状态

`beiming plugin list` 和能力清单里的状态：

| 状态 | 说法 | 什么情况 |
|---|---|---|
| `available` | 可用 | 装上了 |
| `digest-changed` | 摘要变了 | 入口文件和登记时或清单写的摘要不一样 |
| `missing` | 目录不见了 | 插件目录、`plugin.json` 或入口文件找不到了 |
| `unsupported` | 种类暂不支持 | 清单被改成了这一版装不了的种类或隔离方式 |
| `invalid` | 清单不合规 | 清单字段写错了 |
| `load-failed` | 装不上 | 只在启动装载时出现：入口加载出错、没导出 `createRenderBackend`、交出的后端不合规或和已有后端重名 |

`plugin list` 不加载入口文件，所以看不到“装不上”；能力清单里看得到。

## 这一版不支持

- 只装 `render-backend`（渲染后端）。`card-pack`（积木包）、`audio-provider`（声音提供方）、`qa-probe`（质检探针）三类的清单能写、能通过校验，但 `plugin add` 会直接报“这一版还不支持装载 … 类插件”。
- 只装 `in-process`（和北冥同一个进程）。`subprocess`（单独进程隔离）报“这一版还不支持 subprocess 隔离的插件”；因此强 copyleft 许可的插件这一版也装不了。
- 和北冥同一个进程的插件能做北冥能做的任何事（读写文件、联网）。只装你信得过的插件；摘要锁只保证装的是你登记时看过的那份入口文件。
- 不从网上下载插件，没有插件市场；插件目录要先放到本机。
- 插件的镜头没有北冥自带后端的作品模块检查，`module` 字段写什么由插件自己解释。
