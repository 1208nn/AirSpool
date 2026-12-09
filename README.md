# AirSpool — Cloudflare Workers VPC 在线打印服务（9100 端口）

基于 Cloudflare Workers + **Workers VPC Network** 实现的轻量级在线打印服务，通过 Raw TCP（`9100` 端口 / AppSocket / JetDirect）将文本、ESC/POS、ZPL、PCL、PostScript 或原始二进制打印文件发送到内网打印机。

支持 **Git 连接自动部署（Workers Builds）**，并且所有敏感信息、目标地址与 VPC 绑定均可在 **Cloudflare 网页控制台**配置与修改，不会被后续 Git 自动部署覆盖。

---

## 架构原理

```text
浏览器 / 业务系统
   │  HTTPS (POST /api/print)
   ▼
Cloudflare Worker (src/index.ts)
   │  env.PRINTER_VPC.connect({ hostname, port: 9100 })
   ▼
Workers VPC Network ──▶ Cloudflare Tunnel (cloudflared) ──▶ 内网打印机 IP:9100
```

> **为什么使用 VPC Network 而不是 VPC Service？**
> 打印机 `9100` 端口是**纯 TCP 字节流协议（Raw TCP）**，非 HTTP 协议。在 Cloudflare Workers VPC 中，只有 **VPC Network** 绑定提供 `.connect()` 原始 TCP Socket API；VPC Service 仅用于 `fetch()`（HTTP/HTTPS）或通过 Hyperdrive 连接数据库。

---

## 前置准备：内网隧道（Cloudflare Tunnel）

1. 在打印机所在局域网内（如软路由、NAS、树莓派或内网主机）运行 `cloudflared` 隧道。
2. 在 Cloudflare 控制台启用私网路由（Private Network），将打印机所在内网网段或打印机固定 IP（例如 `192.168.1.100/32` 或 `192.168.1.0/24`）路由到该隧道，并确保隧道所在的 Virtual Network（默认 `cf1:network`）可达打印机 `9100` 端口。
3. 确保打印机开启了 **Raw / JetDirect / AppSocket (9100)** 端口（大多数网络打印机、热敏小票机、斑马 ZPL 标签机默认开启）。

---

## 第一步：Git 连接自动部署（Workers Builds）

1. 将本仓库推送到 GitHub / GitLab。
2. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Workers** → **Import a repository**（或连接已有 Git 仓库）。
3. 选择本仓库，保持默认构建设置：
   - **Build command**: 留空（无需额外构建）
   - **Deploy command**: `npx wrangler deploy`
4. 完成首次创建并部署。

### 关于“控制台操作绑定与变量不被 Git 部署覆盖”

默认情况下，Wrangler 每次部署都会用代码仓库里的 `wrangler.jsonc` 覆盖控制台上的配置。本项目的 [`wrangler.jsonc`](./wrangler.jsonc) 已配置：

- `"keep_vars": true`：保留控制台设置的纯文本环境变量；
- `"unsafe.metadata.keep_bindings"`：保留控制台设置的 `plain_text`、`json`、`secret_text`、`secret_key`、`vpc_network`、`vpc_service` 绑定。

因此后续向 Git 仓库推送代码触发自动部署时，**你在 Cloudflare 网页控制台配置的绑定与变量会被保留**。

---

## 第二步：在 Cloudflare 网页控制台配置绑定与变量

进入 Cloudflare 控制台 → **Workers & Pages** → 选择你的 Worker → **Settings（设置）**：

### 1. 添加 VPC 绑定（Bindings）

打开 **Settings → Bindings → Add**：

- **绑定类型**：选择 **VPC Network**
- **Variable name（变量名）**：填写 `PRINTER_VPC`
- **Network / Tunnel**：选择你绑定了打印机内网路由的 Virtual Network（如 `cf1:network`）或对应 Tunnel

> **注意**：如果你的账号界面暂未在控制台下拉列表中开放 `VPC Network` 绑定（仅显示 `VPC Service`），也可以在 `wrangler.jsonc` 中手动添加 `vpc_networks`（可只填写 `tunnel_id` 或 `network_id: "cf1:network"`）。

### 2. 添加变量与密钥（Variables and Secrets）

打开 **Settings → Variables and Secrets → Add**：

| 变量名 | 类型 | 必填 | 示例值 | 说明 |
| --- | --- | --- | --- | --- |
| `PRINTER_HOST` | Text | 是 | `192.168.1.100` | 打印机内网 IP 或内网域名 |
| `PRINTER_PORT` | Text | 否 | `9100` | 打印机端口，默认 `9100` |
| `PRINT_TOKEN` | Secret | 强烈建议 | `your-strong-secret-token` | 接口访问鉴权令牌（防止公网未授权打印） |
| `ALLOW_CUSTOM_TARGET` | Text | 否 | `false` | 设为 `true` 后允许在请求体中动态指定 `host` 和 `port` |

保存配置后（控制台提示部署或点击 Deploy），即可访问 Worker 域名使用在线打印界面。

---

## 接口说明与调用示例

### 1. 在线网页界面

直接访问 Worker 地址（例如 `https://your-worker.your-subdomain.workers.dev/`），可直接使用网页端：
- 查看 VPC 绑定与 `PRINTER_HOST` 状态
- 一键测试到打印机 `9100` 端口的 TCP 连通性（不走纸）
- 发送纯文本 / ZPL / ESC/POS（Hex 十六进制）或上传 `.prn` / `.bin` / `.zpl` / `.pdf` 文件打印

### 2. HTTP API

如设置了 `PRINT_TOKEN`，请求时请附带请求头：
`Authorization: Bearer <PRINT_TOKEN>` 或 `X-Print-Token: <PRINT_TOKEN>`。

#### 测试 TCP 连通性

```bash
curl -X POST https://your-worker.workers.dev/api/test-connection \
  -H "Authorization: Bearer YOUR_TOKEN"
```

#### 发送纯文本打印（末尾自动换行+换页）

```bash
curl -X POST https://your-worker.workers.dev/api/print \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "text": "Hello from Cloudflare Workers VPC!\n测试打印 9100 端口",
    "appendNewline": true,
    "appendFormFeed": true
  }'
```

#### 发送 Hex 原始指令（例如 ESC/POS 小票机）

```bash
curl -X POST https://your-worker.workers.dev/api/print \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "hex": "1B 40 48 65 6C 6C 6F 0A 0A 0A 1D 56 42 03"
  }'
```

#### 上传原始二进制文件打印

```bash
curl -X POST https://your-worker.workers.dev/api/print \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -F "file=@./label.zpl"
```

---

## 本地开发与校验

```bash
pnpm install
npx wrangler types
npx tsc --noEmit
npx wrangler dev
```
