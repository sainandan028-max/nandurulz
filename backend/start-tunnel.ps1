$ErrorActionPreference = 'Continue'
$BackendDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $BackendDir

$pidFile = Join-Path $BackendDir '.tunnel-daemon.pid'
$logFile = Join-Path $BackendDir '.tunnel-daemon.log'
$sshOut = Join-Path $BackendDir '.tunnel-out.log'
$sshErr = Join-Path $BackendDir '.tunnel-err.log'
$activeUrlFile = Join-Path $BackendDir '.tunnel-active-url'

# Load optional .env values early so single-instance checks know $renderUrl
$envFile = Join-Path $BackendDir '.env'
$uploadSecret = $env:UPLOAD_SECRET
$renderUrl = if ($env:RENDER_BRIDGE_URL) { $env:RENDER_BRIDGE_URL.TrimEnd('/') } else { 'https://nandurulz.onrender.com' }

if (Test-Path $envFile) {
  Get-Content $envFile | ForEach-Object {
    if ($_ -match '^\s*([^#][^=]+)=(.*)$') {
      $k = $Matches[1].Trim()
      $v = $Matches[2].Trim()
      if ($k -eq 'UPLOAD_SECRET' -and -not $uploadSecret) { $uploadSecret = $v }
      if ($k -eq 'RENDER_BRIDGE_URL' -and $v) { $renderUrl = $v.TrimEnd('/') }
    }
  }
}

