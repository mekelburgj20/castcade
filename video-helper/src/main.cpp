// castcade-video: the native spectator-video helper (WORK D10.1, ADR 0010; docs/design/spectator-video-native.md §3,
// §6). A libwebrtc peer per remote player with our libavcodec H.264 encoder (NVENC → AMF → QSV → x264) and decoder
// (cuvid → D3D11VA → software) plugged in; frames come and go through the shared-memory rings of
// include/castcade_frame_ring.h; the companion drives it over stdin / stdout in JSON lines (README.md, §6.2).
//
//   castcade-video.exe                      the stdio protocol (the companion spawns it this way)
//   castcade-video.exe --version | --probe | --bench [...] | --ring-selftest | --loopback-selftest [--seconds 5] | --controller-selftest
//                      | --restart-selftest | --wgc-selftest [--pid n | --title "..." | --screen "A,B"] [--seconds 5]
//                      | --window-selftest [--seconds 5] [--warp]
//                      | --test-window <title> [...] | --ring-watch role:token[,...] [--seconds n]   (I11.5.2 test tools)
//
// Exit codes as the audio helper: 0 normal (also after `quit` or stdin EOF), 2 the helper cannot run here (no
// H.264 encoder at all, libwebrtc did not start), 64 bad arguments.

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

#include "bench.h"
#include "codecs.h"
#include "gpu.h"
#include "json.h"
#include "selftest.h"
#include "source_wgc.h"
#include "util.h"

namespace {

constexpr int kExitOk = 0, kExitCannotRun = 2, kExitBadArgs = 64;

void Usage() {
  printf("castcade-video %s: the spectator-video helper of a Castcade match (D10.1).\n"
         "usage: castcade-video.exe [mode] [options]\n"
         "  (no mode)              the stdio protocol: JSON commands on stdin, JSON events on stdout (README.md)\n"
         "  --version              print the version\n"
         "  --probe                open each encoder / decoder candidate in turn, print one JSON line\n"
         "  --bench                encode synthetic frames; options below\n"
         "  --ring-selftest        produce and consume a frame ring in this process for 3 s\n"
         "  --loopback-selftest    two in-process peers over real libwebrtc for --seconds (default 5)\n"
         "  --restart-selftest     two in-process peers with trickle candidates held for 12 s: the ICE restart at 10 s must connect them\n"
         "  --controller-selftest  the rung controller, the ladder and the decimator on scripted inputs\n"
         "  --wgc-selftest         capture a window with Windows Graphics Capture for --seconds (default 5):\n"
         "                         --pid n | --title \"...\" (default: \"Visual Pinball Player\", else this console);\n"
         "                         --screen \"PUPSCREEN5,PUPSCREEN1\": a PuP / DMD screen as a pupsource sends it (the place of\n"
         "                         the first window of those names, hidden or not, with every window of its program shown there)\n"
         "  --window-selftest      open the sink window and feed it the bench pattern at 60 fps for --seconds (default 5);\n"
         "                         --warp skips the hardware D3D11 device (what a GPU-less runner falls back to)\n"
         "  --test-window <title>  (I11.5.2 test) a window of that title, one colour (--color r,g,b, default magenta) and a\n"
         "                         moving white bar, --width x --height (default 640x360), for --seconds (default 30);\n"
         "                         --noise: a drifting colour field and a noise block instead (encoder load);\n"
         "                         --class <name> (default CastcadeTestPupWindow); --left: bottom-left, not bottom-right;\n"
         "                         --stack <title2>: the window stays hidden and <title2> is shown over it (a PuP stack);\n"
         "                         --stack-half: <title2> covers only the middle quarter of its place\n"
         "  --ring-watch role:token[,role:token...]  (I11.5.2 test) consume rings for --seconds (default 10); one JSON\n"
         "                         summary line per ring (frames, sizes, magenta / cyan / other)\n"
         "bench options: --seconds 10 --width 1354 --height 1440 --fps 60 --kbps 20000 --gpu-load\n"
         "               --rate-policy limited|naive --rate-jitter 5 --encoder <name>\n",
         CASTCADE_VIDEO_VERSION);
}

int ArgInt(const char* name, const char* v, bool* ok) {
  char* end = nullptr;
  long n = strtol(v, &end, 10);
  if (!end || *end) { fprintf(stderr, "castcade-video: bad integer for %s: %s\n", name, v); *ok = false; return 0; }
  return (int)n;
}

int RunProbe() {
  InstallAvLog();
  ProbeResult p = ProbeCodecs(1354, 1440, 60);
  Json j = Json::Object();
  j.Set("encoder", p.encoder.empty() ? Json::Null() : Json::String(p.encoder));
  j.Set("decoder", p.decoder.empty() ? Json::Null() : Json::String(p.decoder));
  j.Set("gpu", Json::String(GpuAdapterName()));
  printf("%s\n", j.Dump().c_str());
  fflush(stdout);
  return p.encoder.empty() ? kExitCannotRun : kExitOk;
}

}  // namespace

int RunProtocol(const ProbeResult& probe);

