[CmdletBinding()]
param(
    [double]$Ma30Ma60LimitX = 0.03,
    [ValidateRange(1, 32)]
    [int]$Concurrency = 8,
    [int]$UniverseLimit = 0,
    [switch]$NoHistory
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ($Ma30Ma60LimitX -le 0 -or
    [double]::IsNaN($Ma30Ma60LimitX) -or
    [double]::IsInfinity($Ma30Ma60LimitX)) {
    throw "Ma30Ma60LimitX must be a finite number greater than 0."
}
if ($UniverseLimit -lt 0) {
    throw "UniverseLimit must be 0 or a positive integer."
}

$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$screenScript = Join-Path $scriptDirectory "screen_shenzhen_gas_profile.mjs"
$resultsFile = Join-Path $scriptDirectory "shenzhen_gas_profile_results.csv"
$diagnosticsFile = Join-Path $scriptDirectory "shenzhen_gas_profile_diagnostics.csv"
$historyDirectory = Join-Path $scriptDirectory "daily-history"
$logDirectory = Join-Path $scriptDirectory "logs"

New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
if (-not $NoHistory) {
    New-Item -ItemType Directory -Force -Path $historyDirectory | Out-Null
}

$nodeCommand = Get-Command node -ErrorAction Stop
$runTimestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$logFile = Join-Path $logDirectory "run-$runTimestamp.log"
$invariantCulture = [Globalization.CultureInfo]::InvariantCulture
$limitText = $Ma30Ma60LimitX.ToString("0.########", $invariantCulture)

$transcriptStarted = $false
try {
    Start-Transcript -Path $logFile | Out-Null
    $transcriptStarted = $true

    $nodeArguments = @(
        $screenScript,
        "--ma30-ma60-limit-x", $limitText,
        "--concurrency", $Concurrency.ToString($invariantCulture)
    )
    if ($UniverseLimit -gt 0) {
        $nodeArguments += @("--universe-limit", $UniverseLimit.ToString($invariantCulture))
    }

    $screenOutput = & $nodeCommand.Source @nodeArguments 2>&1
    $exitCode = $LASTEXITCODE
    $screenOutput | ForEach-Object { Write-Host $_ }
    if ($exitCode -ne 0) {
        throw "Stock screen failed with exit code $exitCode. See log: $logFile"
    }

    if (-not $NoHistory) {
        $joinedOutput = ($screenOutput | Out-String)
        $marketDateMatch = [regex]::Match(
            $joinedOutput,
            "(\d{4}-\d{2}-\d{2})"
        )
        if (-not $marketDateMatch.Success) {
            throw "Could not read the market date from screen output."
        }

        $marketDate = $marketDateMatch.Groups[1].Value
        $filePrefix = "${marketDate}_gap-${limitText}"
        $historyResults = Join-Path $historyDirectory "${filePrefix}_results.csv"
        $historyDiagnostics = Join-Path $historyDirectory "${filePrefix}_diagnostics.csv"
        Copy-Item -LiteralPath $resultsFile -Destination $historyResults -Force
        Copy-Item -LiteralPath $diagnosticsFile -Destination $historyDiagnostics -Force
        Write-Host "History results: $historyResults"
        Write-Host "History diagnostics: $historyDiagnostics"
    }

    Write-Host "Log file: $logFile"
}
finally {
    if ($transcriptStarted) {
        Stop-Transcript | Out-Null
    }
}
