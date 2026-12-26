# Chat Context Bridge · 对话接续

在手机或电脑浏览器里查看、续写自己 Mac 上的 Codex 项目和对话。网页上的操作由 Mac 上已登录的 Codex 执行。

A self-hosted bridge for viewing and resuming your Mac's Codex conversations from a browser. This is an independent project, not an official OpenAI service.

- 按项目或关键词查找聊天，也可在项目内新建对话、查看归档，或在副本中继续。
- 同步已保存的桌面进度和网页发起的回复。实时推送漏掉最终回复时，网页会从历史中补齐。
- 每条新消息可以选用本机 Codex 提供的模型。
- 支持 Markdown、LaTeX 公式、Mermaid 图表，在手机上也能查看宽表格和长代码。
- 开启文件下载后，Codex 回复里的本机项目文件链接可以在浏览器保存。下载只读取项目目录里的普通文件。

普通 ChatGPT 标签页可以读取[官方导出的历史](https://help.openai.com/articles/7260999)：选择 ZIP 或其中的 conversations JSON 文件，即可在网页里搜索对话标题、查看文字消息。文件只在当前页面读取，刷新或点「清除导入」即移除，不会上传到桥接服务器。导入是历史快照；如需继续原对话，请点「到官网继续」，登录仍在 ChatGPT 官网完成。

## 部署

需要一台已登录 [Codex CLI](https://github.com/openai/codex) 的 Mac，以及一台安装了 OpenSSH、systemd、Nginx 和 Node.js 的 Linux 服务器。建议使用仍受支持的 Node.js LTS 版本。为服务器准备域名和 HTTPS 证书。把下面的桥接地址替换成自己的域名。

浏览器通过 HTTPS 访问服务器，服务器再通过仅绑定回环地址的反向 SSH 隧道访问 Mac：

~~~text
浏览器 → Nginx /chat-bridge/ → Linux 127.0.0.1:18731
                                 ↓
                       Linux 127.0.0.1:18732 → Mac 127.0.0.1:18732 → Codex
~~~

只向你信任的人提供网站登录信息。登录后可以查看配置范围内的项目和对话。服务本身不保存聊天副本；运行它的服务器仍然会转发聊天内容。默认只开放所选项目，文件只读。

### 1. 在 Mac 准备隧道和配置

克隆本仓库，进入项目目录。在仓库外创建配置目录。

~~~sh
MAC_STAGE="$HOME/.config/chat-context-bridge/setup"
mkdir -p "$MAC_STAGE"
chmod 700 "$MAC_STAGE"
cp deploy/agent.env.example "$MAC_STAGE/agent.env"
ssh-keygen -t ed25519 -N '' -f "$MAC_STAGE/tunnel" -C chat-context-bridge
printf 'restrict,port-forwarding,permitlisten="127.0.0.1:18732" %s\n' \
  "$(cat "$MAC_STAGE/tunnel.pub")" > "$MAC_STAGE/authorized_keys"
~~~

生成两次随机值，各用于不同的配置项：

~~~sh
openssl rand -hex 32
openssl rand -hex 32
~~~

第一项是 Mac 与服务器共用的 `BRIDGE_LINK_KEY`，第二项是浏览器登录密码 BRIDGE_WEB_PASSWORD。不要把它们提交到 Git。

编辑 `MAC_STAGE` 目录下的 `agent.env`。填入服务器的 SSH 主机名、要开放的绝对项目路径，以及 node 和 codex 的绝对路径（可用 `command -v` 查找）。用同一个 Mac 用户登录 Codex CLI。把生成的 `authorized_keys` 传给服务器管理员；它只包含公钥和端口限制。私钥 `tunnel` 保留在 Mac 上。

### 2. 在 Linux 安装服务

服务器也需要一份本仓库。在项目目录运行 `npm ci`，生成由本站提供的浏览器资源。

~~~sh
npm ci
WEB_STAGE="$HOME/.config/chat-context-bridge/setup"
mkdir -p "$WEB_STAGE"
chmod 700 "$WEB_STAGE"
cp deploy/web.env.example "$WEB_STAGE/web.env"
~~~

在 `web.env` 里填入实际的 HTTPS 地址（仅协议、域名与可选端口，不带 `/chat-bridge/`）、共用的 `BRIDGE_LINK_KEY` 和单独的网站密码。把 Mac 生成的 `authorized_keys` 放进同一目录。

在安装前，参照 [OpenSSH 示例](deploy/sshd-match.conf)，对专用账号 `chatbridge` 只开放指定的反向端口。在 Ubuntu 等已启用 `sshd_config.d` 的系统上，可以复制示例，然后检查配置并重载：

~~~sh
sudo install -m 0644 deploy/sshd-match.conf /etc/ssh/sshd_config.d/60-chat-context-bridge.conf
sudo sshd -t
sudo systemctl reload ssh
~~~

运行安装脚本。在 HTTPS 站点的 `server` 区块中加入 [Nginx 路由示例](deploy/nginx-location.conf)，再检查并重载。

~~~sh
sudo bash deploy/install-server.sh "$WEB_STAGE"
sudo nginx -t
sudo systemctl reload nginx
~~~

安装脚本使用 `/usr/bin/node`。若服务器上的 Node.js 位于其他路径，请先调整 [systemd 配置](deploy/chat-context-bridge.service)的 `ExecStart`。安装脚本不会修改服务器已有站点或 SSH 配置。

### 3. 启动 Mac 桥接

在 Mac 上先通过正常的 SSH 登录核对服务器主机指纹，让系统记录主机密钥。然后在 `MAC_STAGE` 目录创建 `网站登录.txt`，填写自己的地址和密码，格式如下：

~~~text
地址：https://bridge.example.com/chat-bridge/
账号：bridge
密码：<你生成的网站密码>
~~~

在 Mac 的项目目录运行：

~~~sh
bash deploy/install-mac.sh "$MAC_STAGE" "$PWD"
~~~

打开自己域名下的 `/chat-bridge/`，使用账号 `bridge` 和网站密码登录。Mac 必须保持在线，才能查看与继续对话。桥接会在下次登录 Mac 后自动启动。

默认使用 `read-only`。如果确实需要让浏览器发起的任务修改项目，在 Mac 的 `agent.env` 中设置 `BRIDGE_SANDBOX=workspace-write`。设置 `BRIDGE_MODE=all` 可以开放当前 Codex 账号的所有项目和聊天。改完后重启本机桥接；配置文件位于 `~/Library/Application Support/ChatContextBridge/agent.env`。

如需下载 Codex 回复中链接的项目文件，在同一配置文件中设置 `BRIDGE_FILE_DOWNLOADS=1`。Mac 需要有 `/usr/bin/python3`。单个文件上限为 64 MB；项目外的路径、符号链接、隐藏文件和常见凭据文件不提供下载。

桌面 Codex 有时会在一轮结束后继续持有打开的对话。此时网页会保留输入；关闭桌面里的原对话待其释放后，可发送到原对话。也可在网页明确选择基于已完成轮次的副本。

## 开发与维护

- 运行 `npm ci` 安装锁定版本的 markdown-it、KaTeX、Mermaid 和 zip.js，并将浏览器资源复制到 `public/`。渲染和导入在浏览器完成，不依赖第三方 CDN。
- Linux 服务名为 `chat-context-bridge.service`，配置位于 `/etc/chat-context-bridge.env`。Mac 的启动项为 `com.local.chat-context-bridge`。
- `test/` 里的集成脚本需要可用的 Codex CLI；运行前检查各脚本参数，部分测试会新建测试对话并调用模型。

项目使用 [MIT 许可证](LICENSE)。浏览器依赖使用各自的许可证，安装后可在 `public/` 查看。
