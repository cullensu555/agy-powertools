# Rust 网关 → Node.js 重写方案

> 状态：**方案待执行**（2026-12-03 立项）
> 回退基线：git tag `rust-gateway-final` + 归档二进制

## 1. 为什么重写

| 动因 | 说明 |
|---|---|
| 技术栈统一 | 项目主体是 JS/Node，Rust 是唯一的第二技术栈 |
| 分发兼容 | Rust 产物是 Mach-O arm64，Intel Mac 与 Windows 都用不了；且 `gateway/bin/agyhub` 不进 git，clone 后安装即缺内核（静默失败） |
| 回归上游可能 | 上游 WhiteBr1ck/agy-powertools 是纯 JS 项目，**只要保留 Rust 就永远无法回馈上游** |

原 Python 版被弃用的三条理由（见 `agyhub-rs/README.md`）**对 Node 均不成立**：
1. "要装 Python+依赖" → 本项目本来就要求 Node ≥22.13，或使用客户端自带 `agy-node`
2. "每连接一线程导致线程爆炸" → Node 单线程事件循环，无此问题
3. "手写分片流控踩坑" → Node `http2` 原生多路复用 + 内建流控

## 2. 技术可行性（已实测，非推测）

| Rust 用法 | Node 替代方案 | 实测结果 |
|---|---|---|
| `libc::getifaddrs` 枚举网卡 | `os.networkInterfaces()` | 拿到 LAN IP 正常 |
| `libc::flock` 证书生成互斥 | `fs.openSync(path,'wx')` O_EXCL 原子创建 | 第二次获取返回 `EEXIST`，互斥有效 |
| `libc::kill` 杀进程 | `process.kill()` | 原生支持 |
| `rcgen` 生成 CA/证书 | 调 `openssl` + `crypto.X509Certificate` | CA 生成成功，SHA-256 指纹可算 |
| `tokio` + `h2` HTTP/2 服务端 | `http2.createSecureServer` | **6 条永不结束的流并存时，短请求 11ms 返回；20 并发全部成功** |
| `tokio-tungstenite`（未用，手写 WS 帧） | Node 有 `ws` 语义或 `WebSocket` | 待验证 |

**结论：无技术卡点，代价是工作量。**

## 3. 现状规模

- Rust：`gateway/src/` 共 **8989 行**，15 个模块
- Node 侧已具备（**不需要重写**）：`lib/web-*.mjs`、`lib/gateway-*.mjs` 约 1000 行
  - 已覆盖：安全数据投影、RPC 白名单、设置 patch 校验、会话视图 DTO、子代理统计、内部 UDS 宿主
- 需新写：约 **5000~6000 行**

## 4. 模块映射表（Rust → Node）

| Rust 模块 | 行数 | 职责 | Node 目标 | 难度 |
|---|---|---|---|---|
| `main.rs` | 1692 | CLI 命令分发、服务启停、后台化 | `lib/gateway-cli.mjs` | 中 |
| `server.rs` | 1225 | HTTP/2 服务端、鉴权、代理转发、WS | `lib/gateway-server.mjs` | **高** |
| `inject.rs` | 1144 | HTML 注入、内置资源、引导页 | `lib/gateway-inject.mjs` | 中 |
| `web_rpc.rs` | 611 | 鉴权后 UDS 转发、scope 预算 | 已有 `web-internal-host.mjs`，补转发层 | 低 |
| `tunnel.rs` | 550 | SSH 隧道（ControlMaster） | `lib/gateway-tunnel.mjs` 调 `ssh` | 中 |
| `cert.rs` | 548 | CA/服务器证书生成与复用 | `lib/gateway-cert.mjs` 调 `openssl` | **高**（互斥+复用逻辑） |
| `upstream.rs` | 524 | 上游端口发现、csrfToken | `lib/gateway-upstream.mjs` | 中 |
| `cdp.rs` | 507 | CDP 客户端、注入脚本 | Node 可用 `ws` 或原生 WebSocket | 中 |
| `actions.rs` | 489 | SSH 入口解锁、中文界面 | `lib/gateway-actions.mjs` | 中 |
| `state.rs` | 356 | 运行记录、PID 登记 | `lib/gateway-state.mjs` | 低 |
| `proxy.rs` | 329 | 上游 HTTP/1.1 客户端 | `node:http` | 低 |
| `sys.rs` | 326 | 命令超时、进程检查、端口探测 | `lib/gateway-sys.mjs` | 低 |
| `config.rs` | 312 | 口令、端口、开关持久化 | `lib/gateway-config.mjs` | 低 |
| `powertools.rs` | 216 | 固定 bundle 交付、路径穿越防护 | `lib/gateway-assets.mjs` | 低 |
| `trust.rs` | 160 | macOS 钥匙串信任 | 调 `/usr/bin/security` | 低 |

