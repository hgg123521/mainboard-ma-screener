[CmdletBinding()]
param(
    [string]$Time = "16:30",
    [double]$Ma30Ma60LimitX = 0.03,
    [string]$TaskName = "A-Share-Shenzhen-Gas-Profile-Daily",
    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ($Uninstall) {
    $existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -eq $existingTask) {
        Write-Host "Scheduled task does not exist: $TaskName"
    }
    else {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "Removed scheduled task: $TaskName"
    }
    return
}

if ($Ma30Ma60LimitX -le 0 -or
    [double]::IsNaN($Ma30Ma60LimitX) -or
    [double]::IsInfinity($Ma30Ma60LimitX)) {
    throw "Ma30Ma60LimitX must be a finite number greater than 0."
}
if ($Time -notmatch "^([01]\d|2[0-3]):[0-5]\d$") {
    throw "Time must use 24-hour HH:mm format, for example 16:30."
}

$schedulerService = Get-Service -Name Schedule -ErrorAction SilentlyContinue
if ($null -eq $schedulerService -or $schedulerService.Status -ne "Running") {
    throw "Windows Task Scheduler (Schedule) is not running. Start it from an elevated PowerShell and run this script again."
}

$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$runnerPath = Join-Path $scriptDirectory "run_daily_screen.ps1"
if (-not (Test-Path -LiteralPath $runnerPath)) {
    throw "Daily runner was not found: $runnerPath"
}

$powerShellCommand = Get-Command powershell.exe -ErrorAction SilentlyContinue
if ($null -eq $powerShellCommand) {
    $powerShellCommand = Get-Command pwsh.exe -ErrorAction Stop
}

$invariantCulture = [Globalization.CultureInfo]::InvariantCulture
$limitText = $Ma30Ma60LimitX.ToString("0.########", $invariantCulture)
$arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$runnerPath`" -Ma30Ma60LimitX $limitText"
$action = New-ScheduledTaskAction `
    -Execute $powerShellCommand.Source `
    -Argument $arguments `
    -WorkingDirectory $scriptDirectory
$at = [DateTime]::ParseExact(
    $Time,
    "HH:mm",
    $invariantCulture
)
$trigger = New-ScheduledTaskTrigger `
    -Weekly `
    -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday `
    -At $at
$currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal `
    -UserId $currentUser `
    -LogonType Interactive `
    -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 45)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Principal $principal `
    -Settings $settings `
    -Description "Runs the Shenzhen Gas profile screener every weekday afternoon." `
    -Force | Out-Null

$taskInfo = Get-ScheduledTaskInfo -TaskName $TaskName
Write-Host "Scheduled task installed: $TaskName"
Write-Host "Schedule: Monday-Friday at $Time (local time)"
Write-Host "MA30-MA60 limit: $limitText x share price"
Write-Host "Runner: $runnerPath"
Write-Host "Next run: $($taskInfo.NextRunTime)"
Write-Host "The task runs while the current user is logged on."
