Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$pidFile = Join-Path $scriptDirectory "web-server.pid"
if (-not (Test-Path -LiteralPath $pidFile)) {
    Write-Host "No web server PID file was found."
    return
}

$serverPid = [int](Get-Content -LiteralPath $pidFile -Raw)
$process = Get-Process -Id $serverPid -ErrorAction SilentlyContinue
if ($null -ne $process) {
    Stop-Process -Id $serverPid
    Write-Host "Stopped web server process $serverPid."
}
else {
    Write-Host "Web server process $serverPid is not running."
}
Remove-Item -LiteralPath $pidFile -Force
