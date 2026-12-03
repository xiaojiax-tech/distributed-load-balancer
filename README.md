# Distributed Load Balancer with Health Checks

用 TypeScript + Fastify + http-proxy 实现的分布式负载均衡器，带主动健康检查、会话粘性、Redis 多实例同步和实时控制台。

## 功能

- **三种负载算法**：Round-Robin / Least-Connections / Smooth Weighted Round-Robin（可运行时切换）
- **主动健康检查**：定时探测 `/health`，连续失败 N 次自动摘除，连续成功 M 次自动恢复
- **故障转移**：转发失败立即标记该后端不健康，幂等请求自动重试到下一台
- **会话粘性（可开关）**：HMAC 签名的 Cookie，同一客户端尽量落到同一后端
- **分布式**：多个 LB 实例通过 Redis Pub/Sub 同步后端列表、健康状态和权重
- **管理 API + 控制台**：实时 QPS/延迟曲线、后端增删改权重、算法切换、粘性开关、请求日志、一键造流量，支持中英文切换
- **可观测**：QPS、平均延迟、P95/P99、错误率、每后端请求数/错误数

## 架构

```
         客户端 / 压测工具
               │
       ┌───────┴────────┐
       ▼                ▼
     LB-1             LB-2         代理 :8080 / :8090，管理端 :8081 / :8082
       │                │
       └───── Redis ────┘         共享后端列表 + 健康状态 + Pub/Sub
               │
   ┌───────────┼───────────┬───────────┐
   ▼           ▼           ▼           ▼
backend-1   backend-2   backend-3   backend-4
 (weight 3)   (1)         (1)         (1)
```

## 快速开始

### 方式一：Docker（推荐，含 Redis 与双 LB）

```bash
docker compose up --build
```

- 代理入口：http://localhost:8080 （LB-1）、http://localhost:8090 （LB-2）
- 控制台：http://localhost:8081/ （LB-1）、http://localhost:8082/ （LB-2）
- 后端：容器内统一 3001，宿主机映射到 http://localhost:3101 … 3104

### 方式二：本地运行，纯内存（不需要 Redis）

```bash
npm install

# 一条命令起 3 个后端（3101 / 3102 / 3103）
npm run dev:backends

# 另开一个终端启动 LB
npm run dev:lb
```

想手动分开起也可以：

```bash
PORT=3101 BACKEND_ID=backend-1 npm run start:backend
PORT=3102 BACKEND_ID=backend-2 npm run start:backend
PORT=3103 BACKEND_ID=backend-3 npm run start:backend
```

Windows PowerShell 写法：

```powershell
$env:PORT=3102; $env:BACKEND_ID="backend-2"; npm run start:backend
```

> 后端端口从 **3101 起**，整段避开 3000/3001 这类常被其它开发服务占用的端口。

### 方式三：Windows 一键启动（3 后端 + LB，各一个窗口）

```powershell
powershell -ExecutionPolicy Bypass -File .\start.ps1
```

或者：

```bash
npm run start:all
```

脚本会打开 4 个独立窗口（3 台后端 + LB），自动等待就绪后打印地址。常用参数：

```powershell
.\start.ps1 -DelayMs 50                    # 后端模拟 50ms 延迟
.\start.ps1 -Count 4 -BasePort 3201        # 4 台后端，端口从 3201 起
.\start.ps1 -LbPort 8180 -AdminPort 8181   # 换 LB 端口
.\start.ps1 -NoWait                        # 启动后不等待回车
```

启动前会检查 `node_modules` 和端口占用；端口冲突时直接给出提示，不会启动到一半失败。

停止服务（关闭 4 个窗口并释放端口）：

```powershell
npm run stop:all
# 或
powershell -ExecutionPolicy Bypass -File .\stop.ps1
```

`stop.ps1` 优先按 `.run/pids.json` 里记录的窗口 PID 关闭；手工启动（没经过 `start.ps1`）时回退到端口扫描，只结束命令行确实是本项目 `src/lb.ts` / `backend-server.ts` 的进程，其它程序占用同端口时只提示、不误杀。参数与 `start.ps1` 对齐：

```powershell
.\stop.ps1 -Count 4 -BasePort 3201         # 与启动参数保持一致
.\stop.ps1 -KeepWindows                    # 只停服务，保留窗口看日志
.\stop.ps1 -Force                          # 端口被其它进程占用时也强制结束
```

### 方式四：本地运行 + Redis

