# Starts Birtu Bill in DEMO MODE on this computer (sign-in codes on screen, demo staff accounts).
# Run in PowerShell:   cd D:\Subscription ; .\demo.ps1
# Never use demo mode on a real server.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

Write-Host "1/3 Starting Kill Bill and the databases (Docker Desktop must be running)..." -ForegroundColor Cyan
docker compose up -d killbill-db killbill kaui platform-db | Out-Null
for ($i = 0; $i -lt 60; $i++) {
  $ok = $false
  try { $ok = (curl.exe -s -m 3 http://127.0.0.1:8080/1.0/healthcheck) -match '"healthy":true' } catch {}
  if ($ok) { break }
  Write-Host "   waiting for Kill Bill..." ; Start-Sleep -Seconds 5
}

Write-Host "2/3 Stopping any gateway already running on port 8000..." -ForegroundColor Cyan
Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
Start-Sleep -Seconds 1

Write-Host "3/3 Starting the gateway in demo mode. Leave this window open." -ForegroundColor Cyan
Write-Host ""
Write-Host "   Admin (Kaui):    http://127.0.0.1:9090              (admin / password, then the INSA menu)" -ForegroundColor Green
Write-Host "   Product portal:  http://127.0.0.1:8000/dev/          (create an app, INSA approves it)" -ForegroundColor Green
Write-Host "   Codes are filled in on screen. Stop with Ctrl+C." -ForegroundColor Green
Write-Host ""
Set-Location "$PSScriptRoot\gateway"
$env:KB_URL = "http://127.0.0.1:8080"
$env:DEV_SHOW_OTP = "true"
$env:ALLOW_INSECURE_WEBHOOKS = "true"   # demo only: lets the sample product receive webhooks on http://127.0.0.1
$env:WEBHOOK_BACKOFF_BASE_SEC = "5"
npm run dev
