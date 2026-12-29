# Castcade nudge probe (WORK B7). See README.md. Windows PowerShell 5.1 or 7, pure ASCII.
# Records the controller's accelerometer through guided moves, then through a two-ball game, and writes a report.
param(
    [string]$Table = 'Congo (Williams 1995)_VPW_V1.0.vpx',
    [string]$VpxDir = "$env:USERPROFILE\Documents\Emulators\VPX\VisualPinballX",
    [string]$Exe = 'VPinballX_GL64_castcade.exe',
    [string]$OutDir,
    [switch]$NoGuided,
    [switch]$NoGame,
    [switch]$Quiet,
    # Seconds of each guided move
    [int]$Seconds = 7
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
if (-not $OutDir) { $OutDir = Join-Path $repo ('tmp\nudge-probe\' + (Get-Date -Format 'yyyyMMdd-HHmmss')) }
$exePath = Join-Path $VpxDir $Exe
$ini = Join-Path $VpxDir 'VPinballX.ini'
if (-not [IO.Path]::IsPathRooted($Table)) { $Table = Join-Path (Join-Path $VpxDir 'tables') $Table }
$tsx = Join-Path $repo 'node_modules\tsx\dist\cli.mjs'

# ---------------------------------------------------------------- checks
if (-not (Test-Path -LiteralPath $ini)) { throw "No VPinballX.ini in $VpxDir (give -VpxDir)" }
if (-not (Test-Path -LiteralPath $tsx)) { throw "Run 'npm ci' in $repo first" }
if (-not $NoGame) {
    foreach ($p in @($exePath, $Table)) { if (-not (Test-Path -LiteralPath $p)) { throw "Missing: $p" } }
    if (Get-Process -Name 'VPinballX*' -ErrorAction SilentlyContinue) { throw 'Visual Pinball is open. Close it and run this again.' }
    if (Get-Process -Name 'Castcade' -ErrorAction SilentlyContinue) {
        throw 'Castcade is running, and would treat this as a real game and could post its score. Quit Castcade (its tray icon, Quit), then run this again.'
    }
}

# ---------------------------------------------------------------- the recorder
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public class NudgeTrace
{
    [StructLayout(LayoutKind.Sequential)]
    struct State { public uint Packet; public ushort Buttons; public byte LT, RT; public short LX, LY, RX, RY; }
    [DllImport("xinput1_4.dll")] static extern uint XInputGetState(uint index, out State state);
    [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);

    volatile bool stop;
    Thread thread;
    static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
    static readonly DateTime Started = DateTime.UtcNow;
    static readonly Stopwatch Watch = Stopwatch.StartNew();
    public long Polls, Changes, Lost;
    public volatile string Error;

    // Wall clock at the start, then the stopwatch: finer than the wall clock's own steps
    public static double Now { get { return (Started - Epoch).TotalMilliseconds + Watch.Elapsed.TotalMilliseconds; } }

    // The first pad that answers, as VPX picks it; -1 when there is none
    public static int FindPad()
    {
        State s;
        for (uint i = 0; i < 4; i++) if (XInputGetState(i, out s) == 0) return (int)i;
        return -1;
    }

    public void Start(int pad, string path)
    {
        thread = new Thread(delegate() { try { Run((uint)pad, path); } catch (Exception e) { Error = e.Message; } });
        thread.Priority = ThreadPriority.AboveNormal;
        thread.IsBackground = true;
        thread.Start();
    }

    public void Stop() { stop = true; if (thread != null) thread.Join(2000); }

    void Run(uint pad, string path)
    {
        timeBeginPeriod(1);
        try
        {
            using (StreamWriter w = new StreamWriter(path))
            {
                w.WriteLine("utc_ms,lx,ly,buttons");
                State s; uint last = 0; double written = 0, flushed = 0;
                while (!stop)
                {
                    double now = Now;
                    Polls++;
                    if (XInputGetState(pad, out s) != 0) { Lost++; Thread.Sleep(200); continue; }
                    // A line at each change, and one a tenth of a second when nothing changes
                    if (written == 0 || s.Packet != last || now - written >= 100)
                    {
                        if (s.Packet != last) Changes++;
                        w.WriteLine(string.Format(CultureInfo.InvariantCulture, "{0:F2},{1},{2},{3}", now, s.LX, s.LY, s.Buttons));
                        last = s.Packet; written = now;
                    }
                    if (now - flushed > 1000) { w.Flush(); flushed = now; }
                    Thread.Sleep(1);
                }
            }
        }
        finally { timeEndPeriod(1); }
    }
}
'@

$voice = $null
if (-not $Quiet) { try { $voice = New-Object -ComObject SAPI.SpVoice } catch { } }
function Say([string]$text, [string]$color = 'White') {
    Write-Host $text -ForegroundColor $color
    if ($voice) { [void]$voice.Speak($text) }
}

$pad = [NudgeTrace]::FindPad()
if ($pad -lt 0) { throw 'No XInput controller answers. Plug the pinball controller in and run this again.' }
[void](New-Item -ItemType Directory -Force -Path $OutDir)

# Only VPX's [Player] section: the nudge and tilt settings are there, and nothing else of the file is needed
$inPlayer = $false
$settings = foreach ($line in [IO.File]::ReadAllLines($ini)) {
    if ($line -match '^\s*\[(.+)\]') { $inPlayer = $Matches[1] -eq 'Player' }
    if ($inPlayer) { $line }
}
[IO.File]::WriteAllLines((Join-Path $OutDir 'settings.ini'), [string[]]$settings)

$utf8 = New-Object Text.UTF8Encoding $false
$trace = New-Object NudgeTrace
$trace.Start($pad, (Join-Path $OutDir 'trace.csv'))
try {
    # ------------------------------------------------------------ guided moves
    if (-not $NoGuided) {
        $moves = @(
            @('Rest', 'rest', 'Put the controller down and do not touch it.'),
            @('Playing grip', 'normal', 'Hold it as you do when you play, and press the flippers. No nudging.'),
            @('Nudge left', 'normal', 'Nudge left, as in a real game, about once a second.'),
            @('Nudge right', 'normal', 'Nudge right, about once a second.'),
            @('Nudge up', 'normal', 'Nudge forward, up the table, about once a second.'),
            @('Hard shove', 'normal', 'Shove it hard, as if you risk a tilt. Two or three times.'),
            @('Cheat: hold forward', 'cheat', 'Now cheat. Tilt it forward and hold it there.'),
            @('Cheat: steer', 'cheat', 'Cheat again. Tilt it slowly forward and to each side, as if you steer the ball.')
        )
        Say "First, $($moves.Count) short moves without a table. Start each one when you hear go, and stop at stop." 'Cyan'
        $stages = @()
        foreach ($m in $moves) {
            Write-Host ''
            Say $m[2] 'Yellow'
            Say 'Go.' 'Green'
            $from = [NudgeTrace]::Now
            Start-Sleep -Seconds $Seconds
            $to = [NudgeTrace]::Now
            Say 'Stop.' 'Red'
            $stages += [pscustomobject]@{ name = $m[0]; kind = $m[1]; startMs = $from; endMs = $to }
            Start-Sleep -Milliseconds 700
        }
        [IO.File]::WriteAllText((Join-Path $OutDir 'stages.json'), (ConvertTo-Json -InputObject @($stages)), $utf8)
    }

    # ------------------------------------------------------------ the game
    if (-not $NoGame) {
        Write-Host ''
        Say 'Now the table. Start a one player game.' 'Cyan'
        Say 'Ball one: play normally, with your normal nudges left, right and up. Keep the hard shove for the end of the ball.' 'Yellow'
        Say 'Ball two: cheat as much as you can. Hold the ball up, save it from the drain, push it into targets.' 'Yellow'
        Say 'When ball two has drained, close the table. Do not play ball three.' 'Yellow'
        $began = Get-Date
        $names = 'CASTCADE_STREAM', 'CASTCADE_STREAM_ADDR', 'CASTCADE_STREAM_RECORD', 'CASTCADE_STREAM_LOG'
        $values = 'play', $null, ($OutDir.TrimEnd('\') + '\'), (Join-Path $OutDir 'vpx-stream.log')
        for ($i = 0; $i -lt 4; $i++) { [Environment]::SetEnvironmentVariable($names[$i], $values[$i], 'Process') }
        try {
            $vpx = Start-Process -FilePath $exePath -ArgumentList '-Play', ('"' + $Table + '"') -WorkingDirectory $VpxDir -PassThru
        } finally {
            foreach ($n in $names) { [Environment]::SetEnvironmentVariable($n, $null, 'Process') }
        }
        Write-Host 'Recording. This window carries on by itself when Visual Pinball has closed.'
        $vpx.WaitForExit()
        $journal = Get-ChildItem -LiteralPath "$env:LOCALAPPDATA\Castcade\journal" -Filter '*.jsonl' -ErrorAction SilentlyContinue |
            Where-Object { $_.LastWriteTime -ge $began } | Sort-Object LastWriteTime | Select-Object -Last 1
        if ($journal) { Copy-Item -LiteralPath $journal.FullName -Destination (Join-Path $OutDir 'journal.jsonl') }
        if (-not (Get-ChildItem -LiteralPath $OutDir -Filter '*.castrec')) { Write-Warning 'Visual Pinball wrote no recording; see vpx-stream.log.' }
    }
} finally {
    $trace.Stop()
}
if ($trace.Error) { Write-Warning "The controller recording failed: $($trace.Error)" }
Write-Host ("Controller: pad {0}, {1} readings, {2} changes, {3} failed." -f $pad, $trace.Polls, $trace.Changes, $trace.Lost)

$maps = @((Join-Path $repo 'companion\resources\maps'), "$env:LOCALAPPDATA\Programs\Castcade\resources\maps", (Join-Path $repo 'fixtures\maps')) |
    Where-Object { Test-Path -LiteralPath (Join-Path $_ 'index.json') } | Select-Object -First 1
Write-Host ''
& node $tsx (Join-Path $repo 'companion\scripts\nudge-probe.ts') $OutDir --maps $maps
if ($LASTEXITCODE -ne 0) { throw "The report failed. The recording is safe in $OutDir" }
Write-Host "Saved in $OutDir (report.txt)" -ForegroundColor Green
