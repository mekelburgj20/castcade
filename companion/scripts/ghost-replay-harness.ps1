<#
.SYNOPSIS
  A19.2: runs companion/scripts/ghost-replay-harness.mjs (the ghost replay served to the real VPX fork in role
  `match`, on this one PC) and puts back everything a VPX start changes here.

.DESCRIPTION
  The harness itself is the .mjs beside this file (read its header): the real Stream3dHost, the real replay server on
  its worker thread, one real fork instance. This script is what surrounds it. It is match-stream-harness.ps1 with
  another harness, plain Node in place of Electron (nothing in this harness needs Electron), other ports and no ROM
  table; the save-and-restore code is the same, by copy:

  - before: saves the HKCU type-library registration and the editor key of VPX and
    %APPDATA%\VPinballX\BAMViewSettings.xml (bytes and time stamp), lists the folder the fork's exe is in, and reads
    the `vpxExe` the installed Castcade remembers;
  - runs node on the harness script;
  - after, whatever happened: closes every process the harness started and left (WM_CLOSE by PID; its own PID is
    killed only as a last resort), puts the saved things back, imports the owner's canonical type-library registration
    (-CanonicalTypeLib), lists the exe's folder again and says what changed in it, and prints the `vpxExe` the
    installed Castcade remembers (read only) and whether it changed during the run.

  It sends no keyboard or mouse input and never changes the foreground window. Every TCP port is in 48300-48399 on
  127.0.0.1 (match-stream-harness owns 48200-48299). The fork runs from -Exe as it is (a name that does not start with
  VPinballX, so the installed Castcade does not take a test instance for a game); no copy of it is made. The Nudge Test
  table only: no ROM, so no NVRAM is touched. The owner's stock VPX is never started.

  -ClosePid <pid>: used by the harness itself: posts WM_CLOSE to that process's player window and exits.

  -Harness <file.mjs>: another harness beside this file that keeps the same rules, run in place of
  ghost-replay-harness.mjs with the same surroundings (A19.3: ghost-record-harness.mjs, the recorder against the real
  fork; give it -Ports 48400-48499 and its own -Root). -Ports: the loopback ports that harness needs free, checked
  before anything starts. -WatchExe: a second fork build the harness starts (as --watch-exe); its folder is listed
  before and after like -Exe's.

.EXAMPLE
  pwsh -NoProfile -File companion\scripts\ghost-replay-harness.ps1
  pwsh -NoProfile -File companion\scripts\ghost-replay-harness.ps1 -Only turns,again -Turns 20 -TurnMs 6000
  pwsh -NoProfile -File companion\scripts\ghost-replay-harness.ps1 -Harness ghost-record-harness.mjs -Ports 48400-48499 -Root C:\code\repos\castcade-vpx-deps\run\ghost-record -Only record,bye,kill,baseline,replay,list -Turns 8
#>
[CmdletBinding()]
param(
    [int]$ClosePid = 0,
    [string]$Node = 'node',
    [string]$Exe = 'C:\code\repos\castcade-vpx-wt-handoff\build\Release\cchand_GL64.exe',
    [string]$Template = 'C:\code\repos\castcade-vpx-deps\run\smoke.template.ini',
    [string]$Table = 'C:\code\repos\castcade-vpx-deps\run\tables\Nudge Test and Calibration.vpx',
    [string]$Recording = 'C:\code\repos\castcade-vpx-deps\run\recordings\Nudge Test and Calibration.20261116-101234.castrec',
    [string]$Fixture = '',
    [string[]]$Only = @('turns', 'again', 'late', 'reaim', 'skip', 'stall', 'long', 'fixture'),
    [int]$Turns = 20,
    [int]$TurnMs = 6000,
    [string]$Root = 'C:\code\repos\castcade-vpx-deps\run\ghost-replay',
    [string]$CanonicalTypeLib = 'C:\code\repos\castcade-vpx-deps\run\regbackup\hkcu-typelib-before.reg',
    [string]$Label = 'run',
    [string]$Harness = 'ghost-replay-harness.mjs',
    [string]$Ports = '48301,48310-48329,48350-48389',
    [string]$WatchExe = ''
)
$ErrorActionPreference = 'Stop'
# `pwsh -File x.ps1 -Only a,b` hands over ONE string "a,b", not two (only -Command splits it): the list is split here.
$Only = @($Only | ForEach-Object { "$_" -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })

