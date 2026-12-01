# Tests for agents/windows/AdgRmm.Agent/scripts/uninstall.ps1 that need no administrator rights and change nothing outside a temp folder:
# a parse check, the helper functions, a dry run's refusal to act without rights, and the file being ASCII.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File agents/tests/uninstall-tests.ps1
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot '..\windows\AdgRmm.Agent\scripts\uninstall.ps1'
$script = (Resolve-Path $script).Path
$failed = 0
function Check([string]$Name, [bool]$Ok) {
    if ($Ok) { Write-Host ('pass  ' + $Name) } else { Write-Host ('FAIL  ' + $Name); $script:failed++ }
}

# Parse check
$errors = $null
[void][System.Management.Automation.Language.Parser]::ParseFile($script, [ref]$null, [ref]$errors)
Check 'uninstall.ps1 parses without errors' (-not $errors -or $errors.Count -eq 0)
$bytes = [IO.File]::ReadAllBytes($script)
Check 'uninstall.ps1 is plain ASCII (Windows PowerShell 5.1 reads a BOM-less file as ANSI)' (-not ($bytes | Where-Object { $_ -gt 127 }))

# Load the helpers only
. $script -LibraryOnly

Check 'Test-PathUnder: a file inside the folder' (Test-PathUnder 'C:\Program Files\AdgRmm\Agent\AdgRmm.Agent.exe' 'C:\Program Files\AdgRmm\Agent')
Check 'Test-PathUnder: case and separators do not matter' (Test-PathUnder 'c:/program files/adgrmm/agent/x.exe' 'C:\Program Files\AdgRmm\Agent\')
Check 'Test-PathUnder: the folder itself counts' (Test-PathUnder 'C:\a\b' 'C:\a\b')
Check 'Test-PathUnder: a sibling with the same prefix does not' (-not (Test-PathUnder 'C:\Program Files\AdgRmm\Agent2\x.exe' 'C:\Program Files\AdgRmm\Agent'))
Check 'Test-PathUnder: empty input is false' (-not (Test-PathUnder '' 'C:\a') -and -not (Test-PathUnder 'C:\a' ''))

Check 'Get-ImageDirectory: quoted path with spaces' ((Get-ImageDirectory '"C:\Program Files\AdgRmm\Agent\AdgRmm.Agent.exe"') -eq 'C:\Program Files\AdgRmm\Agent')
Check 'Get-ImageDirectory: quoted path with arguments' ((Get-ImageDirectory '"C:\Program Files\AdgRmm\Agent\AdgRmm.Agent.exe" --x') -eq 'C:\Program Files\AdgRmm\Agent')
Check 'Get-ImageDirectory: unquoted path' ((Get-ImageDirectory 'C:\AdgRmm\AdgRmm.Agent.exe') -eq 'C:\AdgRmm')
Check 'Get-ImageDirectory: nothing gives nothing' ((Get-ImageDirectory '') -eq '' -and (Get-ImageDirectory $null) -eq '')

$pf = 'C:\Program Files'; $win = 'C:\Windows'
Check 'Test-SafeInstallDir: the usual folder' (Test-SafeInstallDir 'C:\Program Files\AdgRmm\Agent' $pf $win)
Check 'Test-SafeInstallDir: a drive root is refused' (-not (Test-SafeInstallDir 'C:\' $pf $win) -and -not (Test-SafeInstallDir 'C:' $pf $win))
Check 'Test-SafeInstallDir: Program Files itself is refused' (-not (Test-SafeInstallDir 'C:\Program Files' $pf $win))
Check 'Test-SafeInstallDir: the Windows folder and things in it are refused' (-not (Test-SafeInstallDir 'C:\Windows' $pf $win) -and -not (Test-SafeInstallDir 'C:\Windows\System32\AdgRmm' $pf $win))
Check 'Test-SafeInstallDir: an unrelated folder is refused' (-not (Test-SafeInstallDir 'C:\Users\bob\Documents' $pf $win))
Check 'Test-SafeInstallDir: a folder with the agent program in it is accepted' (& {
    $d = Join-Path ([IO.Path]::GetTempPath()) ('prog-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $d | Out-Null; Set-Content (Join-Path $d 'AdgRmm.Agent.exe') 'x'
    $r = Test-SafeInstallDir $d $pf $win
    Remove-Item -Recurse -Force $d
    $r })

Check 'Get-ExitCode: clean is 0, restart is 3010, a failure is 1 and wins' ((Get-ExitCode 0 0) -eq 0 -and (Get-ExitCode 0 2) -eq 3010 -and (Get-ExitCode 1 0) -eq 1 -and (Get-ExitCode 2 2) -eq 1)

# Retry: succeeds on the third try; gives up and says so; runs the between-step
$script:n = 0
Check 'Invoke-WithRetry: works after two failures' ((Invoke-WithRetry { $script:n++; if ($script:n -lt 3) { throw 'locked' } } 5 10) -and $script:n -eq 3)
$script:n = 0
Check 'Invoke-WithRetry: gives up after the attempts' ((-not (Invoke-WithRetry { $script:n++; throw 'locked' } 3 10)) -and $script:n -eq 3)
$script:b = 0
[void](Invoke-WithRetry { throw 'x' } 3 10 { $script:b++ })
Check 'Invoke-WithRetry: runs the between-step before each new try' ($script:b -eq 2)

# Remove-Tree on a real tree, including a file held open (locked) for the whole time
$root = Join-Path ([IO.Path]::GetTempPath()) ('rmtree-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path (Join-Path $root 'a\b') -Force | Out-Null
Set-Content (Join-Path $root 'a\b\one.txt') '1'; Set-Content (Join-Path $root 'two.txt') '2'
Check 'Remove-Tree: removes a plain tree and returns nothing left' ((@(Remove-Tree $root 3 10).Count -eq 0) -and -not (Test-Path $root))
Check 'Remove-Tree: a missing folder is not an error' (@(Remove-Tree $root 3 10).Count -eq 0)

$root = Join-Path ([IO.Path]::GetTempPath()) ('rmtree-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path (Join-Path $root 'a') -Force | Out-Null
$locked = Join-Path $root 'a\locked.dll'; Set-Content $locked 'x'; Set-Content (Join-Path $root 'free.txt') 'x'
$hold = [IO.File]::Open($locked, 'Open', 'Read', 'None')
$left = @(Remove-Tree $root 2 50)
Check 'Remove-Tree: a locked file is reported (files first, the root last) for deletion at restart' ($left.Count -ge 3 -and $left[0].EndsWith('locked.dll') -and $left[$left.Count - 1] -eq $root)
Check 'Remove-Tree: what was not locked is gone' (-not (Test-Path (Join-Path $root 'free.txt')))
$hold.Dispose()
Check 'Remove-Tree: once the lock is released the same call finishes the job' ((@(Remove-Tree $root 2 50).Count -eq 0) -and -not (Test-Path $root))

# Without administrator rights and with -NoElevate the script says so and exits 5. Only when this session is not elevated.
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script -NoElevate -DryRun | Out-Null
    Check 'not administrator with -NoElevate: exit code 5' ($LASTEXITCODE -eq 5)
} else {
    Write-Host 'skip  the not-administrator exit code (this session is elevated)'
}

if ($failed -gt 0) { Write-Host ($failed.ToString() + ' FAILED'); exit 1 }
Write-Host 'ALL PASSED'
