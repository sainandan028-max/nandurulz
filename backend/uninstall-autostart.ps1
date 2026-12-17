$taskName = 'NanduRulzUploadBridge'
Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
Write-Host "Scheduled Task '$taskName' stopped and removed." -ForegroundColor Yellow