int main(int argc, char** argv) {
  enum class Mode { kProtocol, kProbe, kBench, kRing, kLoopback, kRestart, kController, kWgc, kWindow, kTestWindow, kRingWatch } mode = Mode::kProtocol;
  BenchOptions bench;
  int seconds = -1;
  int wgc_pid = 0;
  std::string wgc_title, wgc_screen;
  bool warp = false;
  bool size_given = false, noise = false, left = false, stack_half = false;
  std::string test_title, test_class, ring_specs, test_stack;
  int color[3] = {255, 0, 255};
  bool ok = true;
  for (int i = 1; i < argc; i++) {
    const std::string a = argv[i];
    auto need = [&](const char* name) -> const char* {
      if (i + 1 >= argc) { fprintf(stderr, "castcade-video: %s needs a value\n", name); ok = false; return "0"; }
      return argv[++i];
    };
    if (a == "--version") { printf("castcade-video %s\n", CASTCADE_VIDEO_VERSION); return kExitOk; }
    else if (a == "--help" || a == "-help" || a == "-h" || a == "/?") { Usage(); return kExitOk; }
    else if (a == "--probe") mode = Mode::kProbe;
    else if (a == "--bench") mode = Mode::kBench;
    else if (a == "--ring-selftest") mode = Mode::kRing;
    else if (a == "--loopback-selftest") mode = Mode::kLoopback;
    else if (a == "--restart-selftest") mode = Mode::kRestart;
    else if (a == "--controller-selftest") mode = Mode::kController;
    else if (a == "--wgc-selftest") mode = Mode::kWgc;
    else if (a == "--pid") wgc_pid = ArgInt("--pid", need("--pid"), &ok);
    else if (a == "--title") wgc_title = need("--title");
    else if (a == "--screen") wgc_screen = need("--screen");
    else if (a == "--window-selftest") mode = Mode::kWindow;
    else if (a == "--warp") warp = true;
    else if (a == "--test-window") { mode = Mode::kTestWindow; test_title = need("--test-window"); }
    else if (a == "--noise") noise = true;
    else if (a == "--class") test_class = need("--class");
    else if (a == "--left") left = true;
    else if (a == "--stack") test_stack = need("--stack");
    else if (a == "--stack-half") stack_half = true;
    else if (a == "--ring-watch") { mode = Mode::kRingWatch; ring_specs = need("--ring-watch"); }
    else if (a == "--color") {
      if (sscanf(need("--color"), "%d,%d,%d", &color[0], &color[1], &color[2]) != 3) { fprintf(stderr, "castcade-video: --color r,g,b\n"); ok = false; }
    }
    else if (a == "--seconds") seconds = ArgInt("--seconds", need("--seconds"), &ok);
    else if (a == "--width") { bench.width = ArgInt("--width", need("--width"), &ok); size_given = true; }
    else if (a == "--height") { bench.height = ArgInt("--height", need("--height"), &ok); size_given = true; }
    else if (a == "--fps") bench.fps = ArgInt("--fps", need("--fps"), &ok);
    else if (a == "--kbps") bench.kbps = ArgInt("--kbps", need("--kbps"), &ok);
    else if (a == "--gpu-load") bench.gpu_load = true;
    else if (a == "--rate-jitter") bench.jitter_pct = ArgInt("--rate-jitter", need("--rate-jitter"), &ok);
    else if (a == "--encoder") bench.encoder = need("--encoder");
    else if (a == "--rate-policy") {
      if (!ParseRatePolicy(need("--rate-policy"), &bench.policy)) { fprintf(stderr, "castcade-video: --rate-policy is limited or naive\n"); ok = false; }
    } else {
      fprintf(stderr, "castcade-video: unknown argument %s (try --help)\n", a.c_str());
      return kExitBadArgs;
    }
    if (!ok) return kExitBadArgs;
  }
  switch (mode) {
    case Mode::kProbe: return RunProbe();
    case Mode::kBench:
      if (seconds > 0) bench.seconds = seconds;
      InstallAvLog();
      return RunBench(bench);
    case Mode::kRing: return RunRingSelftest();
    case Mode::kController: return RunControllerSelftest();
    case Mode::kLoopback:
      InstallAvLog();
      return RunLoopbackSelftest(seconds > 0 ? seconds : 5);
    case Mode::kRestart:
      InstallAvLog();
      return RunRestartSelftest();
    case Mode::kWgc: return RunWgcSelftest(wgc_pid, wgc_title, seconds > 0 ? seconds : 5, wgc_screen);
    case Mode::kWindow: return RunWindowSelftest(seconds > 0 ? seconds : 5, warp);
    case Mode::kTestWindow:
      return RunTestWindow(test_title, seconds > 0 ? seconds : 30, size_given ? bench.width : 640, size_given ? bench.height : 360, color[0], color[1], color[2], noise, test_class, left, test_stack, stack_half);
    case Mode::kRingWatch: return RunRingWatch(ring_specs, seconds > 0 ? seconds : 10);
    case Mode::kProtocol: break;
  }
  InstallAvLog();
  ProbeResult probe = ProbeCodecs(1354, 1440, 60);
  if (probe.encoder.empty()) {
    LogLine("no H.264 encoder opened (not even libx264): cannot run here");
    return kExitCannotRun;
  }
  return RunProtocol(probe);
}