function Copy-TunnelUrlToClipboard([string]$url) {
  if (-not $url) { return }
  try {
    Set-Clipboard -Value $url
  } catch {
    try {
      $p = Start-Process -FilePath "cmd.exe" -ArgumentList "/c <nul set /p `"$url`" | clip" -WindowStyle Hidden -PassThru
      $null = $p.WaitForExit(3000)
    } catch {}
  }
}

function Get-ExistingTunnelUrl() {
  if (Test-Path $activeUrlFile) {
    $u = (Get-Content $activeUrlFile -Raw -ErrorAction SilentlyContinue)
    if ($u) {
      $u = $u.Trim()
      if ($u -match '^https://[a-zA-Z0-9.-]+\.lhr\.life$') { return $u }
    }
  }
  try {
    $h = Invoke-RestMethod -Uri "$renderUrl/health" -TimeoutSec 5
    if ($h -and $h.laptopTunnelUrl) { return ($h.laptopTunnelUrl).Trim() }
  } catch {}
  foreach ($f in @($sshOut, $sshErr)) {
    if (Test-Path $f) {
      $raw = Get-Content $f -Raw -ErrorAction SilentlyContinue
      $all = [regex]::Matches($raw, 'https://[a-zA-Z0-9.-]+\.lhr\.life')
      if ($all.Count -gt 0) {
        return $all[$all.Count - 1].Value
      }
    }
  }
  return $null
}

# Single-instance guard: Mutex + active localhost.run SSH check so existing downloads are never disturbed
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\NanduRulzUploadBridgeDaemon", [ref]$createdNew)
$existingSsh = Get-CimInstance Win32_Process -Filter "Name = 'ssh.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'localhost\.run' -and $_.CommandLine -match '8787' } |
  Select-Object -First 1

if ((-not $createdNew) -or $existingSsh) {
  $existingUrl = Get-ExistingTunnelUrl
  if ($existingUrl) {
    Set-Content -Path $activeUrlFile -Value $existingUrl -NoNewline -ErrorAction SilentlyContinue
    Copy-TunnelUrlToClipboard $existingUrl
    Write-Host "NanduRulz Upload Bridge is already running. Copied to clipboard: $existingUrl"
  } else {
    Write-Host "NanduRulz Upload Bridge is already running."
  }
  if ($createdNew -and $mutex) {
    try { $mutex.ReleaseMutex() | Out-Null; $mutex.Dispose() } catch {}
  }
  exit 0
}
Set-Content -Path $pidFile -Value $PID
Remove-Item $activeUrlFile -ErrorAction SilentlyContinue

function Write-Log([string]$msg) {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg"
  Add-Content -Path $logFile -Value $line -ErrorAction SilentlyContinue
}

# Keep daemon log small
if ((Test-Path $logFile) -and (Get-Item $logFile).Length -gt 524288) {
  Clear-Content $logFile -ErrorAction SilentlyContinue
}

$sshCmd = Get-Command ssh -ErrorAction SilentlyContinue
if (-not $sshCmd) {
  Write-Log "ERROR: ssh.exe not found."
  exit 1
}

if (-not (Test-Path (Join-Path $BackendDir 'node_modules'))) {
  Write-Log "Installing backend dependencies..."
  npm install | Out-Null
}

function Register-TunnelWithRender([string]$tunnelUrl) {
  for ($attempt = 1; $attempt -le 2; $attempt++) {
    try {
      $headers = @{ 'Content-Type' = 'application/json' }
      if ($uploadSecret) { $headers['x-upload-secret'] = $uploadSecret }
      $body = (@{ url = $tunnelUrl } | ConvertTo-Json -Compress)
      Invoke-RestMethod -Uri "$renderUrl/api/tunnel/register" -Method Post -Headers $headers -Body $body -TimeoutSec 35 | Out-Null
      return $true
    } catch {
      Start-Sleep -Seconds 3
    }
  }
  return $false
}

function Unregister-TunnelFromRender() {
  try {
    $headers = @{}
    if ($uploadSecret) { $headers['x-upload-secret'] = $uploadSecret }
    Invoke-RestMethod -Uri "$renderUrl/api/tunnel/register" -Method Delete -Headers $headers -TimeoutSec 5 | Out-Null
  } catch {}
}

function Ensure-LocalBridgeRunning($currentProc) {
  if ($currentProc -and -not $currentProc.HasExited) {
    return $currentProc
  }
  # Check if port 8787 is already healthy from an earlier instance
  try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:8787/health" -TimeoutSec 2
    if ($h.ok) { return $currentProc }
  } catch {}

  $proc = Start-Process -FilePath "node" -ArgumentList "server.js" -WorkingDirectory $BackendDir -WindowStyle Hidden -PassThru
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $res = Invoke-RestMethod -Uri "http://127.0.0.1:8787/health" -TimeoutSec 2
      if ($res.ok) {
        Write-Log "Local Node bridge healthy (PID $($proc.Id))."
        return $proc
      }
    } catch {}
  }
  return $proc
}

$serverProc = $null
$sshProc = $null
$tunnelUrl = $null

try {
  Write-Log "Daemon started (PID $PID)."
  while ($true) {
    $serverProc = Ensure-LocalBridgeRunning $serverProc

    Remove-Item $sshOut, $sshErr -ErrorAction SilentlyContinue
    $tunnelUrl = $null

    $sshProc = Start-Process -FilePath $sshCmd.Source `
      -ArgumentList "-T -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL -o ExitOnForwardFailure=yes -o ServerAliveInterval=25 -o ServerAliveCountMax=3 -R 80:127.0.0.1:8787 nokey@localhost.run" `
      -RedirectStandardOutput $sshOut `
      -RedirectStandardError $sshErr `
      -WindowStyle Hidden -PassThru

    for ($i = 0; $i -lt 40; $i++) {
      Start-Sleep -Milliseconds 500
      if ($sshProc.HasExited) { break }
      $combined = ""
      if (Test-Path $sshOut) { $combined += (Get-Content $sshOut -Raw -ErrorAction SilentlyContinue) }
      if (Test-Path $sshErr) { $combined += "`n" + (Get-Content $sshErr -Raw -ErrorAction SilentlyContinue) }
      if ($combined -match '(https://[a-zA-Z0-9.-]+\.lhr\.life)') {
        $tunnelUrl = $Matches[1]
        break
      }
    }

    if (-not $tunnelUrl) {
      Write-Log "Tunnel connect failed; retrying in 10s..."
      if ($sshProc -and -not $sshProc.HasExited) { Stop-Process -Id $sshProc.Id -Force -ErrorAction SilentlyContinue }
      Start-Sleep -Seconds 10
      continue
    }

    Write-Log "Tunnel active: $tunnelUrl"
    Set-Content -Path $activeUrlFile -Value $tunnelUrl -NoNewline -ErrorAction SilentlyContinue
    Copy-TunnelUrlToClipboard $tunnelUrl
    Write-Host "NanduRulz Local Tunnel active (copied to clipboard): $tunnelUrl"
    $null = Register-TunnelWithRender $tunnelUrl
    $lastHeartbeat = [DateTime]::UtcNow
    $consecutiveHealthFails = 0

    while (-not $sshProc.HasExited) {
      Start-Sleep -Seconds 5
      $serverProc = Ensure-LocalBridgeRunning $serverProc
      if (([DateTime]::UtcNow - $lastHeartbeat).TotalSeconds -ge 60) {
        try {
          $th = Invoke-RestMethod -Uri "$tunnelUrl/health" -TimeoutSec 6
          if ($th.ok) {
            $consecutiveHealthFails = 0
            if (Register-TunnelWithRender $tunnelUrl) {
              $lastHeartbeat = [DateTime]::UtcNow
            }
          } else {
            $consecutiveHealthFails++
          }
        } catch {
          $consecutiveHealthFails++
        }
        if ($consecutiveHealthFails -ge 2) {
          Write-Log "Tunnel public health failed twice (502/unreachable); reconnecting..."
          if (-not $sshProc.HasExited) { Stop-Process -Id $sshProc.Id -Force -ErrorAction SilentlyContinue }
          break
        }
      }
    }

    Write-Log "Tunnel disconnected; reconnecting in 5s..."
    Remove-Item $activeUrlFile -ErrorAction SilentlyContinue
    Unregister-TunnelFromRender
    Start-Sleep -Seconds 5
  }
} finally {
  if ($tunnelUrl) { Unregister-TunnelFromRender }
  if ($sshProc -and -not $sshProc.HasExited) { Stop-Process -Id $sshProc.Id -Force -ErrorAction SilentlyContinue }
  if ($serverProc -and -not $serverProc.HasExited) { Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue }
  Remove-Item $sshOut, $sshErr, $pidFile, $activeUrlFile -ErrorAction SilentlyContinue
  try { $mutex.ReleaseMutex() | Out-Null; $mutex.Dispose() } catch {}
}