```bash
docker run -d --name lb-redis -p 6379:6379 redis:7-alpine
# 复制 .env.example 为 .env，取消 REDIS_URL 那一行的注释
npm run dev:lb
```

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LB_ID` | `lb-1` | 实例标识，显示在控制台 |
| `LB_PORT` | `8080` | 代理监听端口 |
| `ADMIN_PORT` | `8081` | 管理 API + 控制台端口 |
| `ALGORITHM` | `round-robin` | `round-robin` / `least-connections` / `weighted` |
| `STICKY` | `false` | 启动时是否开启会话粘性 |
| `SESSION_SECRET` | `dev-secret-change-me` | Cookie 签名密钥，多实例必须一致 |
| `STICKY_TTL_MS` | `600000` | 粘性 Cookie 有效期 |
| `REDIS_URL` | 未设置 | **可选**，不配置则纯内存运行 |
| `BACKENDS` | `http://localhost:3101#3,...` | 后端列表，见下方权重语法 |
| `HEALTH_PATH` | `/health` | 健康检查路径 |
| `HEALTH_INTERVAL_MS` | `2000` | 探测间隔 |
| `HEALTH_TIMEOUT_MS` | `1000` | 单次探测超时 |
| `HEALTH_FAILURE_THRESHOLD` | `3` | 连续失败多少次摘除 |
| `HEALTH_SUCCESS_THRESHOLD` | `2` | 连续成功多少次恢复 |
| `HEALTH_JITTER_MS` | `200` | 每台后端探测前的随机等待上限 |
| `PROXY_TIMEOUT_MS` | `10000` | 转发超时 |
| `PROXY_MAX_SOCKETS` | `256` | 复用到后端的 keep-alive 连接上限 |
| `MAX_RETRIES` | `1` | 幂等请求的失败重试次数 |
| `REQUEST_LOG_SIZE` | `100` | 控制台保留的请求日志条数 |

### 后端权重语法

`BACKENDS` 用逗号分隔，每项是 `http://host:port`，可以用 `#weight` 指定权重：

```env
BACKENDS=http://localhost:3101#3,http://localhost:3102,http://localhost:3103
```

上面这组配置在 `weighted` 算法下，3101 大约会拿到 3/5 的流量。运行时也可以直接在控制台表格里改权重。

## 控制台

打开 `http://localhost:8081/`：

- **顶部指标**：QPS、平均延迟、P95、P99、活跃连接、总请求、错误率（>5% 变黄，>20% 变红）
- **低样本保护**：延迟样本少于 50 个时 P95/P99 显示 `-`（样本不足，暂不统计），避免 1 个慢请求就把分位数顶到 1000ms
- **曲线**：QPS 与延迟的实时走势（客户端保留最近 60 个采样点）；QPS 轴强制整数刻度，单点极值超过正常值 5 倍时截断 Y 轴并标注“超出上限”
- **后端表格**：健康状态、权重（可直接改）、活跃连接、累计请求/错误、最近探测时间、移除；健康状态翻转时整行闪烁
- **控制面板**：切换算法、开关会话粘性、一键发 10/50/100 个真实请求
- **最近请求**：时间、方法、路径、命中的后端（按后端固定配色）、状态码、耗时
- **中英文切换**：页头右上角 `中文 / EN` 按钮，切换后静态文案、表头、按钮、图表标注、提示语全部跟随；选择存在 `localStorage`，刷新后保持
- 每秒只发 **1 个** `GET /admin/dashboard` 请求拿全量数据，取代早期的 4 个并行请求

## 管理 API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/admin/stats` | QPS、平均延迟、P95/P99（样本 <50 时为 `null`）、请求数、错误数、错误率 |
| GET | `/admin/dashboard?logs=40` | 控制台专用聚合接口：一次返回 stats + backends + config + logs |
| GET | `/admin/logs?limit=50&since=<seq>` | 最近的请求日志；带 `since` 时只返回更新的条目 |
| GET | `/admin/backends` | 后端列表及健康状态 |
| POST | `/admin/backends` | 新增后端 `{ "url": "...", "weight": 2 }` |
| PATCH | `/admin/backends/:id` | 修改权重 `{ "weight": 3 }` |
| DELETE | `/admin/backends/:id` | 移除后端 |
| GET | `/admin/algorithm` | 查看当前算法 |
| POST | `/admin/algorithm` | 切换算法 `{ "algorithm": "weighted" }` |
| GET | `/admin/sticky` | 查看粘性开关 |
| POST | `/admin/sticky` | 开关粘性 `{ "sticky": true }` |
| GET | `/admin/config` | 实例信息（端口、模式、后端数量等） |
| POST | `/admin/test` | 从代理端口发真实请求 `{ "count": 20 }` |

