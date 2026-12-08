# DCC 同步（实验）

把绘制好的模型和贴图整理成 Blender / Unreal 可直接导入的**同步包**。

```sh
node tools/dcc/sync.mjs films/<名字> --paint <绘制输出目录> --glb <模型.glb>
    [--target blender|unreal|both]   # 缺省 both
    [--name <名字>]                   # 缺省取作品 id（不合法的字符换成下划线）；只许 [A-Za-z0-9_]{1,48}
    [--live blender]                  # 用本机 Blender 无头导入一遍（要设 BEIMING_DCC_BLENDER_BIN）
    [--timeout-ms <毫秒>]             # 只对 --live；缺省读 BEIMING_DCC_TIMEOUT_MS，再缺省 300000；范围 10000–3600000
    [--json]
```

输入是一份 GLB 和它的绘制输出目录（`node tools/paint/cli.mjs` 产出的 `paint-run.json`、`atlas.png`、`provenance.json`）。作品目录、模型和绘制输出都要在仓库里。

写任何文件之前先核对：绘制完整做完、产物逐项在且摘要和记录相同；GLB 的摘要等于绘制记录里的模型摘要（不是给这个模型画的贴图一律拒绝）；溯源记录合格、会话号对得上。

## 同步包

写在 `films/<名字>/out/<运行>/dcc/`：

| 文件 | 内容 |
|---|---|
| `sync.json` | 清单：来源文件和摘要、目标软件里的名字（集合 `Beiming_<名字>`、Unreal 目录 `/Game/Beiming/<名字>`）、AI 生成标识（原样取自 `provenance.json`）、`--live` 的结果 |
| `import_blender.py` | 在 Blender 里运行：导入模型进集合、建材质 `Beiming_<名字>_paint` 并把贴图接到 Base Color、网格的每个材质槽都换成它、含 AI 生成内容时在物体、材质、图像上写自定义属性 `beiming_aigc` |
| `import_unreal.py` | 在 Unreal 编辑器里运行：导入模型和贴图、建材质 `M_Beiming_<名字>` 接到 BaseColor、含 AI 生成内容时写元数据 `BeimingAIGC` |
| `scene.blend` | 只在 `--live blender` 时有：从空场景导入的模型和材质；贴图不打包，按相对 `scene.blend` 的路径引用 |

两份脚本是 `templates/` 里的固定模板，只把 `PAYLOAD = "…"` 一行换成载荷 JSON 的 base64。载荷里的路径相对脚本所在目录，同步包整体拷到别的机器（连同模型和贴图的相对位置）也能用；包里不写本机绝对路径。

## 在 Blender 里手动运行

- 命令行：`blender -b --factory-startup --python <同步包>/import_blender.py -- <要存的 .blend>`。`--` 后不给路径就只导入、不存盘（给了不止一个路径也一样，不报错）；这个路径只在无头运行（`-b`）时认。带骨架的模型，导入器给骨骼显示用的辅助网格留在它自己的隐藏集合里，不算进结果的网格数。无头运行且没有打开任何 .blend 时从空场景开始（不带 Blender 自带的方块、灯和相机）；先打开了某个 .blend 就导入到它里面。
- 界面里：先把当前 .blend 存到同步包目录，再在文本编辑器里打开 `import_blender.py` 运行，模型导入到当前场景；没存时脚本会报「请用 --python 运行，或先把 .blend 存到同步包目录」。界面里出错只在文本编辑器里报错，不会关掉 Blender。
- 节点和输入按类型、标识找，中文界面也能用。脚本最后打印一行 `BEIMING_DCC_RESULT {…}`，出错打印 `BEIMING_DCC_ERROR …`，无头运行时以退出码 1 结束。

## 在 Unreal 里手动运行

打开项目，在输出日志里把命令行切到 Python，输入 `py "<同步包完整路径>/import_unreal.py"`。资产导入到 `/Game/Beiming/<名字>`，已有的同名资产会被替换。这份脚本还没有在装了 Unreal 的机器上运行过，模板里标了「未在真机核对」的接口要先确认。

## `--live` 的边界

- 只做一件事：用 `BEIMING_DCC_BLENDER_BIN` 指定的本机 Blender **无头**跑一遍 `import_blender.py`，存出 `scene.blend`，读回结果写进 `sync.json`。
- 程序只认 `BEIMING_DCC_BLENDER_BIN` 给的绝对路径，文件名要以 `blender` 开头；不从 PATH 里找，也不认别的启动器或配置文件。文件名这一条只防填错，不核对它真的是 Blender：这个变量指向什么就起什么。
- 带 `--factory-startup`（不读用户设置和插件）、`--disable-autoexec`（不跑 .blend 自带的脚本）；只传 `PATH`、`HOME`、`USERPROFILE`、`SYSTEMROOT`、`TMPDIR`、`TEMP`、`TMP`、`LANG` 几项环境变量；时限覆盖整个 Blender 进程；完整输出在运行目录的 `logs/blender.log`。
- 不改 Blender 设置、不装插件、不连任何端口，也不提供在线同步或运行别的脚本。Unreal 只生成脚本，不运行。

## 已知限制

- 同一个 .blend 里重复运行会再导入一份模型、再建一份材质，不会替换上一次的。Unreal 里重复运行会替换同名资产，但材质里每次多一个贴图采样节点；不同作品的名字去掉不合法字符后相同（例如 `a-b` 和 `a.b`）时会互相替换，这时用 `--name` 分开。
- `--live` 失败（退出码不是 0）时，同步包里的两份脚本和 `sync.json` 仍然留着，`sync.json` 里 `mode` 是 `files`、`live` 是 `null`，这份包照样可以手动导入；没存完的 `scene.blend` 会删掉。
- 作品目录是指向别处的链接时，载荷里的相对路径按链接路径算：从真实路径打开脚本或把真实目录拷走会找不到文件。

退出码：0 成功 · 1 Blender 跑失败或结果不对 · 2 用法错 · 3 缺 Blender 或起不来 · 4 输入核对不通过 · 124 Blender 超时。
