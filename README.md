# paseo-bridge-pi

*A fork of [caesay/paseo-bridge-pi](https://github.com/caesay/paseo-bridge-pi), rewritten for Paseo 0.22. It shows pi sessions from your terminal in Paseo, live on both sides. Messages and docs are in Chinese.*

在终端里开着的 pi 对话，会同时出现在手机的 [Paseo](https://github.com/getpaseo/paseo) 里，两边都能看、都能发消息、都能回答提问。终端关掉以后，手机直接接着聊；手机上开始的对话，也能在终端里用 `pi -r` 接过来。

思路来自 Caelan 的原版：Paseo 要启动 pi 时，先看这个对话是不是已经开在终端里，是就连过去，不另开一个。原版停在 2026 年 7 月，和现在的 Paseo 对不上了，所以这里重写了一遍。和原版比：

- 能用在 Paseo 0.22 上，Paseo 设了密码也行
- 模型的提问（[ask-user-question](https://www.npmjs.com/package/@juicesharp/rpiv-ask-user-question)）两边一起弹出来，谁先答算谁的
- Paseo 重启或断线后自己接回来，中间说的话会补上；补不上时会提醒，`/paseo-bridge sync` 一步补全
- 模型连不上时，pi 会自己重试几次；重试期间手机不报错，最后还是不行才报一次
- 不再另外调用模型给对话起标题
- 有一套自动测试

2026-12 在 WSL2 Ubuntu 24.04、Node.js 24.24 上，用 pi 1.12.0 和 Paseo 0.22.3 测过。

## 安装

先装好 pi 和 Paseo，然后：

```bash
pi install git:github.com/hejueyun/paseo-bridge-pi
```

打开 pi，输入 `/paseo-bridge` 回车，选“安装”，退出 pi 再打开就行。Paseo 不用重启。安装做的事是在 `~/.paseo/config.json` 里把启动 pi 的命令换成这里的脚本。

## 使用

新对话要先说一句话才会出现在手机上，最晚等模型回完第一句。旧对话要在终端里用 `pi -r` 打开一次才会出现。

Paseo 重启，或者对话闲置一小时被它断开，几秒后会自己接回来，中间在终端里说的话也会补上。在手机上归档或者删掉的对话不会自己冒回来，要它回来就在终端里用 `/paseo-bridge sync`。

在终端里用 `/tree`（或者连按两下 Esc）退回，手机上也跟着退回。用 [pi-review](https://github.com/earendil-works/pi-review) 的 `/review` 另开一支审查时，审查的过程接在手机上原来的对话下面，`/end-review` 之后去掉。

模型还在回答时从手机发消息，App 默认是插话：不打断，模型做完手上这一步就会看到。在 App 的设置里可以改成打断或者排队。电脑上的 `paseo send` 命令不一样，默认是打断。

在 pi 里输入 `/paseo-bridge` 回车，会显示这个对话连上手机没有，并列出能做的事。也可以直接写全：

| 命令 | 作用 |
| --- | --- |
| `/paseo-bridge auto off` | 新对话不自动出现在手机上，`auto on` 改回来。手机上已经有的照常同步 |
| `/paseo-bridge sync` | 把当前这个对话完整地放到手机上：缺了几句、归档或删掉了、关了自动同步，都用它 |
| `/paseo-bridge install` | 让 Paseo 用这个插件 |
| `/paseo-bridge uninstall` | 还原 Paseo 的设置 |

输入框上面出现 ⚠ 时照它说的做。一种是这个对话正在别处用着，不先退出就会分成两支。另一种是手机上的内容和终端不一样了，这时输入 `/paseo-bridge sync`：它把手机上的旧记录删掉，从 pi 的对话文件重新导入，名字不变，pi 的文件不动。手机上原来开着的那一页要退出来重新点进去。

## 做不到的

- 手机上用斜杠命令时，命令自己弹出来的选单（比如 `/review`，写全参数也会再问一次在哪里审查）只在终端里显示，手机上没法选。模型的提问（ask_user_question）两边都有。
- 对话开在终端里时，不能在手机上回退（rewind），用终端里的 `/tree`。
- `/end-review` 带回来的总结只在终端里看得到，手机上能看到模型接着做了什么。
- 在终端里用 `/tree` 跳到另一支，或者退回时 Paseo 没开，手机跟不上，会提醒用 `/paseo-bridge sync`。
- 在终端里换了模型，手机上显示的模型名不会马上变，下次打开才更新。
- 没装这个插件时，模型答到一半在手机上导入的对话，会一直缺那一轮的后半段：Paseo 只补整轮。在终端里打开它，用 `/paseo-bridge sync` 补全。

## 升级和卸载

`pi update --extensions` 会连它一起更新，更新完重新打开 pi。

卸载要按顺序来，先还原 Paseo 的设置，不然 Paseo 会找不到启动 pi 的脚本。在 pi 里运行 `/paseo-bridge uninstall`，再：

```bash
pi remove git:github.com/hejueyun/paseo-bridge-pi
```

## 怎么做到的

- `extension/index.ts` 装在终端的 pi 里，在 `~/.pi/paseo-bridge/` 开一个只有本人能连的 socket，用 pi 的 RPC 格式收发消息。它只认下面这个脚本，别的程序连进来会被拒绝，不然会把 Paseo 顶掉、手机上缺内容。想从脚本里发消息或者停止，用 `paseo send 编号 内容` 和 `paseo stop 编号`。
- `shim/pi-paseo-shim.js` 代替 `pi` 给 Paseo 启动。对话正开在终端里就连 socket，没有就启动真的 pi。所以同一时间只有一个 pi 在写对话文件。
- `extension/ask.ts` 把提问转给手机，谁先答算谁的。
- `extension/rewind.mjs` 让 Paseo 把退掉的那几句也删掉，用的是 `paseo` 命令自带的客户端。

出问题时用 `PI_PASEO_BRIDGE_DEBUG=1 pi` 打开，日志在 `~/.pi/paseo-bridge/debug.log`。

## 测试

pi 或 Paseo 升级以后可以跑一遍，看还能不能用。它用假模型和单独的文件夹，不占显卡，也不碰正在用的 pi 和 Paseo。需要 tmux、python3，还要装了 ask-user-question 插件，装了 pi-review 的话也会测它：

```bash
cd ~/.pi/agent/git/github.com/hejueyun/paseo-bridge-pi
tests/run.sh          # 约两分钟
tests/run.sh --mine   # 带上你装的全部插件
tests/run.sh 断线     # 只跑一组
```

## 许可

MIT，和原版一样。