## 演示脚本

```bash
# 1. 轮询
for i in $(seq 1 8); do curl -s http://localhost:8080/; echo; done

# 2. 切换算法（也可以点控制台按钮）
curl -X POST http://localhost:8081/admin/algorithm \
  -H 'content-type: application/json' \
  -d '{"algorithm":"weighted"}'

# 3. 故障注入：停掉 backend-2，观察控制台变红并停止接收流量
docker compose stop backend-2

# 4. 恢复
docker compose start backend-2

# 5. 会话粘性
curl -X POST http://localhost:8081/admin/sticky \
  -H 'content-type: application/json' \
  -d '{"sticky":true}'
curl -c cookies.txt http://localhost:8080/
for i in $(seq 1 5); do curl -b cookies.txt http://localhost:8080/; echo; done

# 6. 单台后端故障（验证重试）
curl -s http://localhost:8080/fail
```

## 性能

### 实测对比

同一台机器（Windows / Node 24 / 本机回环），后端 `SIMULATED_DELAY_MS=0`，20000 个请求、100 并发：

| 指标 | 优化前 | 优化后 | 变化 |
|---|---|---|---|
| QPS | 917.3 | **4108.0** | **4.5×** |
| 平均延迟 | 108.86 ms | **24.30 ms** | −78% |
| P50 | 107.14 ms | 23.95 ms | −78% |
| P95 | 137.63 ms | **29.47 ms** | −79% |
| P99 | 152.18 ms | **33.04 ms** | −78% |
| 错误数 | 1 | 0 | — |
| 直连后端（参照） | 6704 QPS | 6965 QPS | 基本不变 |

> 优化后数据取连续 3 轮中的中位轮：3932 / 4108 / 4120 QPS，P99 分别为 36.10 / 33.04 / 35.04 ms。

### 改了什么

1. **后端连接复用（收益最大）**
   `http-proxy` 内部是 `outgoing.agent = options.agent || false`，agent 为 `false` 时**每个转发请求都新建一条 TCP 连接**并带上 `Connection: close`。现在显式传入 `http.Agent` / `https.Agent`（`keepAlive: true`，上限由 `PROXY_MAX_SOCKETS` 控制），连接数从"每请求一条"变成"固定连接池"。

2. **延迟统计换成固定桶直方图**
   原来用数组保存 2 万个样本，装满之后**每个请求**都要 `splice(0, 1)` 把 2 万个元素整体前移，是真正的 CPU 热点。现在插入 O(1)、P95 查询只遍历 1001 个桶，精度 ±1ms；并每分钟把计数衰减一半，让 P95 反映近期流量。

3. **健康列表缓存**
   `Registry.getHealthy()` 原来在每个请求上都会 `spread + filter` 生成两个临时数组，改为在增删后端 / 健康状态变化时失效重建。

4. **控制台聚合接口**
   原来每秒 4 个请求（stats / backends / logs / config），合并成 1 个 `GET /admin/dashboard`。

5. **Redis 写入批处理**
   同一轮健康检查产生的多条状态变化合并成一次 `pipeline`，并对同一后端的重复变化去重。

6. **优雅退出等在途请求**
   `SIGINT` 后先停止接收新连接、关掉空闲 keep-alive 连接，再等 `activeConnections` 归零（最多 5 秒）。实测：第 3.38 秒收到信号，在途的 5 秒慢请求仍然返回 200，第 7.30 秒进程退出。

7. **转发路径上的小热点清理**
   - 粘性关闭时完全不解析 `Cookie` 头，省掉每请求的 `split` + `decodeURIComponent`；
   - Request 日志改成固定长度环形数组，写入 O(1)，不再像 `unshift` 那样整体搬移；
   - 后端 URL 预解析一次并以对象形式传给 `http-proxy`，跳过它内部每请求一次的 legacy `url.parse`；
   - `changeOrigin` / `xfwd` / `proxyTimeout` 上提到 `createProxyServer()`，每次调用只合并 `{ target, agent }`。

8. **健康检查抖动**
   每台后端探测前随机等待 `0~HEALTH_JITTER_MS`（默认 200ms），避免一轮内同时打出去，也避免多实例长期同步。实测三台 `lastCheckedAt` 的差值从几毫秒变成 120ms 以上。

9. **连接计数监听收敛**
   每个请求只挂一次 `close` / `finish` 监听，重试时只切换当前后端，`decConn` 保证恰好执行一次。