try {
    if ([IntPtr]::Size -ne 8) { throw 'needs a 64-bit PowerShell' }
    Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class HarnessWin {
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
    public class Win { public IntPtr H; public string Title; public string Cls; public bool Visible; }
    public static List<Win> ForPid(uint want) {
        var list = new List<Win>();
        EnumWindows((h, l) => {
            uint pid; GetWindowThreadProcessId(h, out pid);
            if (pid == want) {
                var t = new StringBuilder(512); GetWindowText(h, t, 512);
                var c = new StringBuilder(256); GetClassName(h, c, 256);
                list.Add(new Win { H = h, Title = t.ToString(), Cls = c.ToString(), Visible = IsWindowVisible(h) });
            }
            return true;
        }, IntPtr.Zero);
        return list;
    }
}
'@
} catch { Write-Host "helper type failed to compile or load, nothing started: $_"; exit 1 }

# WM_CLOSE to the player window of one process (as match-test.ps1 closes an instance); the editor frame as a second try.
function Close-Vpx([uint32]$id) {
    $wins = [HarnessWin]::ForPid($id)
    $pl = $wins | Where-Object { $_.Title -eq 'Visual Pinball Player' } | Select-Object -First 1
    if ($pl) { [void][HarnessWin]::PostMessage($pl.H, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero); return $true }
    $posted = $false
    foreach ($w in ($wins | Where-Object Visible)) { [void][HarnessWin]::PostMessage($w.H, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero); $posted = $true }
    return $posted
}

if ($ClosePid -gt 0) {
    # Only a process that runs the fork's test exe is ever touched.
    $p = Get-Process -Id $ClosePid -ErrorAction SilentlyContinue
    if (-not $p) { exit 0 }
    if ($p.Path -and ((Split-Path -Leaf $p.Path) -match '^VPinballX')) { Write-Host "PID $ClosePid is a VPinballX process, not a test instance: left alone"; exit 2 }
    if (Close-Vpx ([uint32]$ClosePid)) { exit 0 } else { exit 1 }
}

# ---------------------------------------------------------------- preconditions
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not [IO.Path]::IsPathRooted($Harness)) { $Harness = Join-Path $Here $Harness }
$HarnessName = [IO.Path]::GetFileNameWithoutExtension($Harness)
$Companion = Split-Path -Parent $Here
function Fail([string]$m) { Write-Host "ghost-replay-harness.ps1: $m"; exit 1 }
if (-not $Fixture) { $Fixture = Join-Path (Split-Path -Parent $Companion) 'fixtures\ghost\nudge-test.castrec' }
$NodeExe = (Get-Command $Node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $NodeExe) { Fail "node was not found ($Node)" }
$Exes = @($Exe); if ($WatchExe) { $Exes += $WatchExe }
foreach ($f in @($Exes) + @($Template, $Harness, $Table, $Recording, $Fixture, $CanonicalTypeLib)) { if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { Fail "missing file: $f" } }
foreach ($f in $Exes) { if ((Split-Path -Leaf $f) -match '^VPinballX') { Fail 'the fork must run under a name that does not start with VPinballX (the installed Castcade would take the instances for games)' } }
foreach ($f in @('dist\main\stream3d-host.js', 'dist\ghost\replay.js', 'dist\ghost\replay-worker.js', 'dist\ghost\replay-server.js', 'dist\ghost\recorder-host.js', 'dist\ghost\recorder-worker.js')) { if (-not (Test-Path -LiteralPath (Join-Path $Companion $f))) { Fail "the companion is not built ($f): run 'npm run build' in the repo first" } }
# "48301,48310-48329": single ports and ranges, every one inside the harnesses' 48200-48499.
$PortList = @(foreach ($part in ($Ports -split ',')) { $ab = @($part.Trim() -split '-' | ForEach-Object { [int]$_ }); if ($ab.Count -eq 2) { $ab[0]..$ab[1] } else { $ab[0] } })
foreach ($port in $PortList) { if ($port -lt 48200 -or $port -gt 48499) { Fail "port $port is outside 48200-48499" } }
foreach ($port in $PortList) {
    $l = $null
    try { $l = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $port); $l.Start(); $l.Stop() }
    catch { Fail "port $port is not free on 127.0.0.1 ($($_.Exception.Message))" }
}
if (Test-Path -LiteralPath $Root) {
    Get-ChildItem -LiteralPath $Root -Filter 'pids.json' -Recurse -Depth 1 -ErrorAction SilentlyContinue | ForEach-Object {
        foreach ($e in @(Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json)) {
            $pr = Get-Process -Id $e.pid -ErrorAction SilentlyContinue
            if ($pr -and $pr.Path -eq $e.exe) { Fail "an earlier run still has a live process: PID $($e.pid) ($($_.FullName))" }
        }
    }
}
$Run = Join-Path $Root ("{0}-{1}" -f (Get-Date -Format 'yyyyMMdd-HHmmss'), $Label)
New-Item -ItemType Directory -Force $Run, "$Run\regbackup" | Out-Null
$LogFile = Join-Path $Run 'driver.log'
function Log([string]$m) { $line = "[{0:HH:mm:ss.fff}] {1}" -f (Get-Date), $m; Write-Host $line; try { Add-Content -LiteralPath $LogFile -Value $line } catch {} }

