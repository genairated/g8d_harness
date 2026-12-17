# Ensure_Harness_Running.ps1
# Watchdog for the Windows Scheduled Task "Harness_AutoStart".
#
# Why not call Start_Harness.ps1 directly from the task?
#   Start_Harness.ps1 is a forever-loop supervisor. Firing it twice would leave two supervisors
#   fighting over the same port. This wrapper first checks whether the harness is already serving
#   on the production port, and only starts a new supervisor when it is genuinely down.
#
# The scheduled task fires this at logon AND every 10 minutes, so it covers:
#   - machine powered on, NOBODY logged in  -> at-startup trigger (task runs as the owning user / S4U)
#   - manual login                          -> logon trigger (no-op if already serving)
#   - supervisor died / console closed      -> 10-minute repeat
#
# Safe to run any number of times: if the port answers, it does nothing.

$ErrorActionPreference = "Stop"
. "$PSScriptRoot\_harness-release-lib.ps1"
$PROD_PORT = 3400
$HOME_DIR  = $PSScriptRoot
$LOG       = Join-Path $HOME_DIR "autostart.log"

function Log([string]$m) {
    $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $m
    try { Add-Content -Path $LOG -Value $line -Encoding UTF8 } catch { }
}

# Keep the log from growing forever (trim to last 500 lines when it passes 1 MB).
try {
    if ((Test-Path $LOG) -and ((Get-Item $LOG).Length -gt 1MB)) {
        $tail = Get-Content $LOG -Tail 500
        Set-Content -Path $LOG -Value $tail -Encoding UTF8
    }
} catch { }

# --- Liveness check: must TOLERATE a slow machine ----------------------------------------------
# Resuming from hibernate/sleep is the hard case. The harness process SURVIVES hibernate, but for the
# first few seconds after resume the box is thrashing (disk, loopback stack, Node's backlog) and a
# single 5s HTTP probe easily times out. A false "DOWN" here is EXPENSIVE: Start_Harness.ps1 clears
# the port (Stop-HarnessOnPort) before binding, so it KILLS the perfectly healthy server and restarts
# it -- the exact "I hibernated to be fast, and it restarted itself instead" symptom.
# So: (1) if anything is LISTENING on the port, treat it as alive and leave it alone; (2) only after
# several spaced-out failed probes do we conclude it is genuinely down.
function Test-Alive {
    if (Get-NetTCPConnection -LocalPort $PROD_PORT -State Listen -ErrorAction SilentlyContinue) { return $true }
    try {
        $r = Invoke-WebRequest -Uri "http://localhost:$PROD_PORT/" -TimeoutSec 10 -UseBasicParsing
        if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 500) { return $true }
    } catch { }
    return $false
}

$alive = $false
for ($i = 1; $i -le 4; $i++) {
    if (Test-Alive) { $alive = $true; break }
    if ($i -lt 4) { Log "probe $i/4 failed - waiting 15s before retrying (machine may be waking up)."; Start-Sleep -Seconds 15 }
}

if ($alive) {
    # Serving. But ALSO audit who owns it: a server with no supervisor is a degraded ("orphan") state -
    # nothing will relaunch it after a restart request, and a deploy has to stop it by force. We also
    # repair supervisor.flag here: Test-SupervisorFlag rewrites it from the real process when the flag
    # went missing. That one line is what turns "a deploy mis-detected the supervisor once" from a
    # permanent breakage into something that self-corrects within 10 minutes.
    $hasSup = $false
    try { $hasSup = Test-SupervisorFlag } catch { }
    if ($hasSup) { Log "OK - harness already serving on $PROD_PORT (supervisor present), nothing to do." }
    else { Log "WARN - harness serving on $PROD_PORT but NO supervisor owns it (orphan). Graceful restart/deploy will need Stop_Harness.ps1 + Start_Harness.ps1 to re-establish ownership." }
    exit 0
}

Log "DOWN - no answer on $PROD_PORT, launching Start_Harness.ps1 ..."
$pwsh = (Get-Command pwsh -ErrorAction SilentlyContinue).Source
if (-not $pwsh) { $pwsh = "powershell.exe" }

# Own console window, minimised: the supervisor loop needs to stay alive after this script exits.
Start-Process -FilePath $pwsh `
    -ArgumentList @("-NoLogo", "-ExecutionPolicy", "Bypass", "-File", (Join-Path $HOME_DIR "Start_Harness.ps1")) `
    -WorkingDirectory $HOME_DIR `
    -WindowStyle Minimized

Log "Launched. (verify with: curl http://localhost:$PROD_PORT/)"
