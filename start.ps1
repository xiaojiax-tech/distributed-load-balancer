<#
.SYNOPSIS
  一键启动 3 台测试后端 + 负载均衡器（Windows / PowerShell）。

.DESCRIPTION
  每台后端和 LB 各自打开一个独立窗口，方便观察日志、单独 Ctrl+C。
  启动前会检查 node_modules 和端口占用，启动后自动探测 LB 是否就绪。

.PARAMETER Count
  后端数量，默认 3，端口从 BasePort 开始。

.PARAMETER BasePort
  第一台后端的端口，默认 3101。

.PARAMETER DelayMs
  后端的模拟延迟（毫秒），默认 0。设成 50 更容易看出延迟曲线变化。

.PARAMETER LbPort
  LB 代理端口，默认 8080。

.PARAMETER AdminPort
  控制台 / 管理 API 端口，默认 8081。

.PARAMETER NoWait
  启动完成后不等待回车（适合在已有终端里执行）。

.PARAMETER ReadyTimeoutSec
  等待 LB 就绪的最长秒数，默认 45。首次冷启动（杀毒扫描、npm 缓存未预热）可能偏慢。

.EXAMPLE
  .\start.ps1

.EXAMPLE
  .\start.ps1 -DelayMs 50 -Count 4 -BasePort 3201 -LbPort 8180 -AdminPort 8181

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\start.ps1 -NoWait
#>
[CmdletBinding()]
param(
  [int]$Count = 3,
  [int]$BasePort = 3101,
  [int]$DelayMs = 0,
  [int]$LbPort = 8080,
  [int]$AdminPort = 8081,
  [int]$ReadyTimeoutSec = 45,
  [switch]$NoWait
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

function Write-Step {
  param([string]$Message, [string]$Color = 'Cyan')
  Write-Host $Message -ForegroundColor $Color
}

function Test-PortBusy {
  param([int]$Port)
  $hit = netstat -ano -p tcp | Select-String -Pattern ":$Port\s+.*LISTENING"
  return [bool]$hit
}

# 用 TCP 连接判断是否已监听：比 Invoke-WebRequest 快，也不受代理 / DNS 影响。
function Test-TcpPort {
  param(
    [string]$TargetHost = '127.0.0.1',
    [int]$Port,
    [int]$TimeoutMs = 1000
  )
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $task = $client.ConnectAsync($TargetHost, $Port)
    if (-not $task.Wait($TimeoutMs)) { return $false }
    return $client.Connected
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

# ---------------- 前置检查 ----------------
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Step '未找到 node，请先安装 Node.js 20+' 'Red'
  exit 1
}

if (-not (Test-Path (Join-Path $root 'node_modules'))) {
  Write-Step '未找到 node_modules，请先在项目目录执行：npm install' 'Red'
  exit 1
}

$busy = @()
for ($i = 0; $i -lt $Count; $i++) {
  $port = $BasePort + $i
  if (Test-PortBusy $port) { $busy += $port }
}
foreach ($port in @($LbPort, $AdminPort)) {
  if (Test-PortBusy $port) { $busy += $port }
}

if ($busy.Count -gt 0) {
  Write-Step ('端口已被占用：' + ($busy -join ', ')) 'Red'
  Write-Step '请先关闭占用进程，或换一组端口：.\start.ps1 -BasePort 3201 -LbPort 8180 -AdminPort 8181' 'Yellow'
  exit 1
}

# ---------------- 启动后端 ----------------
$launched = @()
Write-Step "正在启动 $Count 台后端服务器..." 'Green'
for ($i = 0; $i -lt $Count; $i++) {
  $port = $BasePort + $i
  $name = "backend-$($i + 1)"
  $cmd = "`$env:PORT=$port; `$env:BACKEND_ID='$name'; `$env:SIMULATED_DELAY_MS=$DelayMs; npm run start:backend"
  $proc = Start-Process -FilePath 'powershell.exe' `
    -ArgumentList "-NoExit -Command `"$cmd`"" `
    -WorkingDirectory $root -PassThru
  $launched += [pscustomobject]@{ name = $name; kind = 'backend'; port = $port; pid = $proc.Id }
  Write-Host "  $name -> http://localhost:$port（模拟延迟 ${DelayMs}ms）" -ForegroundColor DarkGray
}

Start-Sleep -Seconds 3

# ---------------- 启动 LB ----------------
Write-Step '正在启动负载均衡器 LB...' 'Cyan'

# 后端列表跟随 Count / BasePort，避免 LB 默认配置与实际端口对不上。
$backends = @()
for ($i = 0; $i -lt $Count; $i++) {
  $url = "http://localhost:$($BasePort + $i)"
  if ($i -eq 0) { $url = "$url#3" } # 第一台权重 3，方便演示 Weighted
  $backends += $url
}
$backendList = $backends -join ','

$lbCmd = "`$env:LB_PORT=$LbPort; `$env:ADMIN_PORT=$AdminPort; `$env:BACKENDS='$backendList'; npm run start:lb"
$lbProc = Start-Process -FilePath 'powershell.exe' `
  -ArgumentList "-NoExit -Command `"$lbCmd`"" `
  -WorkingDirectory $root -PassThru
$launched += [pscustomobject]@{ name = 'lb'; kind = 'lb'; port = $LbPort; pid = $lbProc.Id }

# ---------------- 记录窗口 PID，供 stop.ps1 精确关闭 ----------------
# 只记录窗口进程；关闭窗口 / 手工结束后 stop.ps1 会按“PID 存在 + 命令行匹配”跳过失效项。
$runDir = Join-Path $root '.run'
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
[pscustomobject]@{
  startedAt   = (Get-Date).ToString('o')
  projectRoot = $root
  ports       = [pscustomobject]@{ lb = $LbPort; admin = $AdminPort; base = $BasePort; count = $Count }
  windows     = $launched
} | ConvertTo-Json -Depth 5 | Set-Content -Path (Join-Path $runDir 'pids.json') -Encoding UTF8

# ---------------- 等待就绪 ----------------
Write-Step '等待服务就绪...' 'DarkGray'
$ready = $false
for ($i = 0; $i -lt ($ReadyTimeoutSec * 2); $i++) {
  if ((Test-TcpPort -Port $LbPort) -and (Test-TcpPort -Port $AdminPort)) { $ready = $true; break }
  if ($i -gt 0 -and $i % 4 -eq 0) { Write-Host '.' -NoNewline -ForegroundColor DarkGray }
  Start-Sleep -Milliseconds 500
}
Write-Host ''

if ($ready) {
  Write-Step '全部启动完成！' 'Yellow'
} else {
  Write-Step "LB 未在 $ReadyTimeoutSec 秒内就绪，请查看 LB 窗口的日志。" 'Red'
}

Write-Step "控制台地址: http://localhost:$AdminPort/" 'Yellow'
Write-Step "代理入口:   http://localhost:$LbPort/" 'Yellow'
Write-Step "健康检查:   http://localhost:$LbPort/health" 'Yellow'
Write-Host ''
Write-Step '每个窗口都可以单独 Ctrl+C 停止；关闭窗口即退出对应服务。' 'DarkGray'

if (-not $NoWait) {
  Write-Host ''
  [void](Read-Host '按回车关闭本窗口')
}