# ---------------------------------------------------------------- what a VPX start changes on this PC: saved
$RegDir = Join-Path $Run 'regbackup'
$RegKeys = [ordered]@{
    'typelib' = 'HKCU\Software\Classes\TypeLib\{384DF69D-3592-4041-848D-9A2D5CD081A0}'
    'editor'  = 'HKCU\Software\Visual Pinball\VP10\Editor'
}
function Export-Key([string]$key, [string]$file) {
    Remove-Item -LiteralPath $file -ErrorAction SilentlyContinue
    & reg.exe export $key $file /y *> $null
    return ($LASTEXITCODE -eq 0)
}
$regBefore = @{}; foreach ($n in $RegKeys.Keys) { $regBefore[$n] = Export-Key $RegKeys[$n] (Join-Path $RegDir "$n-before.reg") }
function Restore-Reg {
    $allOk = $true
    foreach ($n in $RegKeys.Keys) {
        $key = $RegKeys[$n]; $b = Join-Path $RegDir "$n-before.reg"; $a = Join-Path $RegDir "$n-after.reg"
        $existsNow = Export-Key $key $a
        if ($regBefore[$n]) {
            if ($existsNow -and ((Get-FileHash -LiteralPath $a).Hash -eq (Get-FileHash -LiteralPath $b).Hash)) { Log "registry ${n}: unchanged"; continue }
            Log "registry ${n}: changed by the run, restoring"
            if ($existsNow) { & reg.exe delete $key /f *> $null }
            & reg.exe import $b *> $null
            $again = Export-Key $key (Join-Path $RegDir "$n-restored.reg")
            $same = $again -and ((Get-FileHash -LiteralPath (Join-Path $RegDir "$n-restored.reg")).Hash -eq (Get-FileHash -LiteralPath $b).Hash)
            Log ("registry ${n}: restored, verified identical = {0}" -f $same); if (-not $same) { $allOk = $false }
        } elseif ($existsNow) {
            & reg.exe delete $key /f *> $null
            Log ("registry ${n}: created by the run, deleted (exit {0})" -f $LASTEXITCODE); if ($LASTEXITCODE -ne 0) { $allOk = $false }
        } else { Log "registry ${n}: absent before and after" }
    }
    $allOk
}
$BamXml = Join-Path $env:APPDATA 'VPinballX\BAMViewSettings.xml'
$BamBak = Join-Path $RegDir 'BAMViewSettings.xml.before'
$bamExisted = Test-Path -LiteralPath $BamXml
if ($bamExisted) { Copy-Item -LiteralPath $BamXml -Destination $BamBak -Force; $bamTime = (Get-Item -LiteralPath $BamXml).LastWriteTimeUtc }
function Restore-Bam {
    if ($bamExisted -and (Test-Path -LiteralPath $BamXml)) {
        if ((Get-FileHash -LiteralPath $BamXml).Hash -ne (Get-FileHash -LiteralPath $BamBak).Hash -or (Get-Item -LiteralPath $BamXml).LastWriteTimeUtc -ne $bamTime) {
            Copy-Item -LiteralPath $BamBak -Destination $BamXml -Force; (Get-Item -LiteralPath $BamXml).LastWriteTimeUtc = $bamTime
            Log 'BAMViewSettings.xml: rewritten by the run, original bytes and timestamp restored'
        } else { Log 'BAMViewSettings.xml: unchanged' }
        return ((Get-FileHash -LiteralPath $BamXml).Hash -eq (Get-FileHash -LiteralPath $BamBak).Hash)
    } elseif ($bamExisted) { Copy-Item -LiteralPath $BamBak -Destination $BamXml -Force; Log 'BAMViewSettings.xml: was deleted, restored'; return $true }
    elseif (Test-Path -LiteralPath $BamXml) { Remove-Item -LiteralPath $BamXml -Force; Log 'BAMViewSettings.xml: created by the run, removed'; return $true }
    return $true
}
# What is in the fork's folder, and what the installed Castcade remembers as its VPX: looked at before and after.
$ExeDirs = @($Exes | ForEach-Object { Split-Path -Parent $_ } | Select-Object -Unique)
$ExeDir = $ExeDirs -join ' and '
function Get-ExeDirList { @(foreach ($d in $ExeDirs) { Get-ChildItem -LiteralPath $d -File -ErrorAction SilentlyContinue | Sort-Object Name | ForEach-Object { '{0}|{1}|{2:o}' -f $(if ($ExeDirs.Count -gt 1) { $_.FullName } else { $_.Name }), $_.Length, $_.LastWriteTimeUtc } }) }
$exeDirBefore = Get-ExeDirList
$exeDirBefore | Set-Content -LiteralPath (Join-Path $Run 'exe-folder-before.txt')
function Get-InstalledVpxExe {
    $settings = Join-Path $env:APPDATA 'Castcade\settings.json'
    if (-not (Test-Path -LiteralPath $settings)) { return '(the installed Castcade has no settings.json)' }
    try { return [string]((Get-Content -LiteralPath $settings -Raw | ConvertFrom-Json).vpxExe) } catch { return "(could not read settings.json: $_)" }
}
$vpxExeBefore = Get-InstalledVpxExe

