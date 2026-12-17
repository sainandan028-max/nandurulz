$ErrorActionPreference = 'Stop'
$BackendDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $BackendDir

$sshCmd = Get-Command ssh -ErrorAction SilentlyContinue
if (-not $sshCmd) {
  Write-Host "OpenSSH client (ssh.exe) was not found in PATH." -ForegroundColor Red
  exit 1
}

if (-not (Test-Path (Join-Path $BackendDir 'node_modules'))) {
  Write-Host "Installing backend dependencies..." -ForegroundColor Cyan
  npm install
}

Write-Host "Starting NanduRulz upload bridge on http://127.0.0.1:8787 ..." -ForegroundColor Cyan
$serverProc = Start-Process -FilePath "node" -ArgumentList "server.js" -WorkingDirectory $BackendDir -NoNewWindow -PassThru

$sshOut = Join-Path $BackendDir '.tunnel-out.log'
$sshErr = Join-Path $BackendDir '.tunnel-err.log'
Remove-Item $sshOut, $sshErr -ErrorAction SilentlyContinue
$sshProc = $null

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

  Write-Host "Upload bridge ready! Opening HTTPS tunnel via localhost.run..." -ForegroundColor Green

  $sshProc = Start-Process -FilePath $sshCmd.Source `
    -ArgumentList "-T -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -R 80:127.0.0.1:8787 nokey@localhost.run" `
    -RedirectStandardOutput $sshOut `
    -RedirectStandardError $sshErr `
    -NoNewWindow -PassThru

  $tunnelUrl = $null
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    if ($sshProc.HasExited) {
      break
    }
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

  # Verify tunnel is reachable end-to-end before copying to clipboard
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
    Write-Host ""
    Write-Host "==========================================================" -ForegroundColor Green
    Write-Host " TUNNEL LIVE & VERIFIED (COPIED TO CLIPBOARD):" -ForegroundColor Green
    Write-Host "   $tunnelUrl" -ForegroundColor Yellow
    Write-Host " Paste into NanduRulz -> Upload -> Cloud Upload Server URL" -ForegroundColor White
    Write-Host " Keep this window open while uploading. Press Ctrl+C to stop." -ForegroundColor Gray
    Write-Host "==========================================================" -ForegroundColor Green
    Write-Host ""
  } else {
    Write-Host "Tunnel created at $tunnelUrl (still warming up)..." -ForegroundColor Yellow
  }

  while (-not $sshProc.HasExited -and -not $serverProc.HasExited) {
    Start-Sleep -Seconds 2
  }
} finally {
  if ($sshProc -and -not $sshProc.HasExited) {
    Stop-Process -Id $sshProc.Id -Force -ErrorAction SilentlyContinue
  }
  if ($serverProc -and -not $serverProc.HasExited) {
    Write-Host "`nStopping upload bridge..." -ForegroundColor Yellow
    Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
  }
  Remove-Item $sshOut, $sshErr -ErrorAction SilentlyContinue
}
