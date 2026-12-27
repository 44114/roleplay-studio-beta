# Roleplay Studio

[简体中文](#简体中文) · [繁體中文](#繁體中文) · [English](#english)

## 简体中文

一个本地运行的双角色 AI 角色扮演网页应用，由 Agent 工具 DeepSeek Harness 辅助开发。上传两个角色的设定、写下场景，两个角色会逐句轮流把故事演下去。

### 环境要求

- **Node.js**：20 或更高版本；`npm` 用于执行 `npm start` 和 `npm test`。服务单元直接调用 Node.js，运行时不需要执行 `npm install`。
- **操作系统**：部署说明面向 Linux；已在 Debian 13、Rocky Linux 9.9 和 Arch Linux 的 LXC 容器中验证。自动启动以及在用户注销后继续运行需要 systemd 用户服务和 linger。
- **权限与磁盘**：运行用户需要能读取项目文件，并对数据目录（默认 `data/`）有写入权限；不需要数据库。磁盘空间取决于角色设定和保存的对话。
- **端口**：默认监听 `38080`，可通过 `PORT` 修改；请确保端口未被占用。
- **网络**：服务器需要能访问所配置的模型 API 地址；调用公网 API 时需要出站网络。公网访问时，请使用 HTTPS 反向代理（如 nginx）并启用 TLS；仅本机访问不需要。
- **浏览器**：使用支持 ES Modules、Fetch、EventSource（SSE）且启用 JavaScript、Cookie 和 localStorage 的现代浏览器。建议使用最新版 Chrome、Edge、Firefox 或 Safari。

### 特性

- **逐句生成**：每次模型请求只生成当前角色接下来的一段发言，按角色 A → 角色 B 串行推进，而不是一次请求生成整个剧本。
- 支持暂停、停止和断点续写；服务重启后会自动暂停并保留进度。
- 兼容 **OpenAI Chat Completions** 与 **Anthropic Messages**。
- 每个角色可上传 1–10 份 `.md` / `.txt` 设定文件。
- 初始化时填写的账号、密码、接口和角色设定，之后都可以在设置弹窗中修改。
- 简洁的白色界面：输入框不显示占位提示或辅助提示。
- 界面提供 12 种语言，跟随浏览器语言；登录页固定为英文。详见「多语言」。
- 零第三方运行时依赖，需要 Node.js 20 或更高版本。
- 支持导出 Markdown / TXT / JSON，导出文案跟随浏览器语言。
- 许可证：GNU AGPL v3.0 only（见 [LICENSE](LICENSE)）。

### 快速开始

下载或克隆本仓库并进入项目目录：

```bash
npm start
```

打开 <http://127.0.0.1:38080>。首次访问会进入初始化向导；不需要执行 `npm install`。

### 在 Linux 上安装 Node.js

应用需要 Node.js 20 或更高版本。安装 Node.js 和 npm 后，运行 `node --version` 确认版本。

**Debian / Ubuntu**：

```bash
sudo apt update
sudo apt install -y nodejs npm
```

Debian 13（trixie）的软件源提供 Node.js 20.19.2。如果发行版提供的版本低于 20，请改用 NodeSource 的 Node.js 22 LTS 或 Node.js 官方二进制包。

**RHEL 9 / Rocky Linux 9 / AlmaLinux 9**：

```bash
sudo dnf module reset -y nodejs
sudo dnf module enable -y nodejs:20
sudo dnf install -y nodejs npm
```

Rocky Linux 9 直接执行 `dnf install nodejs` 会安装 Node.js 16，不满足要求；请先选择 `nodejs:20` 或以上的 module stream。以上命令在 Rocky Linux 9.9 上验证通过。

**Arch Linux**：

```bash
sudo pacman -Syu --needed nodejs npm
```

### 部署（systemd 用户服务）

可以将应用作为 systemd 用户服务运行，无需 `sudo`。克隆仓库后，先按实际路径修改 `deploy/roleplay-studio.service` 中的 `Documentation`、`WorkingDirectory`、`ExecStart` 和 `RP_DATA_DIR`。

安装或更新单元文件：

```bash
install -Dm644 deploy/roleplay-studio.service ~/.config/systemd/user/roleplay-studio.service
systemctl --user daemon-reload
systemctl --user enable --now roleplay-studio.service
```

查看状态与日志：

```bash
systemctl --user status roleplay-studio.service
systemctl --user restart roleplay-studio.service
journalctl --user -u roleplay-studio.service -f
```

单元文件中的 `ExecStart` 默认使用系统路径下的 Node.js，请按实际安装位置调整。如果 Node.js 由 nvm 或其他方式安装，也需要修改该路径。若希望用户注销后继续运行并开机自动启动，需要启用 linger：

```bash
loginctl show-user "$USER" -p Linger
# 若输出 Linger=no，由管理员执行：
sudo loginctl enable-linger "$USER"
```

可通过环境变量调整：

```bash
PORT=38080
HOST=127.0.0.1
RP_DATA_DIR=/absolute/path/to/roleplay-studio/data
RP_REQUEST_TIMEOUT_MS=180000
RP_RETRY_BASE_MS=1200
RP_MODEL_LIST_TIMEOUT_MS=25000
```

`HOST` 默认是 `0.0.0.0`。如果 nginx 与服务在同一台机器，建议设为 `127.0.0.1`，只通过反向代理访问。

**首次初始化**：请先在本机完成初始化，再把服务暴露到公网，因为初始化完成前 `/api/setup` 未鉴权。

```bash
curl -fsS http://127.0.0.1:38080/api/bootstrap
```

然后打开 <http://127.0.0.1:38080> 按向导操作。远程服务器可以先用 `ssh -L 38080:127.0.0.1:38080 user@server` 建立端口转发。

**nginx + HTTPS（推荐）**：应用没有内置 HTTPS。公网访问时，请使用 nginx 等反向代理并启用 TLS，避免登录凭据、API Key 等以明文传输。

```nginx
server {
    listen 443 ssl;
    server_name role.example.com;

    ssl_certificate     /etc/letsencrypt/live/role.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/role.example.com/privkey.pem;

    client_max_body_size 40m;

    location / {
        proxy_pass http://127.0.0.1:38080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

将域名和证书路径替换为实际值，并把 HTTP 请求重定向到 HTTPS。可用 Let's Encrypt（例如 `certbot`）申请证书。修改后运行 `sudo nginx -t && sudo systemctl reload nginx`。

**验证**：

```bash
systemctl --user is-active roleplay-studio.service
curl -fsS http://127.0.0.1:38080/api/bootstrap
curl -fsS https://role.example.com/api/bootstrap
```

**备份、升级与回滚**：`data/` 包含 API Key、账号和全部角色设定，请限制权限，不要提交到公开仓库（本仓库的 `.gitignore` 已忽略 `data/`）。在项目目录中执行：

```bash
install -d -m 700 "$HOME/backups"
systemctl --user stop roleplay-studio.service
backup="$HOME/backups/roleplay-studio-data-$(date +%F-%H%M%S).tar.gz"
tar -czf "$backup" data
chmod 600 "$backup"
systemctl --user start roleplay-studio.service
```

升级时保留 `data/`、替换项目文件；若服务单元有变化，重新安装后运行 `systemctl --user daemon-reload && systemctl --user restart roleplay-studio.service`。回滚时先停止服务，把当前 `data/` 移到别处，再解压备份并启动。

### 已验证的部署环境（LXC）

以下环境均在 amd64（x86_64）架构的 LXC 容器中实际部署并验证，采用专用非 root 用户、systemd 用户服务，并启用了 linger。容器停止后重新启动时服务会自动恢复，`/` 和 `/api/bootstrap` 均返回 HTTP 200，`npm test` 全部通过。

| 发行版 | 版本 | Node.js | 测试结果 |
| --- | --- | --- | --- |
| Debian | 13 (trixie) | 20.19.2 | 26/26 通过 |
| Rocky Linux | 9.9 (Blue Onyx) | 20.20.2 | 26/26 通过 |
| Arch Linux | rolling（2026-12-27） | 26.15.1 | 26/26 通过 |

验证日期：2026-12-27。容器镜像来自 images.linuxcontainers.org。其他 Linux 发行版通常只需确保 Node.js 20 或更高版本、systemd 用户服务和 linger 可用，并按上面的说明安装 Node.js 和 npm 即可。

### 多语言

界面支持以下 12 种语言，按浏览器语言（`navigator.languages`）自动选择：

- 简体中文（`zh-CN`）、繁體中文（`zh-TW`）、English（`en`）
- Español（`es`）、Français（`fr`）、Deutsch（`de`）、Português（`pt`）
- Русский（`ru`）、日本語（`ja`）、한국어（`ko`）、العربية（`ar`，RTL）、हिन्दी（`hi`）

登录页始终只显示英文，不随浏览器语言改变。初始化向导、工作台、设置、错误提示和导出文案跟随浏览器语言；语言包位于 `public/locales/`。阿拉伯语界面使用从右到左布局。

本 README 提供简体中文、繁體中文和 English 三种版本。

### 测试

```bash
npm test
```

使用 Node 内置测试运行器，不需要额外依赖。端到端测试会启动真实 HTTP 服务和 mock 模型接口，覆盖初始化、登录、接口调用、SSE、暂停/继续、长期记忆、设置修改、导出和 12 种语言检测。界面另外使用 Playwright + 系统 Chrome 在 12 种浏览器语言下验证过：登录页为英文、主页为白色极简布局、输入框无占位提示或辅助提示、阿拉伯语 RTL 正常。

### 许可证

本项目以 **GNU Affero General Public License v3.0**（AGPL-3.0-only）授权，完整条款见 [LICENSE](LICENSE)。如果你修改本项目并通过网络向用户提供服务，需要按许可证第 13 条向这些用户提供对应源代码。

---

## 繁體中文

一個在本機執行的雙角色 AI 角色扮演網頁應用程式，由 Agent 工具 DeepSeek Harness 輔助開發。上傳兩個角色的設定、寫下場景，兩個角色會逐句輪流把故事演下去。

### 環境需求

- **Node.js**：20 或更高版本；`npm` 用於執行 `npm start` 和 `npm test`。服務單元直接呼叫 Node.js，執行時不需要執行 `npm install`。
- **作業系統**：部署說明以 Linux 為目標；已在 Debian 13、Rocky Linux 9.9 和 Arch Linux 的 LXC 容器中驗證。自動啟動以及在使用者登出後繼續執行需要 systemd 使用者服務和 linger。
- **權限與磁碟**：執行使用者需要能讀取專案檔案，並對資料目錄（預設 `data/`）有寫入權限；不需要資料庫。磁碟空間取決於角色設定和保存的對話。
- **連接埠**：預設監聽 `38080`，可透過 `PORT` 修改；請確保連接埠未被占用。
- **網路**：伺服器需要能存取所設定的模型 API 位址；呼叫公網 API 時需要對外網路。公網存取時，請使用 HTTPS 反向代理（如 nginx）並啟用 TLS；僅本機存取不需要。
- **瀏覽器**：使用支援 ES Modules、Fetch、EventSource（SSE）且啟用 JavaScript、Cookie 和 localStorage 的現代瀏覽器。建議使用最新版 Chrome、Edge、Firefox 或 Safari。

### 功能

- **逐句生成**：每次模型請求只生成目前角色接下來的一段發言，依角色 A → 角色 B 串行推進，而不是一次請求生成整部劇本。
- 支援暫停、停止與從中斷點續寫；服務重新啟動後會自動暫停並保留進度。
- 相容 **OpenAI Chat Completions** 與 **Anthropic Messages**。
- 每個角色可上傳 1–10 份 `.md` / `.txt` 設定檔。
- 初始化時填寫的帳號、密碼、介面與角色設定，之後都能在設定視窗中修改。
- 簡潔的白色介面：輸入框不顯示佔位提示或輔助提示。
- 介面提供 12 種語言，跟隨瀏覽器語言；登入頁固定為英文。詳見「多語言」。
- 零第三方執行期相依，需要 Node.js 20 或更高版本。
- 支援匯出 Markdown / TXT / JSON，匯出文案跟隨瀏覽器語言。
- 授權：GNU AGPL v3.0 only（見 [LICENSE](LICENSE)）。

### 快速開始

下載或克隆本儲存庫並進入專案目錄：

```bash
npm start
```

開啟 <http://127.0.0.1:38080>。第一次存取會進入初始化精靈；不需要執行 `npm install`。

### 在 Linux 上安裝 Node.js

應用程式需要 Node.js 20 或更高版本。安裝 Node.js 和 npm 後，執行 `node --version` 確認版本。

**Debian / Ubuntu**：

```bash
sudo apt update
sudo apt install -y nodejs npm
```

Debian 13（trixie）的軟體來源提供 Node.js 20.19.2。如果發行版提供的版本低於 20，請改用 NodeSource 的 Node.js 22 LTS 或 Node.js 官方二進位檔。

**RHEL 9 / Rocky Linux 9 / AlmaLinux 9**：

```bash
sudo dnf module reset -y nodejs
sudo dnf module enable -y nodejs:20
sudo dnf install -y nodejs npm
```

Rocky Linux 9 直接執行 `dnf install nodejs` 會安裝 Node.js 16，不符合要求；請先選擇 `nodejs:20` 或以上的 module stream。以上命令在 Rocky Linux 9.9 上驗證通過。

**Arch Linux**：

```bash
sudo pacman -Syu --needed nodejs npm
```

### 部署（systemd 使用者服務）

可以將應用程式以 systemd 使用者服務執行，無需 `sudo`。克隆倉庫後，先依實際路徑修改 `deploy/roleplay-studio.service` 中的 `Documentation`、`WorkingDirectory`、`ExecStart` 和 `RP_DATA_DIR`。

安裝或更新單元檔：

```bash
install -Dm644 deploy/roleplay-studio.service ~/.config/systemd/user/roleplay-studio.service
systemctl --user daemon-reload
systemctl --user enable --now roleplay-studio.service
```

查看狀態與日誌：

```bash
systemctl --user status roleplay-studio.service
systemctl --user restart roleplay-studio.service
journalctl --user -u roleplay-studio.service -f
```

單元檔中的 `ExecStart` 預設使用系統路徑下的 Node.js，請依實際安裝位置調整。如果 Node.js 由 nvm 或其他方式安裝，也需要修改該路徑。若希望使用者登出後繼續執行並開機自動啟動，需要啟用 linger：

```bash
loginctl show-user "$USER" -p Linger
# 若輸出 Linger=no，由管理員執行：
sudo loginctl enable-linger "$USER"
```

可透過環境變數調整：

```bash
PORT=38080
HOST=127.0.0.1
RP_DATA_DIR=/absolute/path/to/roleplay-studio/data
RP_REQUEST_TIMEOUT_MS=180000
RP_RETRY_BASE_MS=1200
RP_MODEL_LIST_TIMEOUT_MS=25000
```

`HOST` 預設為 `0.0.0.0`。如果 nginx 與服務在同一台機器，建議設為 `127.0.0.1`，只透過反向代理存取。

**首次初始化**：請先在本機完成初始化，再把服務暴露到公網，因為初始化完成前 `/api/setup` 未驗證。

```bash
curl -fsS http://127.0.0.1:38080/api/bootstrap
```

然後開啟 <http://127.0.0.1:38080> 依精靈操作。遠端伺服器可以先用 `ssh -L 38080:127.0.0.1:38080 user@server` 建立連接埠轉送。

**nginx + HTTPS（推薦）**：應用程式沒有內建 HTTPS。公網存取時，請使用 nginx 等反向代理並啟用 TLS，避免登入憑證、API Key 等以明文傳輸。

```nginx
server {
    listen 443 ssl;
    server_name role.example.com;

    ssl_certificate     /etc/letsencrypt/live/role.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/role.example.com/privkey.pem;

    client_max_body_size 40m;

    location / {
        proxy_pass http://127.0.0.1:38080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

將網域和憑證路徑換成實際值，並把 HTTP 請求重新導向到 HTTPS。可用 Let's Encrypt（例如 `certbot`）申請憑證。修改後執行 `sudo nginx -t && sudo systemctl reload nginx`。

**驗證**：

```bash
systemctl --user is-active roleplay-studio.service
curl -fsS http://127.0.0.1:38080/api/bootstrap
curl -fsS https://role.example.com/api/bootstrap
```

**備份、升級與回滾**：`data/` 含 API Key、帳號和全部角色設定，請限制權限，不要提交到公開儲存庫（本儲存庫的 `.gitignore` 已忽略 `data/`）。在專案目錄中執行：

```bash
install -d -m 700 "$HOME/backups"
systemctl --user stop roleplay-studio.service
backup="$HOME/backups/roleplay-studio-data-$(date +%F-%H%M%S).tar.gz"
tar -czf "$backup" data
chmod 600 "$backup"
systemctl --user start roleplay-studio.service
```

升級時保留 `data/`、替換專案檔案；若服務單元有變化，重新安裝後執行 `systemctl --user daemon-reload && systemctl --user restart roleplay-studio.service`。回滾時先停止服務，把目前 `data/` 移到別處，再解壓縮備份並啟動。

### 已驗證的部署環境（LXC）

以下環境均在 amd64（x86_64）架構的 LXC 容器中實際部署並驗證，採用專用非 root 使用者、systemd 使用者服務，並啟用了 linger。容器停止後重新啟動時服務會自動恢復，`/` 和 `/api/bootstrap` 均返回 HTTP 200，`npm test` 全部通過。

| 發行版 | 版本 | Node.js | 測試結果 |
| --- | --- | --- | --- |
| Debian | 13 (trixie) | 20.19.2 | 26/26 通過 |
| Rocky Linux | 9.9 (Blue Onyx) | 20.20.2 | 26/26 通過 |
| Arch Linux | rolling（2026-12-27） | 26.15.1 | 26/26 通過 |

驗證日期：2026-12-27。容器鏡像來自 images.linuxcontainers.org。其他 Linux 發行版通常只需確保 Node.js 20 或更高版本、systemd 使用者服務和 linger 可用，並按上面的說明安裝 Node.js 和 npm 即可。

### 多語言

介面支援以下 12 種語言，依瀏覽器語言（`navigator.languages`）自動選擇：

- 简体中文（`zh-CN`）、繁體中文（`zh-TW`）、English（`en`）
- Español（`es`）、Français（`fr`）、Deutsch（`de`）、Português（`pt`）
- Русский（`ru`）、日本語（`ja`）、한국어（`ko`）、العربية（`ar`，RTL）、हिन्दी（`hi`）

登入頁始終只顯示英文，不隨瀏覽器語言改變。初始化精靈、工作台、設定、錯誤提示和匯出文案跟隨瀏覽器語言；語言包位於 `public/locales/`。阿拉伯語介面使用由右至左版面。

本 README 提供简体中文、繁體中文和 English 三種版本。

### 測試

```bash
npm test
```

使用 Node 內建測試執行器，不需要額外相依。端對端測試會啟動真實 HTTP 服務與 mock 模型介面，涵蓋初始化、登入、介面呼叫、SSE、暫停/繼續、長期記憶、設定修改、匯出和 12 種語言偵測。介面另外使用 Playwright + 系統 Chrome 在 12 種瀏覽器語言下驗證過：登入頁為英文、首頁為白色極簡版面、輸入框無佔位提示或輔助提示、阿拉伯語 RTL 正常。

### 授權

本專案以 **GNU Affero General Public License v3.0**（AGPL-3.0-only）授權，完整條款見 [LICENSE](LICENSE)。如果你修改本專案並透過網路向使用者提供服務，需要依授權第 13 條向這些使用者提供對應原始碼。

---

## English

A local web app for two-character AI roleplay, developed with the assistance of the DeepSeek Harness agent tool. Upload two character profiles, write a scene, and let the characters continue the story one line at a time.

### Requirements

- **Node.js**: version 20 or newer. `npm` is used for `npm start` and `npm test`; the service unit calls Node.js directly, and no `npm install` is required at runtime.
- **Operating system**: the deployment instructions target Linux and were verified in LXC containers on Debian 13, Rocky Linux 9.9 and Arch Linux. Automatic startup and keeping the service running after logout require systemd user services and lingering.
- **Permissions and disk**: the runtime user must be able to read the project files and write to the data directory (default: `data/`). No database is required; disk use depends on character profiles and saved conversations.
- **Port**: listens on `38080` by default; change it with `PORT` and make sure the port is free.
- **Network**: the server must be able to reach the configured model API endpoint; outbound network access is needed for public APIs. For internet access, use an HTTPS reverse proxy such as nginx and enable TLS; this is not needed for local-only use.
- **Browser**: a modern browser with ES Modules, Fetch, EventSource (SSE), JavaScript, cookies and localStorage enabled. The latest Chrome, Edge, Firefox or Safari is recommended.

### Features

- **One line at a time**: each model request generates only the current character's next line, in strict character A → character B order; it does not generate the whole script in one request.
- Pause, stop and resume from any point. A service restart automatically pauses a running conversation and preserves progress.
- Supports **OpenAI Chat Completions** and **Anthropic Messages**.
- Each character can have 1–10 `.md` / `.txt` profile files.
- Everything entered during setup (account, password, API and characters) can later be changed in Settings.
- Clean white interface: inputs do not show placeholder or helper text.
- The UI offers 12 languages and follows the browser language; the login page is always English. See “Languages”.
- Zero third-party runtime dependencies; Node.js 20 or newer is required.
- Markdown / TXT / JSON export; export labels follow the browser language.
- License: GNU AGPL v3.0 only (see [LICENSE](LICENSE)).

### Quick start

Download or clone this repository and enter the project directory:

```bash
npm start
```

Open <http://127.0.0.1:38080>. The first visit opens the setup wizard; no `npm install` is required.

### Installing Node.js on Linux

The app requires Node.js 20 or newer. Install Node.js and npm, then confirm the version with `node --version`.

**Debian / Ubuntu**:

```bash
sudo apt update
sudo apt install -y nodejs npm
```

Debian 13 (trixie) packages Node.js 20.19.2. If your distribution provides an older version, install Node.js 22 LTS from NodeSource or use the official Node.js binary distribution instead.

**RHEL 9 / Rocky Linux 9 / AlmaLinux 9**:

```bash
sudo dnf module reset -y nodejs
sudo dnf module enable -y nodejs:20
sudo dnf install -y nodejs npm
```

On Rocky Linux 9, running `dnf install nodejs` alone installs Node.js 16, which does not meet the requirement. Select the `nodejs:20` module stream first. The commands above were verified on Rocky Linux 9.9.

**Arch Linux**:

```bash
sudo pacman -Syu --needed nodejs npm
```

### Deployment (systemd user service)

You can run the app as a systemd user service without `sudo`. After cloning the repository, update `Documentation`, `WorkingDirectory`, `ExecStart`, and `RP_DATA_DIR` in `deploy/roleplay-studio.service` to match your paths.

Install or update the unit:

```bash
install -Dm644 deploy/roleplay-studio.service ~/.config/systemd/user/roleplay-studio.service
systemctl --user daemon-reload
systemctl --user enable --now roleplay-studio.service
```

Check the status and logs:

```bash
systemctl --user status roleplay-studio.service
systemctl --user restart roleplay-studio.service
journalctl --user -u roleplay-studio.service -f
```

The unit's `ExecStart` uses the system Node.js path by default; adjust it to match your installation. If Node.js is installed through nvm or another method, update that path as well. To keep the service running after logout and across reboots, enable lingering:

```bash
loginctl show-user "$USER" -p Linger
# If it prints Linger=no, an administrator should run:
sudo loginctl enable-linger "$USER"
```

The following environment variables are available:

```bash
PORT=38080
HOST=127.0.0.1
RP_DATA_DIR=/absolute/path/to/roleplay-studio/data
RP_REQUEST_TIMEOUT_MS=180000
RP_RETRY_BASE_MS=1200
RP_MODEL_LIST_TIMEOUT_MS=25000
```

`HOST` defaults to `0.0.0.0`. If nginx runs on the same machine, set it to `127.0.0.1` and only expose the app through the reverse proxy.

**First initialization**: complete setup locally before exposing the service to the internet, because `/api/setup` is unauthenticated until setup finishes.

```bash
curl -fsS http://127.0.0.1:38080/api/bootstrap
```

Then open <http://127.0.0.1:38080> and follow the wizard. For a remote server, open an SSH tunnel first: `ssh -L 38080:127.0.0.1:38080 user@server`.

**nginx + HTTPS (recommended)**: the app has no built-in HTTPS. For internet access, put nginx or another reverse proxy in front and enable TLS so login credentials, API keys, and other data are not sent in plain text.

```nginx
server {
    listen 443 ssl;
    server_name role.example.com;

    ssl_certificate     /etc/letsencrypt/live/role.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/role.example.com/privkey.pem;

    client_max_body_size 40m;

    location / {
        proxy_pass http://127.0.0.1:38080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

Replace the domain and certificate paths with your own, and redirect HTTP requests to HTTPS. You can use Let's Encrypt (for example, `certbot`) to obtain a certificate. After changing the configuration, run `sudo nginx -t && sudo systemctl reload nginx`.

**Verify**:

```bash
systemctl --user is-active roleplay-studio.service
curl -fsS http://127.0.0.1:38080/api/bootstrap
curl -fsS https://role.example.com/api/bootstrap
```

**Backup, upgrade and rollback**: `data/` contains the API key, account and all character profiles. Restrict its permissions and never commit it to a public repository (this repository's `.gitignore` ignores `data/`). Run the following from the project directory:

```bash
install -d -m 700 "$HOME/backups"
systemctl --user stop roleplay-studio.service
backup="$HOME/backups/roleplay-studio-data-$(date +%F-%H%M%S).tar.gz"
tar -czf "$backup" data
chmod 600 "$backup"
systemctl --user start roleplay-studio.service
```

To upgrade, keep `data/` and replace the project files. If the service unit changed, install it again and run `systemctl --user daemon-reload && systemctl --user restart roleplay-studio.service`. To roll back, stop the service, move the current `data/` aside, extract the backup, and start the service again.

### Verified deployment environments (LXC)

The environments below were actually deployed and verified in amd64 (x86_64) LXC containers, using a dedicated non-root user and a systemd user service with lingering enabled. After each container was stopped and started again, the service recovered automatically, `/` and `/api/bootstrap` returned HTTP 200, and all tests passed.

| Distribution | Version | Node.js | Test result |
| --- | --- | --- | --- |
| Debian | 13 (trixie) | 20.19.2 | 26/26 passed |
| Rocky Linux | 9.9 (Blue Onyx) | 20.20.2 | 26/26 passed |
| Arch Linux | rolling (2026-12-27) | 26.15.1 | 26/26 passed |

Tested on 2026-12-27. The container images came from images.linuxcontainers.org. Other Linux distributions generally only need Node.js 20 or newer, a working systemd user service, and lingering enabled; install Node.js and npm as described above.

### Languages

The UI supports these 12 languages and chooses one from the browser language (`navigator.languages`):

- Simplified Chinese (`zh-CN`), Traditional Chinese (`zh-TW`), English (`en`)
- Español (`es`), Français (`fr`), Deutsch (`de`), Português (`pt`)
- Русский (`ru`), 日本語 (`ja`), 한국어 (`ko`), العربية (`ar`, RTL), हिन्दी (`hi`)

The login page is always English only and does not change with the browser language. The setup wizard, workspace, settings, error messages and export labels follow the browser language. Locale files live in `public/locales/`. Arabic uses a right-to-left layout.

This README is available in Simplified Chinese, Traditional Chinese and English.

### Tests

```bash
npm test
```

The suite uses Node's built-in test runner and needs no extra dependencies. End-to-end tests start a real HTTP server and a mock model provider and cover setup, login, API calls, SSE, pause/resume, long-term memory, settings changes, export and detection of all 12 languages. The UI was also checked with Playwright and system Chrome under all 12 browser languages: the login page stays English, the home page is a minimal white layout, inputs have no placeholder or helper hints, and Arabic RTL works.

### License

This project is licensed under the **GNU Affero General Public License v3.0** (AGPL-3.0-only). See [LICENSE](LICENSE). If you modify it and provide it as a network service, Section 13 requires you to offer the corresponding source code to those users.
