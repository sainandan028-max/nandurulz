$ErrorActionPreference = 'SilentlyContinue'
$BackendDir = Split-Path -Parent $MyInvocation.MyCommand.Path

# Load optional .env values for UPLOAD_SECRET / RENDER_BRIDGE_URL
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

# 1. Stop daemon PowerShell scripts first so they don't respawn ssh/node
$pidFile = Join-Path $BackendDir '.tunnel-daemon.pid'
if (Test-Path $pidFile) {
  $oldPid = (Get-Content $pidFile | Select-Object -First 1) -as [int]
  if ($oldPid -and $oldPid -ne $PID) {
    Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
  }
}

Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
  Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match 'start-tunnel\.ps1' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

# 2. Stop SSH tunnel and local Node upload server
Get-CimInstance Win32_Process -Filter "Name = 'ssh.exe'" |
  Where-Object { $_.CommandLine -match 'localhost\.run' -and $_.CommandLine -match '8787' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$nodeOnPort = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue |
  Select-Object -ExpandProperty OwningProcess -Unique
if ($nodeOnPort) {
  foreach ($npid in $nodeOnPort) {
    Stop-Process -Id $npid -Force -ErrorAction SilentlyContinue
  }
}

Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -match 'nandurules' -and $_.CommandLine -match 'server\.js' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

# 3. Unregister tunnel from Render immediately so Auto mode switches back to Render
try {
  $headers = @{}
  if ($uploadSecret) { $headers['x-upload-secret'] = $uploadSecret }
  Invoke-RestMethod -Uri "$renderUrl/api/tunnel/register" -Method Delete -Headers $headers -TimeoutSec 5 | Out-Null
} catch {}

# 4. Clean up runtime tunnel state files
foreach ($f in @('.tunnel-daemon.pid', '.tunnel-out.log', '.tunnel-err.log', '.tunnel-active-url')) {
  Remove-Item (Join-Path $BackendDir $f) -Force -ErrorAction SilentlyContinue
}

Write-Host "NanduRulz Local upload server and tunnel stopped."
