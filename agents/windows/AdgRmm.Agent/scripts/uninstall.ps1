# Removes the ADG RMM agent from this machine: the service, the tray and capture helper programs, the scheduled tasks, the install folder
# and (unless -KeepData) the agent's data folder with its identity and logs.
#
#   & "$env:ProgramFiles\AdgRmm\Agent\uninstall.ps1"                 run it from anywhere, even from inside the install folder
#   & "$env:ProgramFiles\AdgRmm\Agent\uninstall.ps1" -KeepData       keep C:\ProgramData\AdgRmm (config, device identity, logs)
#   & "$env:ProgramFiles\AdgRmm\Agent\uninstall.ps1" -DryRun         say what would be done, change nothing
#
# It asks for administrator rights when it has none. It copies itself to a temporary folder and runs from there, because it deletes the
# folder it lives in. Exit codes: 0 removed, 3010 removed but a restart finishes the deletion of locked files, 1 something could not be
# removed, 5 not run as administrator (and the request for rights was refused). A log is written and its path is printed at the end.
#
# Keep this file ASCII and Windows PowerShell 5.1 compatible: the agent package ships it as it is.
param(
    [switch]$KeepData,
    [switch]$DryRun,
    [switch]$NoElevate,
    [int]$StopTimeoutSeconds = 30,
    [string]$InstallDir = '',
    [string]$DataDir = '',
    [string]$ServiceName = 'AdgRmmAgent',
    # set by the script itself when it starts its temporary copy
    [switch]$Relaunched,
    [string]$LogPath = '',
    # for the tests: define the helper functions and stop
    [switch]$LibraryOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# ----------------------------------------------------------------------------------------------------------------------
# Helpers (no administrator rights needed; tested by agents/tests/uninstall-tests.ps1)
# ----------------------------------------------------------------------------------------------------------------------

# True when $Path is $Dir or inside it. Compared without case and with one separator style, so "C:\x\" and "c:/X/y" agree.
function Test-PathUnder([string]$Path, [string]$Dir) {
    if ([string]::IsNullOrWhiteSpace($Path) -or [string]::IsNullOrWhiteSpace($Dir)) { return $false }
    $p = $Path.Replace('/', '\').TrimEnd('\')
    $d = $Dir.Replace('/', '\').TrimEnd('\')
    if ($p.Equals($d, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    return $p.StartsWith($d + '\', [StringComparison]::OrdinalIgnoreCase)
}

# The folder a service's command line starts: handles a quoted path with spaces, an unquoted one, and arguments after it.
function Get-ImageDirectory([string]$PathName) {
    if ([string]::IsNullOrWhiteSpace($PathName)) { return '' }
    $exe = ''
    $t = $PathName.Trim()
    if ($t.StartsWith('"')) {
        $end = $t.IndexOf('"', 1)
        if ($end -gt 1) { $exe = $t.Substring(1, $end - 1) }
    } else {
        $m = [regex]::Match($t, '^(.+?\.exe)(\s|$)', 'IgnoreCase')
        if ($m.Success) { $exe = $m.Groups[1].Value } else { $exe = $t }
    }
    if ([string]::IsNullOrWhiteSpace($exe)) { return '' }
    try { return [IO.Path]::GetDirectoryName($exe) } catch { return '' }
}

# A folder this script may delete as the agent's install folder: not a drive root, not a system folder, and it looks like ours (it holds the
# agent program, or its own name says AdgRmm). The folder comes from the service's registration or a parameter, so it is checked, not trusted.
function Test-SafeInstallDir([string]$Dir, [string]$ProgramFiles, [string]$WindowsDir) {
    if ([string]::IsNullOrWhiteSpace($Dir)) { return $false }
    $d = $Dir.Replace('/', '\').TrimEnd('\')
    if ($d -match '^[A-Za-z]:$' -or $d -eq '') { return $false }
    foreach ($bad in @($ProgramFiles, $env:SystemDrive, 'C:\Users', 'C:\ProgramData', $WindowsDir)) {
        if ($bad -and $d.Equals($bad.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) { return $false }
    }
    if ($WindowsDir -and (Test-PathUnder $d $WindowsDir)) { return $false }
    $leaf = Split-Path -Leaf $d
    $parentPath = Split-Path -Parent $d
    $parent = ''
    if ($parentPath) { $parent = Split-Path -Leaf $parentPath }
    if ($leaf -match 'AdgRmm' -or $parent -match 'AdgRmm') { return $true }
    if (Test-Path -LiteralPath (Join-Path $d 'AdgRmm.Agent.exe')) { return $true }
    return $false
}

# Runs $Action until it stops throwing, up to $Attempts times with $DelayMs between. Returns $true when it worked.
function Invoke-WithRetry([scriptblock]$Action, [int]$Attempts = 10, [int]$DelayMs = 1000, [scriptblock]$Between = $null) {
    for ($i = 1; $i -le $Attempts; $i++) {
        try { & $Action; return $true } catch {
            if ($i -ge $Attempts) { return $false }
            if ($Between) { try { & $Between } catch {} }
            Start-Sleep -Milliseconds $DelayMs
        }
    }
    return $false
}

# Deletes a folder tree. Files that are locked for a moment are tried again; what cannot be deleted at all is returned (files first), so the
# caller can hand it to the system to delete at the next restart. Nothing is thrown.
function Remove-Tree([string]$Path, [int]$Attempts = 8, [int]$DelayMs = 1000, [scriptblock]$Between = $null) {
    if (-not (Test-Path -LiteralPath $Path)) { return @() }
    for ($i = 1; $i -le $Attempts; $i++) {
        try { Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop } catch {
            # one locked file stops a recursive delete at that file, so everything else is removed one item at a time
            $each = @(Get-ChildItem -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue)
            foreach ($f in @($each | Where-Object { -not $_.PSIsContainer })) { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction SilentlyContinue }
            foreach ($d in @($each | Where-Object { $_.PSIsContainer } | Sort-Object { $_.FullName.Length } -Descending)) { Remove-Item -LiteralPath $d.FullName -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue }
            Remove-Item -LiteralPath $Path -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue
        }
        if (-not (Test-Path -LiteralPath $Path)) { return @() }
        if ($i -lt $Attempts) {
            if ($Between) { try { & $Between } catch {} }
            Start-Sleep -Milliseconds $DelayMs
        }
    }
    # Whatever is still there: files first, then the folders from the deepest up, so every folder is empty when its turn comes.
    $items = @(Get-ChildItem -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue)
    $files = @($items | Where-Object { -not $_.PSIsContainer } | ForEach-Object { $_.FullName })
    $dirs = @($items | Where-Object { $_.PSIsContainer } | Sort-Object { $_.FullName.Length } -Descending | ForEach-Object { $_.FullName })
    return @($files) + @($dirs) + @($Path)
}

# The exit code from what happened: 0 all removed, 3010 only a restart can finish it, 1 something is still there that a restart will not fix.
function Get-ExitCode([int]$Failures, [int]$PendingReboot) {
    if ($Failures -gt 0) { return 1 }
    if ($PendingReboot -gt 0) { return 3010 }
    return 0
}

if ($LibraryOnly) { return }

# ----------------------------------------------------------------------------------------------------------------------
# The uninstall
# ----------------------------------------------------------------------------------------------------------------------

$script:Failures = 0
$script:PendingReboot = 0
$script:Notes = New-Object System.Collections.ArrayList

if (-not $LogPath) { $LogPath = Join-Path $env:TEMP ('adgrmm-uninstall-' + (Get-Date).ToString('yyyyMMdd-HHmmss') + '.log') }

function Write-Log([string]$Message) {
    $line = '[' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '] ' + $Message
    Write-Host $line
    try { Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8 } catch {}
}

function Add-Problem([string]$Message) {
    $script:Failures++
    Write-Log ('PROBLEM: ' + $Message)
    [void]$script:Notes.Add($Message)
}

function Test-Administrator {
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# The arguments to hand on when this script starts itself again.
function Get-ForwardArguments {
    $a = @()
    if ($KeepData) { $a += '-KeepData' }
    if ($DryRun) { $a += '-DryRun' }
    if ($StopTimeoutSeconds -ne 30) { $a += @('-StopTimeoutSeconds', [string]$StopTimeoutSeconds) }
    if ($InstallDir) { $a += @('-InstallDir', ('"' + $InstallDir + '"')) }
    if ($DataDir) { $a += @('-DataDir', ('"' + $DataDir + '"')) }
    if ($ServiceName -ne 'AdgRmmAgent') { $a += @('-ServiceName', $ServiceName) }
    return $a
}

# 1. Administrator rights: asked for when missing, and said clearly when they are refused or cannot be asked for.
if (-not (Test-Administrator)) {
    if ($NoElevate -or [string]::IsNullOrEmpty($PSCommandPath)) {
        Write-Host 'ADG RMM uninstall needs administrator rights. Open PowerShell with "Run as administrator" and run this again.' -ForegroundColor Red
        exit 5
    }
    try {
        $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"')) + (Get-ForwardArguments)
        $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $argList -Wait -PassThru
        exit $p.ExitCode
    } catch {
        Write-Host 'ADG RMM uninstall needs administrator rights, and the request for them was declined. Run it from PowerShell opened with "Run as administrator".' -ForegroundColor Red
        exit 5
    }
}

# 2. Work out the folders: the service's own registration says where the agent really is.
$windowsDir = $env:SystemRoot
$registered = ''
try {
    $wmi = Get-CimInstance Win32_Service -Filter ("Name='" + $ServiceName + "'") -ErrorAction Stop
    if ($wmi) { $registered = Get-ImageDirectory $wmi.PathName }
} catch {}
if (-not $InstallDir) {
    if ($registered -and (Test-SafeInstallDir $registered $env:ProgramFiles $windowsDir)) { $InstallDir = $registered }
    else { $InstallDir = Join-Path $env:ProgramFiles 'AdgRmm\Agent' }
}
if (-not $DataDir) { $DataDir = Join-Path $env:ProgramData 'AdgRmm' }
$InstallDir = $InstallDir.TrimEnd('\')
$DataDir = $DataDir.TrimEnd('\')

# 3. This script lives in the folder it deletes, and a running script's folder cannot be removed from under it, so it runs from a copy.
if (-not $Relaunched -and $PSCommandPath -and ((Test-PathUnder $PSCommandPath $InstallDir) -or (Test-PathUnder $PSCommandPath $DataDir))) {
    $copyDir = Join-Path $env:TEMP ('adgrmm-uninstall-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $copyDir | Out-Null
    $copy = Join-Path $copyDir 'uninstall.ps1'
    Copy-Item -LiteralPath $PSCommandPath -Destination $copy -Force
    Set-Location -LiteralPath $env:SystemRoot
    Write-Host ('Running from a temporary copy (' + $copy + ') because this script is inside the folder being removed.')
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $copy + '"'), '-Relaunched', '-LogPath', ('"' + $LogPath + '"')) + (Get-ForwardArguments)
    $child = Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -Wait -PassThru -NoNewWindow
    $code = $child.ExitCode
    # the copy cannot remove the folder it ran from
    Start-Process -FilePath 'cmd.exe' -ArgumentList ('/c ping -n 4 127.0.0.1 >nul & rd /s /q "' + $copyDir + '"') -WindowStyle Hidden | Out-Null
    exit $code
}

Set-Location -LiteralPath $env:SystemRoot
$keptNote = ''
if ($KeepData) { $keptNote = ' (kept)' }
$dryNote = ''
if ($DryRun) { $dryNote = ' (dry run: nothing is changed)' }
Write-Log ('ADG RMM uninstall started' + $dryNote + '. Log: ' + $LogPath)
Write-Log ('Install folder: ' + $InstallDir + '; data folder: ' + $DataDir + $keptNote + '; service: ' + $ServiceName)
try { Start-Transcript -Path ($LogPath + '.transcript.txt') -Force | Out-Null } catch {}

$canDeleteInstall = Test-SafeInstallDir $InstallDir $env:ProgramFiles $windowsDir
if (-not $canDeleteInstall) {
    Add-Problem ('The install folder "' + $InstallDir + '" does not look like the ADG RMM agent folder, so it will not be deleted. Pass -InstallDir with the right folder.')
}

# Every process that runs from the install folder, in every session: the service, the tray of each signed-in user, the capture helper.
function Get-InstallProcesses {
    $found = @{}
    try {
        foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction Stop)) {
            if ($p.ProcessId -eq $PID) { continue }
            if ($p.ExecutablePath -and (Test-PathUnder $p.ExecutablePath $InstallDir)) { $found[[int]$p.ProcessId] = $p.Name }
        }
    } catch {
        foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
            if ($p.Id -eq $PID) { continue }
            try { if ($p.Path -and (Test-PathUnder $p.Path $InstallDir)) { $found[[int]$p.Id] = $p.ProcessName } } catch {}
        }
    }
    return $found
}

function Stop-InstallProcesses {
    $procs = Get-InstallProcesses
    foreach ($id in @($procs.Keys)) {
        if ($DryRun) { Write-Log ('Would end process ' + $procs[$id] + ' (' + $id + ').'); continue }
        Write-Log ('Ending process ' + $procs[$id] + ' (' + $id + ').')
        & taskkill.exe /F /T /PID $id 2>&1 | Out-Null
    }
}

# 4. The service: no more automatic restarts, stop it, and if it does not stop in time end its process; then delete it.
$svcNow = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($svcNow) {
    Write-Log ('Service ' + $ServiceName + ' is ' + $svcNow.Status + '.')
    if ($DryRun) {
        Write-Log 'Would turn off its recovery actions, stop it (ending its process after the timeout), and delete it.'
    } else {
        # The installer set the service to restart itself after a failure; ending its process must not bring it back.
        & sc.exe failure $ServiceName reset= 0 actions= '' 2>&1 | Out-Null
        & sc.exe config $ServiceName start= disabled 2>&1 | Out-Null
        $servicePid = 0
        try { $servicePid = [int](Get-CimInstance Win32_Service -Filter ("Name='" + $ServiceName + "'")).ProcessId } catch {}
        if ($svcNow.Status -ne 'Stopped') {
            Write-Log ('Stopping the service (waiting up to ' + $StopTimeoutSeconds + ' seconds).')
            try { Stop-Service -Name $ServiceName -Force -NoWait -ErrorAction Stop } catch { Write-Log ('Stop request: ' + $_.Exception.Message) }
            $stopped = $false
            try { (Get-Service -Name $ServiceName).WaitForStatus('Stopped', [TimeSpan]::FromSeconds($StopTimeoutSeconds)); $stopped = $true } catch {}
            if (-not $stopped) {
                Write-Log 'The service did not stop in time. Ending its process.'
                if ($servicePid -gt 0) { & taskkill.exe /F /T /PID $servicePid 2>&1 | Out-Null }
                Stop-InstallProcesses
                Start-Sleep -Seconds 2
            } else { Write-Log 'The service stopped.' }
        }
        & sc.exe delete $ServiceName 2>&1 | Out-Null
        $gone = Invoke-WithRetry { if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) { throw 'still registered' } } 10 1000
        if ($gone) { Write-Log 'The service is deleted.' }
        else { Write-Log 'The service is marked for deletion and disappears when its process has ended or after a restart.'; $script:PendingReboot++ }
    }
} else {
    Write-Log ('Service ' + $ServiceName + ' is not installed.')
}

# 5. Scheduled tasks the agent made: the update task, the recovery task and the remote console's capture tasks.
function Get-AgentTasks {
    $names = @()
    try {
        foreach ($t in @(Get-ScheduledTask -ErrorAction Stop)) {
            if ($t.TaskName -eq 'ADG RMM Agent Update' -or $t.TaskName -eq 'ADG RMM Agent Recover' -or $t.TaskName -like 'AdgRmm.*') { $names += ($t.TaskPath + $t.TaskName) }
        }
    } catch {
        foreach ($n in @('ADG RMM Agent Update', 'ADG RMM Agent Recover')) { $names += ('\' + $n) }
    }
    return $names
}
foreach ($task in @(Get-AgentTasks)) {
    if ($DryRun) { Write-Log ('Would delete scheduled task ' + $task); continue }
    & schtasks.exe /End /TN $task 2>&1 | Out-Null
    & schtasks.exe /Delete /F /TN $task 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { Write-Log ('Deleted scheduled task ' + $task) }
}

# 6. Everything still running from the install folder (the tray in each user's session, the capture helper).
Stop-InstallProcesses

# 7. Start-up entries, firewall rules and registrations that point at the install folder. The installer makes none of these today; a
# machine set up by hand or by an older build may have them.
function Remove-StartupEntries {
    $keys = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run')
    try { foreach ($u in @(Get-ChildItem Registry::HKEY_USERS -ErrorAction SilentlyContinue)) { if ($u.PSChildName -notmatch '_Classes$') { $keys += ('Registry::' + $u.Name + '\SOFTWARE\Microsoft\Windows\CurrentVersion\Run') } } } catch {}
    foreach ($key in $keys) {
        if (-not (Test-Path -LiteralPath $key)) { continue }
        $props = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
        if (-not $props) { continue }
        foreach ($prop in @($props.PSObject.Properties | Where-Object { $_.MemberType -eq 'NoteProperty' -and $_.Name -notlike 'PS*' })) {
            if ([string]$prop.Value -like ('*' + $InstallDir + '*')) {
                if ($DryRun) { Write-Log ('Would remove start-up entry ' + $prop.Name + ' from ' + $key); continue }
                Remove-ItemProperty -LiteralPath $key -Name $prop.Name -ErrorAction SilentlyContinue
                Write-Log ('Removed start-up entry ' + $prop.Name + ' from ' + $key)
            }
        }
    }
}
function Remove-FirewallRules {
    try {
        foreach ($f in @(Get-NetFirewallApplicationFilter -ErrorAction Stop)) {
            if ($f.Program -and (Test-PathUnder $f.Program $InstallDir)) {
                $rule = $f | Get-NetFirewallRule -ErrorAction SilentlyContinue
                if ($DryRun) { Write-Log ('Would remove firewall rule ' + $rule.DisplayName); continue }
                $rule | Remove-NetFirewallRule -ErrorAction SilentlyContinue
                Write-Log ('Removed firewall rule ' + $rule.DisplayName)
            }
        }
    } catch {}
}
function Remove-Registrations {
    foreach ($root in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')) {
        if (-not (Test-Path -LiteralPath $root)) { continue }
        foreach ($k in @(Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue)) {
            $dn = [string](Get-ItemProperty -LiteralPath $k.PSPath -ErrorAction SilentlyContinue).DisplayName
            if ($k.PSChildName -like 'AdgRmm*' -or $dn -eq 'ADG RMM Agent') {
                if ($DryRun) { Write-Log ('Would remove the programs-list entry ' + $k.PSChildName); continue }
                Remove-Item -LiteralPath $k.PSPath -Recurse -Force -ErrorAction SilentlyContinue
                Write-Log ('Removed the programs-list entry ' + $k.PSChildName)
            }
        }
    }
    if (-not $DryRun) { try { if ([Diagnostics.EventLog]::SourceExists('ADG RMM Agent')) { [Diagnostics.EventLog]::DeleteEventSource('ADG RMM Agent'); Write-Log 'Removed the event log source.' } } catch {} }
}
Remove-StartupEntries
Remove-FirewallRules
Remove-Registrations

# 8. Folders. A file that is locked for a moment is tried again (ending whatever holds it each time); what still cannot go is handed to the
# system to delete at the next restart.
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class AdgRmmMove { [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool MoveFileEx(string existing, string target, int flags); }' -ErrorAction SilentlyContinue

function Remove-Folder([string]$Path, [string]$Label) {
    if (-not (Test-Path -LiteralPath $Path)) { Write-Log ($Label + ' ' + $Path + ' is not there.'); return }
    if ($DryRun) { Write-Log ('Would delete ' + $Label + ' ' + $Path); return }
    Write-Log ('Deleting ' + $Label + ' ' + $Path)
    $left = @(Remove-Tree $Path 8 1000 { Stop-InstallProcesses })
    if ($left.Count -eq 0) { Write-Log ('Deleted ' + $Path); return }
    $leftFiles = @($left | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
    Write-Log ($left.Count.ToString() + ' item(s) in ' + $Path + ' could not be deleted now (' + $leftFiles.Count + ' file(s)). Asking Windows to delete them at the next restart.')
    $scheduled = 0
    foreach ($item in $left) {
        # MOVEFILE_DELAY_UNTIL_REBOOT = 4
        if ([AdgRmmMove]::MoveFileEx($item, $null, 4)) { $scheduled++ }
    }
    if ($leftFiles.Count -gt 0) {
        $script:PendingReboot++
        Write-Log ('Restart the computer to finish removing ' + $Path + '. Something is still using files in it (check for a PowerShell or Explorer window opened in that folder).')
        [void]$script:Notes.Add('A restart is needed to finish removing ' + $Path + '.')
    } else {
        Write-Log ('Only the empty folder ' + $Path + ' is left; a window opened in it is probably holding it. Close that window and delete the folder, or it goes at the next restart.')
        [void]$script:Notes.Add('The empty folder ' + $Path + ' is still there (a window is open in it).')
    }
    if ($scheduled -eq 0) { Add-Problem ('Could not schedule the deletion of ' + $Path + '.') }
}

if ($canDeleteInstall) {
    Remove-Folder $InstallDir 'the install folder'
    # the update and rollback folders next to it, and the parent when nothing else is in it
    foreach ($suffix in @('.update', '.prev', '.failed')) { Remove-Folder ($InstallDir + $suffix) 'a leftover update folder' }
    $parent = Split-Path -Parent $InstallDir
    if ($parent -and (Split-Path -Leaf $parent) -match 'AdgRmm' -and (Test-Path -LiteralPath $parent) -and -not (Test-PathUnder $DataDir $parent)) {
        if (@(Get-ChildItem -LiteralPath $parent -Force -ErrorAction SilentlyContinue).Count -eq 0 -and -not $DryRun) { Remove-Item -LiteralPath $parent -Force -ErrorAction SilentlyContinue }
    }
}

if ($KeepData) {
    Write-Log ('Keeping ' + $DataDir + ' (config, device identity, logs).')
    # the unpacked native libraries are not data, and they are only useful to the program that was just removed
    Remove-Folder (Join-Path $DataDir 'dotnet-bundle') 'the program cache'
} else {
    Remove-Folder $DataDir 'the data folder'
    # What a person's tray left in their own profile (a log and a small status file).
    foreach ($profileDir in @(Get-ChildItem 'C:\Users' -Directory -Force -ErrorAction SilentlyContinue)) {
        $mine = Join-Path $profileDir.FullName 'AppData\Local\AdgRmm'
        if (Test-Path -LiteralPath $mine) { Remove-Folder $mine ('the tray folder of ' + $profileDir.Name) }
    }
}

# 9. The result, checked against the machine rather than assumed.
if (-not $DryRun) {
    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) { Write-Log ('The service ' + $ServiceName + ' is still registered (marked for deletion).') }
    if ($canDeleteInstall -and (Test-Path -LiteralPath $InstallDir)) { Write-Log ('The install folder ' + $InstallDir + ' still exists.') }
    $stillRunning = Get-InstallProcesses
    if ($stillRunning.Count -gt 0) { Add-Problem ('These programs from the install folder are still running: ' + (($stillRunning.Values | ForEach-Object { $_ }) -join ', ') + '.') }
}

$exitCode = Get-ExitCode $script:Failures $script:PendingReboot
if ($DryRun) { Write-Log 'Dry run finished. Nothing was changed.' }
elseif ($exitCode -eq 0) { Write-Log 'ADG RMM agent removed.' }
elseif ($exitCode -eq 3010) { Write-Log 'ADG RMM agent removed, except for files Windows will delete when the computer restarts. Restart it to finish.' }
else { Write-Log 'ADG RMM agent was NOT fully removed. See the PROBLEM lines above and the log.' }
Write-Log ('Log: ' + $LogPath)
try { Stop-Transcript | Out-Null } catch {}
exit $exitCode
