# Codex Web Bridge

[下载 Windows x64 工作台（EXE / ZIP）](https://github.com/yuhuan2498281558/codex-web-bridge/releases/latest) · [首次配置与设备配对](phone/README.md) · [从源码构建桌面版](desktop/README.md)

在手机和电脑浏览器里继续本机 Codex 对话。Windows x64 上双击 `Codex-Workbench-版本-win-x64.exe`，可在桌面窗口查看连接状态、启动或停止桥接、显示二维码、分别管理两个浏览器的配对。重复打开会回到原窗口，运行中的服务无需重启。

在发布页的 **Assets** 中下载 `Codex-Workbench-*-win-x64.exe` 即可使用桌面版。需要解压运行时选 `Codex-Remote-*-win-x64.zip`。两者均内置 Node.js 和网页资源，任选一个即可。用 PowerShell 的 `Get-FileHash -Algorithm SHA256 文件名` 核对同名 `.sha256` 文件中的摘要。

首次部署按[远控工作台配置指南](phone/README.md)准备独立的 HTTPS 入口和每台电脑的 SSH 配置。Windows ZIP 版解压后双击「启动工作台.cmd」。从源码运行时先执行 `npm ci`，再双击 `phone.cmd`。本机只读工作台仍用 `local-projects.cmd`。

## 独立 API Key 模式

用自己的 CPR / RS API Key 登录，在手机或电脑浏览器新建、搜索和继续对话。Windows 上的 Codex 负责运行每一轮，模型请求使用登录时选择的节点和 Key。浏览器可以换模型、看流式回复、停止当前轮次、改标题和归档。

基于 [fzuKilo/chat-context-bridge](https://github.com/fzuKilo/chat-context-bridge/tree/9bb63656c91881289ba0d04b1ad8e060a1736795) 的 MIT 许可版本开发。保留原作者[许可证](LICENSE)。这是自托管项目，与 OpenAI 官方服务无隶属关系。

## 本机演示

需要 Node.js 22.14 以上和支持 `isolatedDynamicTools` 的 Codex。Windows 上实测 Node.js 22.21.0 与桌面版自带的 Codex 0.180.0-alpha.5。旧版 CLI 0.164.0 无法确认工具隔离，Key 模式会在生成前停止。可用 `BRIDGE_CODEX` 或配置中的 `codex` 字段指定绝对可执行文件路径，Windows 需指向 `codex.exe`。

- Windows 交付包自带浏览器资源，解压后双击 `demo.cmd`。源码目录首次运行先执行 `npm ci`。
- 打开 [http://127.0.0.1:18741/](http://127.0.0.1:18741/)。先进入演示 A，再退出进入演示 B，对比两组历史。演示账号是共用的临时样例，请勿输入隐私内容。
- 演示经过真实的本机 Codex，模型由回环地址上的模拟服务回答。无需真实 Key，不向生产节点发送请求。演示记录在内存中，重启即清空。
- Windows 双击 `stop.cmd` 或在启动窗口按 Ctrl+C 可以停止服务。停止前请等正在生成的回复结束。自定义端口时传入同一端口。

```powershell
npm run demo
npm run stop
```

## 网页操作

- 在左侧点「新聊天」。点输入框右侧的模型名称选择模型，左侧「＋」里的常用提示只会填入草稿。
- 按 **Enter 发送**，按 **Shift + Enter 换行**。也支持 Ctrl / ⌘ + Enter 或点向上箭头。中文输入法确认候选词时不会发送。生成时同一位置会显示停止按钮。
- 点左上角的放大镜或按 Ctrl / ⌘ + K，在最近聊天和已归档之间切换。用方向键选择匹配项，按 Enter 打开，Esc 关闭搜索。Ctrl / ⌘ + Shift + O 回到新聊天。
- 对话右上角的「…」可以改标题和归档。左侧「最近聊天」旁的下拉箭头可以切换到归档列表。左下角账号菜单支持切换深浅色和退出。手机从左上角展开侧栏。
- 浏览器只把深浅色偏好写入本地存储。未发送的草稿在当前页面按聊天保留，刷新或关闭页面前请自行保存。

## 配置正式站点

1. 复制 `bridge.keys.example.json` 为 `bridge.keys.local.json`。填写专用 HTTPS 来源和批准接入的节点。配置中无需填写任何用户 Key。示例域名仅为占位。
2. 在本机执行 `node key/main.mjs --check`，验证配置和隔离能力。这个命令不验证远端账号或真实用量。Node 22 对内置 SQLite 会显示实验性提示。
3. 参考 [VMR 中转与回退](deploy/vmr/README.md) 核实域名、TLS、入口、隧道和上游鉴权。请勿把个人模式或官方 app-server 端口暴露在公网。
4. 关闭占用同一端口的本机演示，运行 `npm start` 或 `start.cmd`，保持 Windows 和专用 SSH 隧道在线。浏览器从配置的 HTTPS 域名访问。正式模式会拒绝 Host 或 Origin 不匹配的请求。

| 配置项 | 含义 |
| --- | --- |
| `origin` | 浏览器实际使用的 HTTPS 来源，可带端口，不含路径。使用独立域名根路径。 |
| `port` | Windows 回环监听端口，默认 18741。 |
| `concurrency` | 整机同时运行的最大轮次数，允许 1 到 16，默认 4。每把 Key 同时只运行一轮。 |
| `providers[].id` | 稳定的节点标识，参与历史归属计算。不要重新分配给其他节点。 |
| `providers[].label` | 登录页显示的节点名称。 |
| `providers[].baseUrl` | 可信的 HTTPS 接口根地址，必须以 `/v1` 结尾。浏览器不能自选其他地址。 |
| `providers[].models` | 可选的文本模型白名单，与该 Key 获得的模型列表取交集。建议正式配置时指定。 |
| `providers[].defaultModel` | 可选的默认模型。不在可用列表时使用列表首项。 |

上游需要支持 Bearer 鉴权、`GET /v1/models` 和流式 `POST /v1/responses`。匿名访问模型列表必须返回 401 或 403。若该列表公开，桥接会拒绝登录。正式启用前还需确认节点确实拒绝无效或已停用的 Key。

## 会话与计费边界

- 历史按 **节点 ID 和完整 Key** 的 HMAC-SHA256 值归属。同节点同 Key 在多设备共享历史，换 Key 或换节点会进入独立空间。页面显示的是站内标识。改名、归档、历史、模型、实时流和停止操作均在服务端核对归属。
- 登录时和每轮发送前向所选节点重新核对 Key。浏览记录时最多缓存验证结果 60 秒。网页提交时会固定当前显示的模型。模型下架时需要手动重选。模型费与限额以节点实际记账为准，桥接不维护另一份额度。没有回退到管理员个人账号的路径。
- 每轮使用独立临时目录、空工作区和无工具模式。仅为文字对话提供服务。不会共享桌面线程，不可操作本机文件、终端、浏览器或 MCP 工具。若 Codex 无法确认隔离策略，不发起模型请求。
- 上下文取同一对话最近已完成的完整问答，最多 64 轮、合计 96,000 个 UTF-16 单元。更早历史可向上翻页。单条输入上限 12,000，单次回复上限约 80,000，运行上限 15 分钟。超时或中断的内容可查阅，不自动带入下轮。
- 同一发送编号重复提交只返回原回执。断开网页不会自动取消生成，退出登录也不会撤销已经发出的模型请求。先点停止，再退出，可减少后续消耗。节点限流或模型列表掉线时，只要本地登录仍有效，就可以停止自己的当前轮次。上游已接收的请求仍可能计费。服务重启后中断的任务不会自动重放。重新手动发送新一轮仍可能产生费用。

## 隐私、数据和备份

原始登录 Key 仅用于服务内存中的会话和本轮 Codex 子进程的模型认证环境变量。登录凭据不会写入会话表、URL、桥接日志或浏览器本地存储。站点用 HttpOnly、SameSite=Strict、Secure 的会话 Cookie，正式登录最长 8 小时。请勿将其他秘密粘贴进聊天正文。

正式模式会在本机保存**明文聊天记录**。Windows 数据目录为当前用户的 `%LOCALAPPDATA%\CodexWebBridge\key-data`，非 Windows 为 `~/.codex-web-bridge/key-data`。这里只提供应用层按 Key 隔离。拥有机器管理权限的人可以读取本机数据，终止 TLS 的 VMR 和所选模型服务也需要受信任。

备份时先等生成结束，停止桥接后整体备份 `key-data`。同时保护 `history.sqlite`、存在的 WAL 文件和 `owner-id.key`。身份密钥缺失且数据库已存在时服务拒绝重建，避免让原记录失去归属。不要覆盖实时数据库或回退上游新增消费。

## 源码验证

```powershell
npm ci
npm test
npm run test:codex
npm run test:personal
npm run test:phone
npm run bench:stream
npm run release
```

`npm test` 验证本地接口、归属、恢复、过期、实时流和转发后的请求。 `npm run test:codex` 启动真实 Codex 与回环模拟节点，验证两把合成 Key 的认证头、上下文、重启、换模型、中止和 HTTP 401、402、429、503 错误处理。 `npm run bench:stream` 对比相同快照的序列化流量。以上都不需要生产账号。

`npm test` 还用 jsdom 对实际页面脚本发送模拟键盘和流式事件。它验证界面状态，不测真实浏览器帧率。`npm run test:personal` 使用临时 Codex 主目录和回环模型，检查新建、接续、中止、模型和思考强度、桌面占用、明确创建副本以及释放后继续。

可选的 `npm run test:relay` 需要本机 OpenSSL 1.1.1 以上版本。测试使用一次性证书和两个回环监听，验证 HTTPS 转发后的登录、会话隔离和首段回复。它不会安装证书或连接实际 VMR。

## 手机与 Web 远控工作台

桌面版使用 Windows 自带的 .NET Framework WPF。构建方式、运行前提、内置资源和测试见[桌面构建说明](desktop/README.md)。

手机和另一台电脑的浏览器可以各自配对、撤销和确认控制。每台被控电脑同一时刻执行一轮网页任务。实时回复会传输新增文字，重连和任务完成时会同步完整状态。见[配对、使用和停止](phone/README.md)。本机项目使用被控电脑上的 Codex 账号和额度，CPR / RS Key 登录继续隔离，不提供本机项目。

`npm run release:phone` 生成自带依赖、需要系统 Node.js 的远控包。要构建含运行时的 Windows x64 版，请用已核验的 Node.js 22.21.0 x64 运行 `npm run release:phone -- --portable "C:\路径\Node-LICENSE.txt"`，传入同版本官方仓库 LICENSE 原文件。构建脚本会核对运行时与许可证的 SHA-256，更新运行时前先核验发布者和版本。发布包使用独立文件白名单，原 `npm run release` 仍仅打包 Key 服务。

## 个人项目模式（仅源码）

个人模式在 127.0.0.1 上运行，使用本机 Codex 账号和额度。可以继续桌面原有聊天。请勿公开这个端口或分享配对文件。Key 版 ZIP 不含个人模式服务和以下脚本。

| 目的 | 启动 | 端口 | 停止 |
| --- | --- | --- | --- |
| 浏览本机项目，文件只读 | [local-projects.cmd](local-projects.cmd) | 18731 | [stop-local-projects.cmd](stop-local-projects.cmd) |
| 在独立示例目录里练习写入 | [playground.cmd](playground.cmd) | 18733 | [stop-playground.cmd](stop-playground.cmd) |
| 选择一个允许写入的项目 | [edit-project.cmd](edit-project.cmd) | 18735 | [stop-edit-project.cmd](stop-edit-project.cmd) |

打开对应的 `http://127.0.0.1:端口/`，从启动窗口显示的 `%LOCALAPPDATA%\CodexWebBridge\pair-端口.txt` 复制配对码。每次重启都会更换配对码，停止会中断该桥接正在生成的回复。

左侧「项目」列出常用目录，「查看全部项目」可以按名称和路径查找其余项目。点一个项目可查看最近五条聊天或继续搜索。页顶的文件夹按钮或输入框左侧的「＋」可切换新聊天项目，右上角的权限按钮可确认具体路径。若旧目录不可用，只能浏览已有记录。

输入框右侧显示模型和当前档位。点开后，拖动滑杆或用方向键调整，点面板里的标题切换模型，右上角回转箭头恢复该模型的默认档位。选择对下一条消息生效。按 Key 登录时仅显示节点允许的模型。

个人模式只展示本机 Codex 报告支持的选项。6.3 Astra 的滑杆从左到右是低、中、高、极高、最高、Ultra。Ultra 支持自动委派任务。点独立的 ∞ 按钮进入 Persistent，适合持续处理长任务。再点一次回到原档位。两种模式都会更快消耗额度，具体执行由本机 Codex 决定，网页桥接单轮仍有一小时上限。

聊天中连续的工具状态合并成可展开的摘要，异常次数直接显示。

默认在原对话发送。桌面 Codex 可能在一轮完成后继续占用它。在桌面关闭这条对话可以让它释放。网页检测到占用时会保留草稿，Enter 只检查状态。可以等提示释放后手动发送，也可以明确选择以下操作。

- **释放后发送**。保持本页打开，网页检测到释放并复核聊天、项目权限和模型选择后，在原对话尝试发送一次。网页在后台时会等你返回。取消等待或切换聊天会停止待发并保留当前页面的草稿。刷新、关闭页面或退出登录会丢弃等待和草稿。发送后使用本机 Codex 额度。
- **立即在副本发送**。取消原对话的等待，从最近已完成的一轮新建副本并发送。副本不会包含正在处理的一轮，也不会同步回原对话。还没有已完成轮次时需先等待。

网页不会强制解锁或自行改发副本。发送结果不明确时先检查对话记录，避免重复发送。

手动限定只读目录可执行 `npm run personal -- --workspace D:\Projects\Example`。上游原文见 [UPSTREAM.md](UPSTREAM.md)。
