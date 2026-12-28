# SiteDeck

> **Your site, under your control.** — 你的站点，由你掌控。

一个轻量的自托管单站点 HTML / PHP 托管控制面板：版本管理、实时广播、访客日志与报表、防火墙、人机验证和 PHP 运行时沙箱。

**制作者：** Kingo Studio (TM)
**语言：** [English](README.md) · 简体中文（本文件）

不使用数据库，不使用前端框架：单个 Node.js 进程、JSON 文件保存状态、原生 JS/CSS 构建界面，可选自托管 [Cap](https://capjs.js.org/) 人机验证组件。

## 功能

- **单站点托管**：站点直接运行在域名根路径 `/`，管理后台在 `/<管理员用户名>`，内部资源统一放在 `/_pc/`
- **8 个后台页面**
  - **概览**：站点 / 版本 / 在线用户 / 活跃广播 / 访问量 / 存储、最近动态、近 7 天访问趋势
  - **文件**：查看当前版本文件、单独上传 / 替换 / 删除文件，每次改动自动生成新版本并立即生效
  - **版本**：创建站点（没有站点时）、查看历史、回滚、删除版本、上传新版本
  - **广播**：在线用户（IP / 浏览器 / 指纹 / 实时连接数）、发布与编辑广播、强制刷新所有在线用户
  - **日志**：访问日志（IP、UA、浏览器指纹、访客 ID、拦截原因）与操作日志
  - **报表**：访问趋势、24 小时分布、热门页面、来源、浏览器 / 系统、拦截原因、状态码，支持导出 JSON / CSV
  - **防火墙**：IP 黑白名单、路径 / UA 拦截、频率限制、人机验证（PoW、Cap、reCAPTCHA、hCaptcha、Turnstile，支持面板内试用）、PHP 安全
  - **设置**：站点设置（标题 / 入口 / 可见性 / 访问密码 / PHP / 删除站点）、维护模式、重定向、自定义响应头、自定义 404、管理员密码、运行环境
- **版本管理**：每次上传生成版本目录，最多保留 20 个版本；支持回滚、删除；单文件改动也会生成新版本
- **实时广播**：SSE 推送（`banner` / `modal` / `fullscreen`），支持「访客可自行关闭」与「仅管理员可关闭」，发布 / 修改 / 停用 / 删除后 1 秒内到达在线页面
- **强制刷新**：一键通知所有在线访客清除 Cache Storage、注销 Service Worker、绕过缓存重新加载页面，适合发布新版本后立即生效
- **私有化**：公开 / 私有访问密码；密码验证后签发 24 小时 Cookie，改密后旧 Cookie 失效
- **站点运维**：维护模式（503 维护页、管理员可绕过）、重定向（精确路径与 `*` 前缀匹配，301/302/307/308）、自定义响应头、静态站点自定义 `404.html`
- **访问日志与浏览器指纹**：记录 IP、UA、Referer、访客 ID、Canvas 哈希、屏幕、时区、CPU 核心、WebGL 渲染器等；心跳回填访客 ID 到最近访问日志
- **访问报表**：按天聚合最近 90 天，页面浏览 / 独立访客 / 请求数 / 拦截次数 / 小时分布 / Top 榜
- **人机验证**：五种方式 — 内置 SHA-256 工作量证明（难度固定 5）、自建 Cap（组件、WASM、pako 全部本地提供，不请求外部 CDN）、Google reCAPTCHA（v2 复选框 / v3 分数式）、hCaptcha、Cloudflare Turnstile。防火墙页面提供「试用验证」按钮，在面板内弹窗中直接体验当前选择的验证方式，只显示结果、不写入访问 Cookie
- **PHP 支持**：上传 `.php` 自动启用，每个 PHP 站点按需启动独立 PHP 内置服务器并由 Node 反向代理
- **PHP 运行时沙箱**：低权限用户 `pc-php`（回退 `www-data`）、`open_basedir`、站点代码只读、独立可写 `runtime/`、禁用命令执行函数、关闭 FFI、网络可开关
- **首次初始化**：首次访问进入 `/setup` 设置管理员账号密码

## 运行要求

- Node.js ≥ 18（推荐 20+）
- PHP CLI 8.x（在 `PATH` 中；`php -v` 可检测）
- 建议安装 PHP 扩展：`curl`、`mbstring`、`gd`、`sqlite3`、`mysql`、`xml`、`zip`、`intl`、`bcmath`（Debian/Ubuntu：`apt install php-cli php-curl php-mbstring php-gd php-sqlite3 php-mysql php-xml php-zip php-intl php-bcmath`）
- 可选：Nginx / OpenResty 作为 HTTPS 反向代理
- Linux（PHP 沙箱使用 `uid`/`gid` 降权，仅 root 运行服务时生效）

## 快速开始

```bash
git clone <repo-url> sitedeck
cd sitedeck
npm install

# 本地试运行
DATA_DIR=./data SITES_DIR=./data/sites npm start
# 打开 http://127.0.0.1:3100/ → 设置管理员 → 在「版本」页上传 index.html 创建站点
```

生产环境建议创建低权限 PHP 用户（root 运行服务时 PHP 子进程会降权到该用户）：

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin pc-php
```

## 配置

所有配置通过环境变量完成（参考 `.env.example`）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `HOST` | `127.0.0.1` | 监听地址，建议只监听本机 |
| `PORT` | `3100` | 监听端口 |
| `DATA_DIR` | `./data` | 运行时数据（JSON、日志、报表、会话等），需保持私有 |
| `SITES_DIR` | `<DATA_DIR>/sites` | 站点文件目录；生产环境建议放到 `/var/lib/sitedeck/sites` 等 PHP 用户可遍历的位置 |
| `REPORT_TZ` | `Asia/Shanghai` | 报表按天 / 按小时聚合使用的时区 |

## 生产部署

1. 准备目录：

```bash
sudo mkdir -p /opt/sitedeck /var/lib/sitedeck/data /var/lib/sitedeck/sites
sudo chown -R root:root /opt/sitedeck /var/lib/sitedeck
sudo chmod 755 /var/lib/sitedeck /var/lib/sitedeck/sites
# 将项目放到 /opt/sitedeck，执行 npm install
```

2. 安装 systemd 服务（参考 [`deploy/sitedeck.service`](deploy/sitedeck.service)）：

```bash
sudo cp deploy/sitedeck.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now sitedeck
```

> 服务以 root 运行时，PHP 子进程会降权为 `pc-php`（或 `www-data`）；如果以普通用户运行，则 PHP 以当前用户执行，其余沙箱参数仍然生效。

3. 反向代理与 HTTPS（参考 [`deploy/nginx.example.conf`](deploy/nginx.example.conf)）：

- 将 `your-domain.example` 替换为你的域名，配置证书路径
- `proxy_buffering off`、非 Upgrade 请求 `Connection` 置空、`proxy_read_timeout 300s` 是 SSE 实时广播 / 强制刷新正常工作的关键
- 将 `client_max_body_size` 调大以支持上传（示例 50m）

4. 访问 `https://your-domain.example/` 完成首次初始化。

## Docker

多架构镜像（`linux/amd64`、`linux/arm64`）由 **GitHub Actions** 自动构建并发布到 GitHub Container Registry：每次推送到 `main`、推送 `v*` 标签以及手动触发 `workflow_dispatch` 时构建，工作流见 [`.github/workflows/docker.yml`](.github/workflows/docker.yml)。**不需要在服务器上本地构建镜像。**

```bash
docker pull ghcr.io/kingo-public/sitedeck:latest

docker run -d --name sitedeck --restart unless-stopped --init \
  -p 127.0.0.1:3100:3100 \
  -v sitedeck-data:/var/lib/sitedeck \
  ghcr.io/kingo-public/sitedeck:latest
```

或使用 Docker Compose（直接拉取已发布镜像）：

```bash
docker compose up -d
```

- 容器监听 `3100`，示例绑定在 `127.0.0.1`，请在前面放自己的 HTTPS 反向代理（SSE 相关代理配置同样适用）
- 数据与站点文件持久化在 `/var/lib/sitedeck` 卷中（`DATA_DIR=/var/lib/sitedeck/data`、`SITES_DIR=/var/lib/sitedeck/sites`）
- 镜像内置 PHP CLI 与 curl / mbstring / gd / sqlite3 / mysql / xml / zip / intl / bcmath 扩展，并创建 `pc-php` 用户；容器内部以 root 运行，PHP 子进程会降权到 `pc-php`
- 如需本地构建而不是拉取镜像：`docker build -t sitedeck .`，并取消 `docker-compose.yml` 中 `build: .` 的注释
- GHCR 包默认私有：如需公开拉取，到 GitHub 的 Packages → sitedeck → Package settings → Change visibility → Public，或先执行 `docker login ghcr.io`
- Fork 本项目时，把镜像名中的 `kingo-public` 换成自己的 GitHub 用户名/组织；工作流会发布到 `ghcr.io/<owner>/<repo>`

## 数据与备份

运行时数据全部位于 `DATA_DIR`（默认 `./data`，权限 0600）：

- `admin.json`、`sessions.json`、`secret.json`
- `sites.json`、`settings.json`、`activity.json`
- `broadcasts.json`、`logs.json`、`fingerprints.json`
- `firewall.json`、`stats.json`、`operations.json`
- 站点文件位于 `SITES_DIR`：`<slug>/versions/<versionId>/`、`<slug>/current`、`<slug>/runtime/`

`data/` 与 `node_modules/` 已在 `.gitignore` 中排除。备份时同时备份 `DATA_DIR` 和 `SITES_DIR` 即可；恢复后重启服务。

## 人机验证方式与免费额度

在「防火墙 → 人机验证」中配置。外部服务需要在各自控制台创建 Site Key 与 Secret Key；密钥保存在 `DATA_DIR/firewall.json`（权限 `0600`），只返回给已登录的管理员。

| 方式 | 免费额度（2026-12 查询） | 说明 |
|---|---|---|
| 内置工作量证明 | 免费、无限、自托管 | SHA-256 PoW，难度固定 5，不发起外部请求 |
| 自建 Cap | 免费、无限、自托管（Apache-2.0） | 组件、WASM、pako 全部由本站提供 |
| Google reCAPTCHA | 每个 Google Cloud 组织每自然月 10,000 次评估（所有账号与站点合并计算）；超出需启用结算：10,001–100,000 次/月 $8，之后每 1,000 次 $1 | 支持 v2 复选框或 v3 分数式；v3 需使用真实的 v3 密钥（官方测试密钥不返回分数） |
| hCaptcha | Basic 免费 10,000 次请求/月；Pro $139/月（年付 $99/月）含 100,000 次评估，超出 $0.99/1,000 | Basic 会展示交互式挑战；无感模式仅 Pro 提供 |
| Cloudflare Turnstile | 免费：无限次验证、最多 20 个组件、每个组件 10 个主机名 | 无需把域名接入 Cloudflare CDN/代理 |
| Friendly Captcha | 非商业：1 个域名、1,000 次请求/月；开源项目免费计划：最多 50 个域名、50,000 次请求/月（需申请） | 托管服务；自托管端点仅 Enterprise 提供 |
| ALTCHA | MIT 开源核心永久免费、可自托管、无用量限制；Cloud €47/月起（30 天试用） | 工作量证明；托管版提供自适应风险评分 |
| MTCaptcha | 免费计划每月 10,000 次验证；付费 $29/月起 | 第三方来源数据，具体以官网为准 |
| Prosopo Procaptcha | 免费 10,000 次请求/月、1 个站点（最多 3 个域名）；付费 $39/月起 | 客户端开源；服务端可自托管 |
| mCaptcha | 免费、自托管（AGPL） | 项目基本停滞（2024 年 v0.1.0，最后提交 2025-10），不建议新项目使用 |
| GeeTest | 无永久免费层，提供免费试用 | 仅报价制 |

防火墙页面的提示中已内置 reCAPTCHA v2、hCaptcha、Turnstile 的官方测试密钥，可在创建自己的密钥前先试用。

## 安全说明

详见 [`SECURITY.md`](SECURITY.md)。要点：

- 管理员密码使用 scrypt 加盐哈希；会话 Cookie `HttpOnly` + `SameSite=Lax`，HTTPS 下带 `Secure`
- 登录与私有站点解锁有频率限制；写操作校验 `Origin`
- **人机验证**：内置工作量证明、自建 Cap、Google reCAPTCHA、hCaptcha 或 Cloudflare Turnstile。Cap 组件与 WASM 本地提供；外部验证会把访客令牌发送到对应服务的 siteverify 接口，其 Site Key / Secret Key 保存在 `firewall.json`（权限 0600），只返回给已登录管理员
- PHP 代码不做上传拦截，安全边界在运行时：低权限用户、`open_basedir`、站点代码只读、独立可写 `runtime/`、禁用 `exec` / `shell_exec` / `system` / `passthru` / `proc_open` / `popen` / `pcntl_exec` / `pcntl_fork` / `dl` 等
- 默认允许 PHP 访问外部网络（`curl`、`fsockopen`、`socket`、DNS，`allow_url_fopen=1`），可在「防火墙 → PHP 安全」关闭；关闭后相关函数禁用且 `allow_url_fopen=0`
- 其它 PHP 配置：`memory_limit=256M`、`max_execution_time=60`、`post_max_size=32M`、`upload_max_filesize=32M`、`max_file_uploads=20`、`allow_url_include=0`、`ffi.enable=0`、`display_errors=0`
- `eval` 是语言结构，无法通过 `disable_functions` 禁用；即使使用 `eval` 仍受用户权限、目录隔离、只读文件与禁用命令执行约束
- 本项目未经独立安全审计，请自行评估后用于生产

## 接口概览

所有接口位于 `/_pc/api/`，静态资源位于 `/_pc/assets/`，访客脚本为 `/_pc/client.js`。

- `GET /health` — 健康检查
- `POST /_pc/api/setup`、`POST /_pc/api/login`、`POST /_pc/api/logout`、`GET /_pc/api/me`
- `GET /_pc/api/overview` — 统计、PHP 状态、最近动态
- `GET/POST /_pc/api/sites`、`PATCH/DELETE /_pc/api/sites/<slug>`
- `GET/POST/DELETE /_pc/api/sites/<slug>/files` — 文件管理（生成新版本）
- `POST /_pc/api/sites/<slug>/versions`、`POST .../versions/<vid>/activate`、`DELETE .../versions/<vid>`
- `POST /_pc/api/sites/<slug>/unlock` — 私有站点解锁
- `GET /_pc/api/broadcasts`、`POST /_pc/api/broadcasts`、`PATCH/DELETE /_pc/api/broadcasts/<id>`
- `GET /_pc/api/online`、`GET /_pc/api/logs`、`GET /_pc/api/activity`、`GET /_pc/api/reports?days=14`
- `GET/PUT /_pc/api/firewall`、`GET/PUT /_pc/api/operations`
- `POST /_pc/api/account/password`、`POST /_pc/api/force-refresh`
- 访客端：`POST /_pc/api/presence/heartbeat`、`GET /_pc/api/presence/stream`（SSE）、`POST /_pc/api/broadcast/dismiss`、`POST /_pc/api/challenge/verify`
- 管理员试用：`GET /_pc/hc-test?provider=…`（面板内人机验证试用页）、`POST /_pc/api/human-check/test-verify`（只验证，不写入访问 Cookie）
- 自建 Cap：`POST /_pc/cap/challenge`、`POST /_pc/cap/redeem`；资源 `/_pc/cap/*`

## 目录结构

```
sitedeck/
├── server.js              # Node.js HTTP server, routing, SSE, API
├── lib/
│   ├── store.js           # JSON persistence: sites, versions, settings, logs, stats, firewall, operations
│   ├── auth.js            # scrypt password hashing, random tokens
│   ├── multipart.js       # dependency-free multipart parser
│   └── php.js             # PHP detection, sandboxed built-in server, reverse proxy
├── views/                 # setup / login / lock / challenge / cap-gate / hc-gate / maintenance + 8 admin pages
│   └── assets/            # app.css, admin.js, client.js (visitor fingerprint / SSE / broadcast / force refresh)
├── deploy/
│   ├── nginx.example.conf
│   └── sitedeck.service
├── .github/workflows/docker.yml   # GitHub Actions：自动构建并发布 GHCR 镜像
├── Dockerfile
├── docker-compose.yml
├── .dockerignore
├── package.json
├── .env.example
├── SECURITY.md
├── CONTRIBUTING.md
├── README.md
└── LICENSE
```

## 协议

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) — SPDX: `LicenseRef-MITNC-1.0`

本项目采用现成的 **MIT + NO CLAUDE License (MITNC-1.0)**：MIT 风格的宽松许可，但明确排除 **Anthropic, PBC** 及其关联方、代表其行事的个人、以及 Claude / Claude Code / ClaudeBot 等由其拥有或控制的爬虫、训练与评估管线、模型、产品和服务；同时明确保留文本与数据挖掘权利（包括欧盟 DSM 指令第 4(3) 条）。

协议原文来自 [the-shop/mitnc](https://github.com/the-shop/mitnc)（[LICENSE @ c60939f](https://github.com/the-shop/mitnc/blob/c60939f0d38bcd3368c16680de33d2cf96adb87a/LICENSE)），仅将版权行替换为 `Copyright (c) 2026 Kingo Studio (TM)`，其余文本未作修改。

## 致谢

- [Cap](https://capjs.js.org/) — 自托管工作量证明人机验证（`@cap.js/server`、`@cap.js/widget`、`@cap.js/wasm`，Apache-2.0）
- [pako](https://github.com/nodeca/pako) — zlib 解压回退（MIT）
- 其余全部使用 Node.js 内置模块