# ---------------------------------------------------------------- run
$code = 99; $cleanOk = $true; $regOk = $true; $bamOk = $true; $canonOk = $true; $dirOk = $true
try {
    Log "run folder $Run; groups: $($Only -join ', '); the fork's folder $ExeDir holds $($exeDirBefore.Count) files; the installed Castcade's vpxExe before the run (read only): $vpxExeBefore"
    Log ("other VPX processes (left alone): {0}" -f ((Get-Process -Name 'VPinballX*' -ErrorAction SilentlyContinue | ForEach-Object Id) -join ','))
    $psi = [Diagnostics.ProcessStartInfo]::new($NodeExe)
    $psi.UseShellExecute = $false
    $psi.WorkingDirectory = $Companion
    foreach ($a in @($Harness, '--out', $Run, '--exe', $Exe, '--template', $Template, '--table', $Table, '--recording', $Recording, '--fixture', $Fixture, '--closer', $MyInvocation.MyCommand.Path, '--only', ($Only -join ','), '--turns', "$Turns", '--turn-ms', "$TurnMs")) { $psi.ArgumentList.Add($a) }
    if ($WatchExe) { $psi.ArgumentList.Add('--watch-exe'); $psi.ArgumentList.Add($WatchExe) }
    foreach ($k in @($psi.Environment.Keys | Where-Object { $_ -like 'CASTCADE_*' -or $_ -eq 'ELECTRON_RUN_AS_NODE' })) { [void]$psi.Environment.Remove($k) }
    Log "start: `"$NodeExe`" `"$Harness`" --out `"$Run`" --only $($Only -join ',') --turns $Turns --turn-ms $TurnMs"
    $proc = [Diagnostics.Process]::Start($psi)
    $proc.WaitForExit()
    $code = $proc.ExitCode
    Log "the harness exited with code $code"
} catch {
    Log "FAILED: $_"
} finally {
    # Whatever the harness left running: its own processes only (the exe it started them from, by PID).
    try {
        $pidsFile = Join-Path $Run 'pids.json'
        if (Test-Path -LiteralPath $pidsFile) {
            $mine = @(Get-Content -LiteralPath $pidsFile -Raw | ConvertFrom-Json)
            $alive = @()
            foreach ($e in $mine) { $pr = Get-Process -Id $e.pid -ErrorAction SilentlyContinue; if ($pr -and $pr.Path -eq $e.exe) { $alive += , $pr } }
            foreach ($pr in $alive) { Log "PID $($pr.Id) ($($pr.Path)) is still running: WM_CLOSE"; [void](Close-Vpx ([uint32]$pr.Id)) }
            foreach ($pr in $alive) {
                if (-not $pr.WaitForExit(25000)) {
                    $cleanOk = $false
                    Log "PID $($pr.Id) did not exit; last resort: killing the harness's own process"
                    try { Stop-Process -Id $pr.Id -Force; [void]$pr.WaitForExit(10000) } catch { Log "kill failed: $_" }
                }
            }
            Log ("test processes left: {0}" -f (@($mine | Where-Object { $pr = Get-Process -Id $_.pid -ErrorAction SilentlyContinue; $pr -and $pr.Path -eq $_.exe }).Count))
        }
    } catch { $cleanOk = $false; Log "cleanup error: $_" }
    try { $regOk = Restore-Reg } catch { $regOk = $false; Log "registry restore error: $_" }
    try { $bamOk = Restore-Bam } catch { $bamOk = $false; Log "BAM restore error: $_" }
    # The owner's own registration, whatever this run found when it began (it can have been another test build's).
    try {
        & reg.exe import $CanonicalTypeLib *> $null
        $canonOk = ($LASTEXITCODE -eq 0)
        $win64 = (Get-ItemProperty -Path 'Registry::HKEY_CURRENT_USER\Software\Classes\TypeLib\{384DF69D-3592-4041-848D-9A2D5CD081A0}\1.0\0\win64' -ErrorAction SilentlyContinue).'(default)'
        Log "type library: canonical registration imported (exit $LASTEXITCODE); win64 = $win64"
    } catch { $canonOk = $false; Log "canonical type-library import error: $_" }
    try {
        $exeDirAfter = Get-ExeDirList
        $exeDirAfter | Set-Content -LiteralPath (Join-Path $Run 'exe-folder-after.txt')
        # A file that came or went is the failure (an exe copy left behind); one VPX wrote to again (a log) is only said.
        $names = @(Compare-Object -ReferenceObject @($exeDirBefore | ForEach-Object { ($_ -split '\|')[0] }) -DifferenceObject @($exeDirAfter | ForEach-Object { ($_ -split '\|')[0] }))
        $diff = @(Compare-Object -ReferenceObject $exeDirBefore -DifferenceObject $exeDirAfter)
        $dirOk = ($names.Count -eq 0)
        if ($diff.Count -eq 0) { Log "the fork's folder ${ExeDir}: the same $($exeDirAfter.Count) files before and after (name, size, time)" }
        else {
            Log ("the fork's folder ${ExeDir}: {0}" -f $(if ($dirOk) { 'the same file names before and after; written to during the run:' } else { 'FILES CAME OR WENT during the run:' }))
            foreach ($d in $diff) { Log ("    {0} {1}" -f $d.SideIndicator, $d.InputObject) }
        }
    } catch { $dirOk = $false; Log "could not compare the fork's folder: $_" }
    $vpxExeAfter = Get-InstalledVpxExe
    Log ("the installed Castcade's vpxExe (read only): {0}; {1}" -f $vpxExeAfter, $(if ($vpxExeAfter -eq $vpxExeBefore) { 'unchanged during the run' } else { "CHANGED during the run (it was $vpxExeBefore)" }))
    Log ("cleanup: test processes clean={0}, registry restored={1}, BAMViewSettings restored={2}, canonical type library imported={3}, the fork's folder unchanged={4}" -f $cleanOk, $regOk, $bamOk, $canonOk, $dirOk)
}
$Title = $(if ($HarnessName -eq 'ghost-replay-harness') { 'GHOST REPLAY HARNESS' } else { $HarnessName.ToUpperInvariant() })
if ($code -eq 0 -and $cleanOk -and $regOk -and $bamOk -and $canonOk -and $dirOk) { Log "$Title OK"; exit 0 }
Log "$Title FAILED (harness exit code $code)"; exit 1
