<#
.SYNOPSIS
  一键停止由 start.ps1 启动的测试后端与负载均衡器（Windows / PowerShell）。

.DESCRIPTION
  优先读取 start.ps1 写下的 .run/pids.json，按窗口 PID 关闭（taskkill /T 会连子进程一起结束）。
  状态文件不存在时（例如手工 npm run start:lb），回退到端口扫描：
  只结束“命令行包含本项目路径、且确实是 src/lb.ts 或 backend-server.ts”的 node 进程。
  端口被其它程序占用时只提示，不会误杀。

.PARAMETER Count
  后端数量，默认 3，需与 start.ps1 保持一致。

.PARAMETER BasePort
  第一台后端的端口，默认 3101。

.PARAMETER LbPort
  LB 代理端口，默认 8080。

.PARAMETER AdminPort
  控制台 / 管理 API 端口，默认 8081。

.PARAMETER KeepWindows
  只结束服务进程，保留 PowerShell 窗口（窗口里会显示 npm 退出信息）。

.PARAMETER Force
  端口被非本项目进程占用时也尝试结束（默认只提示）。

.EXAMPLE
  .\stop.ps1

.EXAMPLE
  .\stop.ps1 -Count 4 -BasePort 3201 -LbPort 8180 -AdminPort 8181

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\stop.ps1 -KeepWindows
#>
[CmdletBinding()]
param(
  [int]$Count = 3,
  [int]$BasePort = 3101,
  [int]$LbPort = 8080,
  [int]$AdminPort = 8081,
  [switch]$KeepWindows,
  [switch]$Force
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

function Write-Step {
  param([string]$Message, [string]$Color = 'Cyan')
  Write-Host $Message -ForegroundColor $Color
}

function Test-TcpPort {
  param(
    [string]$TargetHost = '127.0.0.1',
    [int]$Port,
    [int]$TimeoutMs = 500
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

function Get-ProcInfo {
  param([int]$ProcessId)
  return Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
}

# 只认本项目启动的服务入口，避免误伤同机器上的其它 node 程序。
function Test-ServiceCommandLine {
  param([string]$CommandLine)
  if (-not $CommandLine) { return $false }
  return ($CommandLine -match 'src[\\/]lb\.ts') -or ($CommandLine -match 'backend-server\.ts')
}

function Test-InThisProject {
  param([string]$CommandLine)
  if (-not $CommandLine) { return $false }
  return $CommandLine.IndexOf($root, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
}

function Get-PortOwner {
  param([int]$Port)
  $line = netstat -ano -p tcp |
    Select-String -Pattern ":$Port\s+\S+\s+.*LISTENING" |
    Select-Object -First 1
  if (-not $line) { return $null }
  $fields = ($line.Line.Trim() -split '\s+')
  $ownerId = $fields[$fields.Count - 1]
  if ($ownerId -notmatch '^\d+$') { return $null }
  return [int]$ownerId
}

function Get-ChildProcessIds {
  param([int]$ParentId)
  $all = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
  $result = New-Object System.Collections.Generic.List[int]
  $queue = New-Object System.Collections.Generic.Queue[int]
  $queue.Enqueue($ParentId)
  while ($queue.Count -gt 0) {
    $current = $queue.Dequeue()
    foreach ($proc in $all) {
      # 沿整棵子树下探（npm 中间会经过 cmd.exe），只把 node 进程记为要结束的目标。
      if ($proc.ParentProcessId -eq $current) {
        $queue.Enqueue([int]$proc.ProcessId)
        if ($proc.Name -eq 'node.exe') { $result.Add([int]$proc.ProcessId) }
      }
    }
  }
  return $result
}

$ports = @()
for ($i = 0; $i -lt $Count; $i++) { $ports += ($BasePort + $i) }
$ports += $LbPort
$ports += $AdminPort
$ports = $ports | Select-Object -Unique

$running = @($ports | Where-Object { Test-TcpPort -Port $_ })
if ($running.Count -eq 0) {
  Write-Step '没有发现本项目运行中的服务（端口均已释放）。' 'DarkGray'
  $staleState = Join-Path $root '.run/pids.json'
  if (Test-Path $staleState) { Remove-Item $staleState -Force -ErrorAction SilentlyContinue }
  exit 0
}

Write-Step '正在停止服务...' 'Cyan'

$killed = New-Object System.Collections.Generic.List[object]
$skipped = New-Object System.Collections.Generic.List[object]
$handled = New-Object System.Collections.Generic.List[int]

# ---------------- 1) 按 start.ps1 记录的状态文件关闭 ----------------
$stateFile = Join-Path $root '.run/pids.json'
if (Test-Path $stateFile) {
  try {
    $state = Get-Content -Raw -Encoding UTF8 $stateFile | ConvertFrom-Json
  } catch {
    Write-Step '  .run/pids.json 解析失败，改为按端口扫描。' 'Yellow'
    $state = $null
  }

  if ($state -and $state.windows) {
    foreach ($win in @($state.windows)) {
      $winId = 0
      if (-not [int]::TryParse([string]$win.pid, [ref]$winId)) { continue }
      if ($handled.Contains($winId)) { continue }

      $info = Get-ProcInfo -ProcessId $winId
      if (-not $info) { continue }

      # 双重校验：进程还在 + 命令行确实是本项目的服务，防止 PID 被系统复用后误杀。
      $looksOurs = $info.CommandLine -and (
        ($info.CommandLine -match 'npm(\.cmd)?\s+run\s+start:(lb|backend)') -or
        (Test-ServiceCommandLine $info.CommandLine)
      )
      if (-not $looksOurs) {
        $skipped.Add([pscustomobject]@{ name = $win.name; port = $win.port; pid = $winId; reason = '命令行不匹配，疑似 PID 复用' })
        continue
      }

      if ($KeepWindows) {
        $children = Get-ChildProcessIds -ParentId $winId
        foreach ($childId in $children) {
          Stop-Process -Id $childId -Force -ErrorAction SilentlyContinue
          $handled.Add($childId)
        }
        if ($children.Count -eq 0) {
          $skipped.Add([pscustomobject]@{ name = $win.name; port = $win.port; pid = $winId; reason = '未找到子进程' })
        }
      } else {
        taskkill /PID $winId /T /F 2>&1 | Out-Null
      }
      $handled.Add($winId)
      $killed.Add([pscustomobject]@{ name = $win.name; port = $win.port; pid = $winId; how = $(if ($KeepWindows) { '子进程' } else { '窗口' }) })
    }
  }
} else {
  Write-Step '  未找到 .run/pids.json，按端口扫描（手工启动的场景）。' 'DarkGray'
}

Start-Sleep -Milliseconds 800

# ---------------- 2) 端口回退：处理残留 / 手工启动的进程 ----------------
foreach ($port in $running) {
  if (-not (Test-TcpPort -Port $port)) { continue }

  $ownerId = Get-PortOwner -Port $port
  if (-not $ownerId) {
    $skipped.Add([pscustomobject]@{ name = "-"; port = $port; pid = 0; reason = '无法定位占用进程' })
    continue
  }
  if ($handled.Contains($ownerId)) { continue }

  $info = Get-ProcInfo -ProcessId $ownerId
  if (-not $info) {
    $skipped.Add([pscustomobject]@{ name = "-"; port = $port; pid = $ownerId; reason = '进程已退出' })
    continue
  }

  $isNode = $info.Name -eq 'node.exe'
  $isOurs = Test-InThisProject $info.CommandLine
  $isService = Test-ServiceCommandLine $info.CommandLine

  if ($isNode -and $isOurs -and $isService) {
    taskkill /PID $ownerId /T /F 2>&1 | Out-Null
    $handled.Add($ownerId)
    $killed.Add([pscustomobject]@{ name = 'node'; port = $port; pid = $ownerId; how = '端口' })
  } elseif ($Force) {
    taskkill /PID $ownerId /T /F 2>&1 | Out-Null
    $handled.Add($ownerId)
    $killed.Add([pscustomobject]@{ name = $info.Name; port = $port; pid = $ownerId; how = '-Force' })
  } else {
    $skipped.Add([pscustomobject]@{ name = $info.Name; port = $port; pid = $ownerId; reason = '不是本项目进程，已跳过' })
  }
}

Start-Sleep -Seconds 1

# ---------------- 3) 结果汇总 ----------------
$left = @($ports | Where-Object { Test-TcpPort -Port $_ })

Write-Host ''
if ($killed.Count -gt 0) {
  Write-Step '已结束：' 'Green'
  $killed | ForEach-Object {
    Write-Host ("  {0,-12} 端口 {1,-5} PID {2,-7} 方式 {3}" -f $_.name, $_.port, $_.pid, $_.how) -ForegroundColor DarkGray
  }
}
if ($skipped.Count -gt 0) {
  Write-Step '已跳过：' 'Yellow'
  $skipped | ForEach-Object {
    Write-Host ("  {0,-12} 端口 {1,-5} PID {2,-7} {3}" -f $_.name, $_.port, $_.pid, $_.reason) -ForegroundColor DarkGray
  }
}

Write-Host ''
if ($left.Count -eq 0) {
  Write-Step '全部服务已停止，端口已释放。' 'Yellow'
  if (Test-Path $stateFile) { Remove-Item $stateFile -Force -ErrorAction SilentlyContinue }
  exit 0
} else {
  Write-Step ('仍有端口被占用：' + ($left -join ', ')) 'Red'
  Write-Step '如果是本项目进程但未被识别，可加 -Force 强制结束。' 'Yellow'
  exit 1
}
