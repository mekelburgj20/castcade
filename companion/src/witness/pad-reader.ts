/**
 * Reads the XInput pad VPX reads, beside VPX, for the held-tilt check (`nudge.ts`). Windows answers any number of
 * programs, so nothing in VPX changes; the outside reading matched VPX's own to 0.011 of full scale (2026-12-26).
 *
 * One Windows PowerShell with a little C#, as `media/focus-watch.ts`, because the Witness edition ships no helper exe.
 * It reads every 4 ms, writes a line four times a second, and leaves when its stdin closes.
 */
import { spawn } from 'node:child_process';
import type { PadBatch } from './nudge.js';

export interface PadReader {
  stop(): void;
}

export type StartPadReader = (onBatch: (b: PadBatch) => void, onEnd: (why: string) => void) => PadReader;

/** One line of the reader's output, or null for anything else. */
export function parsePadLine(line: string): PadBatch | null {
  const text = line.trim();
  if (!text.startsWith('{')) return null;
  try {
    const v = JSON.parse(text) as { t?: unknown; on?: unknown; s?: unknown };
    if (typeof v.t !== 'number' || !Array.isArray(v.s)) return null;
    const samples = v.s.flatMap((r: unknown) =>
      Array.isArray(r) && r.length === 8 && r.every((n) => typeof n === 'number')
        ? [{ t: r[0] as number, lx: r[1] as number, ly: r[2] as number, rx: r[3] as number, ry: r[4] as number, buttons: r[5] as number, lt: r[6] as number, rt: r[7] as number }]
        : [],
    );
    return { t: v.t, connected: v.on === true, samples };
  } catch {
    return null;
  }
}

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class CastcadePad {
  [StructLayout(LayoutKind.Sequential)]
  struct State { public uint Packet; public ushort Buttons; public byte LT, RT; public short LX, LY, RX, RY; }
  [DllImport("xinput1_4.dll")] static extern uint XInputGetState(uint index, out State state);
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);

  static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
  static string Now() { return (DateTime.UtcNow - Epoch).TotalMilliseconds.ToString("F1", CultureInfo.InvariantCulture); }

  public static void Run() {
    var reader = new Thread(() => { try { while (Console.In.ReadLine() != null) { } } catch { } Environment.Exit(0); });
    reader.IsBackground = true;
    reader.Start();
    timeBeginPeriod(1);
    int pad = -1;
    uint last = 0;
    var line = new StringBuilder();
    while (true) {
      State s = new State();
      // The first pad that answers, as VPX picks it. An empty slot is slow to ask, so not often.
      if (pad < 0) {
        for (uint i = 0; i < 4 && pad < 0; i++) if (XInputGetState(i, out s) == 0) pad = (int)i;
        if (pad < 0) {
          Console.Out.WriteLine("{\"t\":" + Now() + ",\"on\":false,\"s\":[]}");
          Console.Out.Flush();
          Thread.Sleep(2000);
          continue;
        }
      }
      line.Length = 0;
      bool first = true;
      for (int start = Environment.TickCount; Environment.TickCount - start < 250; Thread.Sleep(4)) {
        if (XInputGetState((uint)pad, out s) != 0) { pad = -1; break; }
        if (!first && s.Packet == last) continue;
        if (!first) line.Append(',');
        first = false;
        last = s.Packet;
        line.Append('[').Append(Now()).Append(',').Append(s.LX).Append(',').Append(s.LY).Append(',').Append(s.RX).Append(',').Append(s.RY)
          .Append(',').Append(s.Buttons).Append(',').Append(s.LT).Append(',').Append(s.RT).Append(']');
      }
      Console.Out.WriteLine("{\"t\":" + Now() + ",\"on\":" + (pad < 0 ? "false" : "true") + ",\"s\":[" + line + "]}");
      Console.Out.Flush();
    }
  }
}
'@
[CastcadePad]::Run()
`;

/** Start reading (Windows only). `onEnd` fires once, when the reader stopped without being asked to. */
export const startPadReader: StartPadReader = (onBatch, onEnd) => {
  const encoded = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stopped = false;
  let carry = '';
  let err = '';
  const end = (why: string): void => {
    if (!stopped) onEnd(why);
    stopped = true;
  };
  ps.stdout.on('data', (b: Buffer) => {
    const parts = (carry + b.toString('utf8')).split(/\r?\n/);
    carry = parts.pop() ?? '';
    for (const p of parts) {
      const batch = parsePadLine(p);
      if (batch && !stopped) onBatch(batch);
    }
  });
  ps.stderr.on('data', (b: Buffer) => (err = (err + b.toString('utf8')).slice(-500)));
  ps.stdin.on('error', () => {});
  ps.on('error', (e) => end(e.message));
  ps.on('close', (code) => end(`exit ${code}${err.trim() ? `: ${err.trim()}` : ''}`));
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      ps.stdin.end();
      setTimeout(() => {
        if (ps.exitCode === null) ps.kill();
      }, 2000).unref();
    },
  };
};
