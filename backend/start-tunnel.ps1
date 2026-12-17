$ErrorActionPreference = 'Stop'
$BackendDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $BackendDir

# Load optional .env values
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

$sshCmd = Get-Command ssh -ErrorAction SilentlyContinue
if (-not $sshCmd) {
  Write-Host "OpenSSH client (ssh.exe) was not found in PATH." -ForegroundColor Red
  exit 1
}

if (-not (Test-Path (Join-Path $BackendDir 'node_modules'))) {
  Write-Host "Installing backend dependencies..." -ForegroundColor Cyan
  npm install
}

function Register-TunnelWithRender([string]$tunnelUrl) {
  try {
    $headers = @{ 'Content-Type' = 'application/json' }
    if ($uploadSecret) { $headers['x-upload-secret'] = $uploadSecret }
    $body = (@{ url = $tunnelUrl } | ConvertTo-Json -Compress)
    Invoke-RestMethod -Uri "$renderUrl/api/tunnel/register" -Method Post -Headers $headers -Body $body -TimeoutSec 10 | Out-Null
    return $true
  } catch {
    return $false
  }
}

function Unregister-TunnelFromRender() {
  try {
    $headers = @{}
    if ($uploadSecret) { $headers['x-upload-secret'] = $uploadSecret }
    Invoke-RestMethod -Uri "$renderUrl/api/tunnel/register" -Method Delete -Headers $headers -TimeoutSec 5 | Out-Null
  } catch {
    # Ignore shutdown unregister errors
  }
}

Write-Host "Starting NanduRulz local upload bridge on http://127.0.0.1:8787 ..." -ForegroundColor Cyan
$serverProc = Start-Process -FilePath "node" -ArgumentList "server.js" -WorkingDirectory $BackendDir -NoNewWindow -PassThru

$sshOut = Join-Path $BackendDir '.tunnel-out.log'
$sshErr = Join-Path $BackendDir '.tunnel-err.log'
Remove-Item $sshOut, $sshErr -ErrorAction SilentlyContinue
$sshProc = $null
$tunnelUrl = $null

try {
  $ready = $false
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $res = Invoke-RestMethod -Uri "http://127.0.0.1:8787/health" -TimeoutSec 2
      if ($res.ok) {
        $ready = $true
        break
      }
    } catch {
      # Wait for Node to finish listening
    }
  }

  if (-not $ready) {
    throw "Upload bridge failed to start on port 8787."
  }

  Write-Host "Local upload bridge ready! Opening HTTPS tunnel..." -ForegroundColor Green

  $sshProc = Start-Process -FilePath $sshCmd.Source `
    -ArgumentList "-T -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -R 80:127.0.0.1:8787 nokey@localhost.run" `
    -RedirectStandardOutput $sshOut `
    -RedirectStandardError $sshErr `
    -NoNewWindow -PassThru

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
    Write-Host "Could not get tunnel URL. Output:" -ForegroundColor Red
    Get-Content $sshOut, $sshErr -ErrorAction SilentlyContinue
    throw "Tunnel failed to start."
  }

  # Verify tunnel end-to-end before announcing
  $verified = $false
  for ($j = 0; $j -lt 10; $j++) {
    try {
      $h = Invoke-RestMethod -Uri "$tunnelUrl/health" -TimeoutSec 5
      if ($h.ok) {
        $verified = $true
        break
      }
    } catch {
      Start-Sleep -Seconds 1
    }
  }

  if ($verified) {
    try { Set-Clipboard -Value $tunnelUrl } catch {}
    $registered = Register-TunnelWithRender $tunnelUrl
    Write-Host ""
    Write-Host "==========================================================" -ForegroundColor Green
    Write-Host " LAPTOP TUNNEL LIVE (COPIED TO CLIPBOARD):" -ForegroundColor Green
    Write-Host "   $tunnelUrl" -ForegroundColor Yellow
    if ($registered) {
      Write-Host " Auto-registered with Render — NanduRulz will use this laptop automatically!" -ForegroundColor Cyan
    } else {
      Write-Host " Render is waking up; heartbeat will auto-register shortly." -ForegroundColor Gray
    }
    Write-Host " Keep this window open while uploading. Press Ctrl+C to stop." -ForegroundColor Gray
    Write-Host "==========================================================" -ForegroundColor Green
    Write-Host ""
  } else {
    Write-Host "Tunnel created at $tunnelUrl (warming up)..." -ForegroundColor Yellow
  }

  $lastHeartbeat = [DateTime]::UtcNow
  while (-not $sshProc.HasExited -and -not $serverProc.HasExited) {
    Start-Sleep -Seconds 5
    if (([DateTime]::UtcNow - $lastHeartbeat).TotalSeconds -ge 120 -and $tunnelUrl) {
      if (Register-TunnelWithRender $tunnelUrl) {
        $lastHeartbeat = [DateTime]::UtcNow
      }
    }
  }
} finally {
  if ($tunnelUrl) {
    Unregister-TunnelFromRender
  }
  if ($sshProc -and -not $sshProc.HasExited) {
    Stop-Process -Id $sshProc.Id -Force -ErrorAction SilentlyContinue
  }
  if ($serverProc -and -not $serverProc.HasExited) {
    Write-Host "`nStopping local upload bridge..." -ForegroundColor Yellow
    Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
  }
  Remove-Item $sshOut, $sshErr -ErrorAction SilentlyContinue
}