## 压测

自带零依赖压测脚本，不需要装 `hey` / `wrk`：

```bash
node scripts/bench.mjs                          # 5000 请求 / 50 并发
node scripts/bench.mjs -n 20000 -c 100          # 更接近上面那组数据
node scripts/bench.mjs -u http://localhost:3101/  # 直连某台后端做对照
```

输出 QPS、平均延迟、P50/P95/P99 和状态码分布。

做算法对比时，先切换算法再跑：

```bash
curl -X POST http://localhost:8081/admin/algorithm \
  -H 'content-type: application/json' -d '{"algorithm":"weighted"}'
node scripts/bench.mjs -n 20000 -c 100
```

建议每组跑 3 次取中位数，把结果整理成对比表或柱状图写进报告。

## 目录结构

```
src/
  balancer/        负载算法（RR / LC / Weighted）与工厂
  health/          主动健康检查
  registry/        后端注册表 + Redis 同步
  session/         Cookie 解析与会话粘性签名
  metrics/         QPS / 延迟直方图 / 错误率 / 请求日志
  proxy/           基于 http-proxy 的代理服务（含 WebSocket、keep-alive 连接池）
  admin/           管理 REST API + 控制台静态页
  lb.ts            LB 入口（组装 + 优雅退出）
  backend-server.ts 用于测试的简易后端（支持 /fail、/slow、随机错误）
scripts/
  dev-backends.mjs 一键启动多个测试后端
  bench.mjs        零依赖压测脚本
dashboard/
  index.html       单文件控制台（无构建步骤）
start.ps1          Windows 一键启动（3 后端 + LB，各一个窗口）
stop.ps1           Windows 一键停止（按 PID 记录或端口扫描）
```

## 设计取舍

- **健康状态通过 Redis 同步**，两个 LB 实例视图最终一致；但每个 LB 仍各自执行探测，网络分区时可能出现短暂不一致。
- **`activeConnections` 是 per-LB 视角**，不是全局连接数；需要全局值时应改由 Redis 计数器维护。
- **粘性 Cookie 使用 HMAC 签名**防篡改，密钥在所有 LB 之间共享，因此跨实例粘性成立。
- **代理失败即摘除**：转发报错会立刻把后端标记为不健康，不等健康检查，牺牲一点准确性换取故障转移速度。
- **只对幂等请求重试**（GET/HEAD/OPTIONS），避免 POST 被重复执行。
- **延迟分位数用直方图近似**（1ms 一桶），换来 O(1) 写入；报告里的 P95 与 `hey` / `bench.mjs` 客户端数字会有几十毫秒差异，因为服务端不包含客户端排队时间。
- **分位数需要足够样本**：少于 50 个延迟样本时 P95/P99 返回 `null`，控制台显示 `-`。极端值不会再让曲线 Y 轴失真；样本足够后自动恢复为真实数值。
- 管理端没有鉴权，只适合内网演示；生产环境应加认证和限流。

## 常见问题

**`EADDRINUSE`**：端口被占用。改 `LB_PORT` / `ADMIN_PORT` / `PORT`，或结束占用进程。

**`.\start.ps1` 提示「禁止运行脚本」**：执行策略限制。用 `powershell -ExecutionPolicy Bypass -File .\start.ps1`，
或执行一次 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` 后直接用 `.\start.ps1`。

**`stop.ps1` 说端口仍被占用**：先看它输出的「已跳过」行。如果占用者不是本项目的 `src/lb.ts` / `backend-server.ts`
进程（例如别的开发服务），脚本不会误杀，需要你自己处理；确认要结束就加 `-Force`。
手工启动的服务没有 `.run/pids.json`，脚本会自动回退到端口扫描，同样会做进程校验。

**某台后端一直 DOWN，`lastError` 是 `HTTP 401` 或 `fetch failed`**：说明那个端口上有别的程序在监听。
Windows 上 `localhost` 可能先解析到 `::1`，如果别的服务正好占着 `::1:<端口>`，请求会打到它身上。
换一个空闲端口即可；确实需要保留该端口时，把该后端地址临时写成 `http://127.0.0.1:<端口>`。

**控制台显示「离线」**：管理端没起来，或访问的不是 `ADMIN_PORT`。

**`redis unavailable, running without sync`**：配置了 `REDIS_URL` 但 Redis 没起。LB 会自动降级为内存模式，不影响单实例使用。

**控制台 404**：`dashboard/index.html` 不存在，或 LB 的工作目录不是项目根目录（静态文件按 `process.cwd()` 查找）。