## 5. 必须 1:1 对齐的契约

### 5.1 CLI（用户与 `gateway-controller.mjs` 都依赖）
```
agyhub [--port N] [--ssh-target H]   前台启动
agyhub status                         单行 JSON（被 Node 控制器解析！）
agyhub start-web | stop-web
agyhub start-ssh-web --target H | stop-ssh-web
agyhub stop
agyhub ssh-hosts
agyhub trust-cert [--force]
agyhub rotate-token
agyhub doctor
```

### 5.2 `status` 输出字段（`lib/gateway-controller.mjs` 强依赖）
`running` / `starting` / `current` / `owned` / `pid` / `port` / `url` / `enabled` / `last_error` / `preferred_port` / `target` / `lan_accessible`，以及顶层 `token` / `both_on` / `lan_ip` / `version` / `ca_fingerprint` / `ca_trusted` / `upstream_ok` / `upstream_port`

### 5.3 URL 路由
- `/` — 注入后的首页（含 Powertools 脚本）
- `/__agy/powertools.js` — 固定 scope 的 bundle，按 scope 区分本机/SSH
- `/__agy/powertools/rpc` — 已鉴权 RPC，转发到内部 UDS
- `/__agy/*` — 内置资源（证书下载等）
- 其余 — 透传上游

### 5.4 鉴权
- `/?t=<口令>` 种 cookie `agygate`
- 未认证资源请求 → 401
- Origin / `x-agy-powertools: web` / Content-Type 三重校验

## 6. 不可退化清单（违反即断流或不可用）

1. **必须 HTTP/2**。前端一开就建 6 条永不结束的流；HTTP/1.1 只有 6 槽位，占满后全部排队 → "页面能看，一操作就卡死"
2. **发送必须做流控**（Rust 用 `send_flow`；Node 需确保 `stream.write` 返回 false 时等待 `drain`）
3. 8899 端口已废除，只用 8898/8897
4. CA 必须复用现有文件，换 CA 会导致手机要重装证书
5. 证书生成必须互斥（网关与 `trust-cert` 并发会生成两张 CA 互相覆盖）
6. SSH 隧道临时 HOME 必须短路径（ControlPath ≤104 字节）
7. 测试 HOME 只复制 `config.json` + `certs`，**绝不复制 `run/` 里的真实 PID**
8. 上游认证：2.34 起首页 csrfToken 可能为空，需读 `daemon/hub_<port>.json`
9. 不暴露 CDP、任意命令/文件或账号凭据到局域网

## 7. 执行步骤

1. **起分支** `feature/js-gateway`（从 `rust-gateway-final` 切出）
2. 按「低难度优先」顺序移植：`config` → `sys` → `state` → `proxy` → `upstream` → `assets` → `cert` → `inject` → `actions` → `tunnel` → `cdp` → `server` → `main`
3. 每移植一个模块，补对应单元测试（现有 74 个测试文件是回归网）
4. **关键节点**：`server.mjs` 完成前不要动 `gateway-controller.mjs` 的调用方式
5. 全部完成后：改 `scripts/install.mjs` 去掉对二进制的依赖，改 `lib/package.mjs` 移除 `gateway/bin` 必含逻辑
6. 全量回归 + 真机（本机 8898 / SSH 8897 / 手机）验证
7. 通过后再切默认分支，Rust 版保留在 `rust-gateway-final` 标签

## 8. 验收标准

- [ ] `agyhub status` 输出字段与本表 5.2 完全一致，`gateway-controller.mjs` 无需改动
- [ ] 本机 8898、SSH 8897 双 HTTP/2 首页 200
- [ ] `/__agy/powertools.js` 双 scope 资源 200，大小与原版接近（约 1.9MB）
- [ ] 未认证 401、错误 Origin 403、危险设置 400
- [ ] 长连接（流式对话）连续 30 分钟不断流
- [ ] 手机真机可打开会话、圆环、会话统计
- [ ] `node --test tests/*.test.mjs` 全过（除已知 lifecycle 沙箱问题）
- [ ] 全新 clone 后 `node scripts/install.mjs` 直接可用（**这是重写的核心目标**）

## 9. 回退

```sh
cd agy-powertools-hub
git checkout rust-gateway-final
mkdir -p gateway/bin
cp ../_archive-rust-gateway/agyhub-macos-arm64 gateway/bin/agyhub
chmod 755 gateway/bin/agyhub
shasum -a 256 gateway/bin/agyhub   # 应为 54008e03...
node scripts/install.mjs
```
