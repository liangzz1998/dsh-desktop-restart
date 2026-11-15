param(
  [Parameter(Mandatory = $true)][int]$MainPid,
  [Parameter(Mandatory = $true)][string]$ExePath,
  [int]$DelayMs = 1200
)

# dsh-desktop-restart fallback helper.
# Keep this file pure ASCII: Windows PowerShell 5.1 reads BOM-less files as ANSI,
# and non-ASCII comments can swallow the following newline and break the script.
#
# Runs outside the DSH process tree (created through WMI Win32_Process.Create),
# so it survives the shell being killed.
#
#   1. sleep, so the tool result reaches the conversation first
#   2. end the Electron shell process; the Host then shuts down on its IPC disconnect
#   3. wait until EVERY DeepSeek Harness process is gone -- plugin child processes
#      (e.g. the EAC design service on port 4173) hold ports, and a new instance that
#      starts too early fails its own port preflight and silently drops the plugin
#   4. reap leftovers, then start the same exe again

$logPath = Join-Path $env:TEMP 'dsh-desktop-restart.log'
function Write-Log([string]$message) {
  try {
    Add-Content -LiteralPath $logPath -Encoding UTF8 -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff'), $message)
  } catch {
  }
}

Write-Log "start mainPid=$MainPid exe=$ExePath delay=$DelayMs"

try {
  $proc = Get-Process -Id $MainPid -ErrorAction Stop
  Write-Log "target name=$($proc.ProcessName)"
  if ($proc.ProcessName -notlike 'DeepSeek*') {
    Write-Log "name mismatch, abort"
    exit 0
  }
} catch {
  Write-Log "target lookup failed: $($_.Exception.Message)"
  exit 0
}

Start-Sleep -Milliseconds $DelayMs

try {
  Stop-Process -Id $MainPid -Force -ErrorAction Stop
  Write-Log "Stop-Process ok"
} catch {
  Write-Log "Stop-Process failed: $($_.Exception.Message)"
}

# Wait for the whole family to go away (Host + plugin children).
$gone = $false
for ($i = 0; $i -lt 200; $i++) {
  $left = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
  if ($left.Count -eq 0) {
    $gone = $true
    break
  }
  Start-Sleep -Milliseconds 100
}
Write-Log "all DSH processes gone=$gone"

# Leftovers are orphans holding ports; reap them so the new instance can bind.
if (-not $gone) {
  foreach ($p in @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)) {
    try {
      Stop-Process -Id $p.Id -Force -ErrorAction Stop
      Write-Log "reaped leftover pid=$($p.Id)"
    } catch {
      Write-Log "reap failed pid=$($p.Id): $($_.Exception.Message)"
    }
  }
  Start-Sleep -Milliseconds 800
}

# Give the OS a moment to release the single-instance lock and listen ports.
Start-Sleep -Milliseconds 600

if (Test-Path -LiteralPath $ExePath) {
  try {
    Start-Process -FilePath $ExePath -WorkingDirectory (Split-Path -Parent $ExePath)
    Write-Log "Start-Process ok"
  } catch {
    Write-Log "Start-Process failed: $($_.Exception.Message)"
  }
} else {
  Write-Log "exe not found: $ExePath"
}
