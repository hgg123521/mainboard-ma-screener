[CmdletBinding()]
param(
    [ValidateRange(1024, 65535)]
    [int]$Port = 8787,
    [switch]$NoBrowser
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverScript = Join-Path $scriptDirectory "web_screener_server.mjs"
$pidFile = Join-Path $scriptDirectory "web-server.pid"
$url = "http://127.0.0.1:$Port"

function Test-ServerReady {
    try {
        $response = Invoke-WebRequest `
            -Uri "$url/api/status" `
            -UseBasicParsing `
            -TimeoutSec 2
        return $response.StatusCode -eq 200
    }
    catch {
        return $false
    }
}

if (-not (Test-ServerReady)) {
    $nodeCommand = Get-Command node -ErrorAction Stop
    $previousPort = $env:PORT
    try {
        $env:PORT = $Port.ToString()
        $serverProcess = Start-Process `
            -FilePath $nodeCommand.Source `
            -ArgumentList @($serverScript) `
            -WorkingDirectory $scriptDirectory `
            -WindowStyle Hidden `
            -PassThru
    }
    finally {
        $env:PORT = $previousPort
    }

    $ready = $false
    for ($attempt = 0; $attempt -lt 30; $attempt += 1) {
        Start-Sleep -Milliseconds 250
        if ($serverProcess.HasExited) {
            throw "Web server exited before it became ready."
        }
        if (Test-ServerReady) {
            $ready = $true
            break
        }
    }
    if (-not $ready) {
        throw "Web server did not become ready at $url"
    }
    Set-Content -LiteralPath $pidFile -Value $serverProcess.Id -Encoding Ascii
    Write-Host "Web server started: $url"
}
else {
    Write-Host "Web server is already running: $url"
}

if (-not $NoBrowser) {
    Start-Process $url
}
