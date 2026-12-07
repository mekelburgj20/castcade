// See panel_pipe.h. One blocking thread: create the pipe, wait for the companion, say hello, read messages until it
// goes, repeat. D7.5 (2026-11-02): the camera's worker writes frames to the same pipe from its own thread, so the pipe
// is OVERLAPPED now: on a synchronous handle the I/O manager serialises every operation on the file object, and a
// WriteFile from another thread would wait behind the reader's blocking ReadFile for as long as the companion sends
// nothing. Each operation here still waits for its own completion (an event per caller), so the code reads as before.
//
// Byte mode, not message mode (D7.3 decision, 2026-10-31): the format delimits itself, and Node's net.Socket on a pipe
// is a byte stream whose writes may be split or coalesced, so message boundaries would carry no meaning. One instance
// at a time (one companion), local clients only, the default security descriptor (only this user, SYSTEM and
// administrators may write to it).
#include "panel_pipe.h"

#include "layer_log.h"

#include <windows.h>

#include <atomic>
#include <cmath>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

namespace castcade {
namespace {

constexpr uint32_t kMaxSide = 4096;  // the SteamVR helper's limit; the companion's frameHeader() refuses larger first
// A control is ~100 bytes; anything this large is not a message this side understands (or a stream out of step).
constexpr uint32_t kMaxMessageBytes = 64 * 1024;
constexpr DWORD kRetryMs = 2000;
// The pipe's own buffers: 1 MiB in (video frames come in pieces anyway), 4 MiB out (D7.5: a camera frame is two JPEGs
// of a few hundred KB; a write beyond the free space blocks the camera's worker, never the render thread).
constexpr DWORD kInBufferBytes = 1u << 20;
constexpr DWORD kOutBufferBytes = 4u << 20;
// D10.2: a ring token is at most 64 characters (frame_ring.h); more than this is kept of a longer one for the status line.
constexpr size_t kRingTokenKeepMax = 128;

struct Inbox {
  std::vector<uint8_t> pixels;  // the newest complete frame not yet taken
  uint32_t width = 0, height = 0;
  bool hasFrame = false;
};

// One connection. The reader thread owns the handle; writers (the reader's hello and status, the camera's worker)
// hold a shared_ptr for the duration of one write, under `write`. `dead` is set by the reader when the companion goes,
// before it cancels the handle's I/O and closes it under `write`, so no writer ever calls into a closed handle.
struct Conn {
  HANDLE pipe = INVALID_HANDLE_VALUE;
  std::mutex write;
  std::atomic<bool> dead{false};
};

struct State {
  std::mutex m;
  Inbox inbox[kStreamCount];  // by Stream
  Control control;
  std::shared_ptr<Conn> conn;  // the connected companion, or null
};

State& state() {
  static State* st = new State();  // never freed: the reader thread runs until the process ends
  return *st;
}

// GetTickCount64 at the last complete frame of each stream; 0 = none (static storage: zero before the thread starts).
std::atomic<uint64_t> g_lastFrameAt[kStreamCount];
// D7.6.2: connections plus report requests so far (panelPipeReportSerial).
std::atomic<uint32_t> g_reportSerial{0};
// D8.12.3: "place it again" requests so far (panelPipeScoreboardPlaceSerial).
std::atomic<uint32_t> g_scoreboardPlaceSerial{0};

uint32_t le32(const uint8_t* p) {
  return static_cast<uint32_t>(p[0]) | static_cast<uint32_t>(p[1]) << 8 | static_cast<uint32_t>(p[2]) << 16 |
         static_cast<uint32_t>(p[3]) << 24;
}

void put32(uint8_t* p, uint32_t v) {
  for (int i = 0; i < 4; i++) p[i] = static_cast<uint8_t>((v >> (8 * i)) & 0xff);
}

// An event for one thread's overlapped operations, made on first use and kept for the thread's life.
HANDLE threadEvent() {
  thread_local HANDLE ev = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  return ev;
}

// One overlapped operation (ReadFile or WriteFile) waited to completion; `got` is the byte count. False on any error
// (the companion went, the handle was cancelled or closed).
template <typename Op>
bool waitOp(HANDLE pipe, Op op, DWORD& got) {
  HANDLE ev = threadEvent();
  if (!ev) return false;
  OVERLAPPED ov{};
  ov.hEvent = ev;
  ResetEvent(ev);
  got = 0;
  if (op(&ov, &got)) return true;  // completed at once (the data was there / the buffer had room)
  if (GetLastError() != ERROR_IO_PENDING) return false;
  return GetOverlappedResult(pipe, &ov, &got, TRUE) != FALSE;
}

bool readExact(HANDLE pipe, uint8_t* p, size_t n) {
  while (n > 0) {
    DWORD got = 0;
    const DWORD want = static_cast<DWORD>(n > (1u << 20) ? (1u << 20) : n);
    const bool ok = waitOp(pipe, [&](OVERLAPPED* ov, DWORD* out) { return ReadFile(pipe, p, want, out, ov) != FALSE; }, got);
    if (!ok || got == 0) return false;  // the companion went (or the pipe broke)
    p += got;
    n -= got;
  }
  return true;
}

bool writeAll(HANDLE pipe, const uint8_t* p, size_t n) {
  while (n > 0) {
    DWORD wrote = 0;
    const DWORD want = static_cast<DWORD>(n > (1u << 20) ? (1u << 20) : n);
    const bool ok = waitOp(pipe, [&](OVERLAPPED* ov, DWORD* out) { return WriteFile(pipe, p, want, out, ov) != FALSE; }, wrote);
    if (!ok || wrote == 0) return false;
    p += wrote;
    n -= wrote;
  }
  return true;
}

// A magic for a log line: printable ASCII as is, anything else as '?'.
std::string printable(const uint8_t* m) {
  std::string s;
  for (int i = 0; i < 4; i++) s += (m[i] >= 0x20 && m[i] < 0x7f) ? static_cast<char>(m[i]) : '?';
  return s;
}

size_t skipSpace(const std::string& body, size_t i) {
  while (i < body.size() && (body[i] == ' ' || body[i] == '\t' || body[i] == '\r' || body[i] == '\n')) i++;
  return i;
}

// The index of the first character of "key"'s value in a flat JSON object, or npos (no key).
size_t valueAt(const std::string& body, const char* key) {
  const std::string k = std::string("\"") + key + "\"";
  size_t i = body.find(k);
  if (i == std::string::npos) return std::string::npos;
  i = skipSpace(body, i + k.size());
  if (i >= body.size() || body[i] != ':') return std::string::npos;
  return skipSpace(body, i + 1);
}

// The string value of "key" in a flat JSON object, or "" (no key, not a string). Enough for the control's three enum
// fields; anything it cannot read leaves that field as it was. No escapes are expected in these values.
std::string jsonString(const std::string& body, const char* key) {
  const size_t i = valueAt(body, key);
  if (i == std::string::npos || i >= body.size() || body[i] != '"') return "";
  const size_t end = body.find('"', i + 1);
  return end == std::string::npos ? "" : body.substr(i + 1, end - i - 1);
}

// A JSON number at `i` (an optional '-', digits, an optional '.digits', an optional exponent, which JSON.stringify
// writes for values under 1e-6): true with `out` set and `i` past it. Parsed by hand, not with strtod: strtod follows
// the process's locale, and in a locale with a decimal comma VPX's process would read "1.5" as 1.
bool readNumber(const std::string& body, size_t& i, double& out) {
  bool negative = false;
  if (i < body.size() && body[i] == '-') negative = true, i++;
  double v = 0.0;
  bool digits = false;
  for (; i < body.size() && body[i] >= '0' && body[i] <= '9'; i++) v = v * 10.0 + (body[i] - '0'), digits = true;
  if (i < body.size() && body[i] == '.') {
    double place = 0.1;
    for (i++; i < body.size() && body[i] >= '0' && body[i] <= '9'; i++) v += (body[i] - '0') * place, place *= 0.1, digits = true;
  }
  if (!digits) return false;
  if (i < body.size() && (body[i] == 'e' || body[i] == 'E')) {
    i++;
    bool eneg = false;
    if (i < body.size() && (body[i] == '-' || body[i] == '+')) eneg = body[i] == '-', i++;
    int ex = 0;
    bool ed = false;
    for (; i < body.size() && body[i] >= '0' && body[i] <= '9' && ex < 1000; i++) ex = ex * 10 + (body[i] - '0'), ed = true;
    if (!ed) return false;
    v *= std::pow(10.0, eneg ? -ex : ex);
  }
  out = negative ? -v : v;
  return true;
}

// The number value of "key" in a flat JSON object: true with `out` set, or false (no key, not a number).
bool jsonNumber(const std::string& body, const char* key, double& out) {
  size_t i = valueAt(body, key);
  return i != std::string::npos && readNumber(body, i, out);
}

// D7.5.2: the numbers of the JSON array at `i` ('[' expected), at most `max` of them: the count read, 0 when it is not
// an array of that many plain numbers or fewer.
size_t jsonNumbers(const std::string& body, size_t i, double* out, size_t max) {
  i = skipSpace(body, i);
  if (i >= body.size() || body[i] != '[') return 0;
  size_t n = 0;
  i = skipSpace(body, i + 1);
  while (i < body.size() && body[i] != ']') {
    if (n >= max || !readNumber(body, i, out[n])) return 0;
    n++;
    i = skipSpace(body, i);
    if (i < body.size() && body[i] == ',') i = skipSpace(body, i + 1);
  }
  return i < body.size() ? n : 0;
}

// D7.6.2: "key": true in a flat JSON object (anything else, or no key: false).
bool jsonTrue(const std::string& body, const char* key) {
  const size_t i = valueAt(body, key);
  return i != std::string::npos && body.compare(i, 4, "true") == 0;
}

// D7.5: "camera" in the control. Absent → unchanged (false). null → off. An object → its width / height / fps, each a
// plain number inside the braces, (D7.5.10) "whole": true for the eye's whole render instead of a crop, and (D8.1,
// layer 0.5.3) "eye": "left" | "right" for that one eye only (absent or anything else: both); a malformed object →
// off (never a camera the companion did not shape).
bool jsonCamera(const std::string& body, CameraRequest& out) {
  const size_t i = valueAt(body, "camera");
  if (i == std::string::npos || i >= body.size()) return false;
  out = CameraRequest{};
  if (body[i] != '{') return true;  // null (or anything else): off
  const size_t end = body.find('}', i);
  if (end == std::string::npos) return true;
  const std::string obj = body.substr(i, end - i + 1);
  double w = 0.0, h = 0.0, fps = 0.0;
  if (!jsonNumber(obj, "width", w) || !jsonNumber(obj, "height", h) || !jsonNumber(obj, "fps", fps)) return true;
  if (!(w >= 2.0 && w <= kCameraMaxSide && h >= 2.0 && h <= kCameraMaxSide && fps >= 1.0 && fps <= kCameraMaxFps)) return true;
  out.on = true;
  out.width = static_cast<uint32_t>(w);
  out.height = static_cast<uint32_t>(h);
  out.fps = static_cast<uint32_t>(fps);
  out.whole = jsonTrue(obj, "whole");
  const std::string eye = jsonString(obj, "eye");
  out.eye = eye == "left" ? 0 : eye == "right" ? 1 : -1;
  // D10.2: the send ring's token, as given (frame_ring.h validates it when the ring is made, so a bad one is reported
  // in the status rather than silently dropped); bounded, since the control is copied every frame.
  out.ring = jsonString(obj, "ring");
  if (out.ring.size() > kRingTokenKeepMax) out.ring.resize(kRingTokenKeepMax);
  return true;
}

// D10.2: "video" in the control: {"ring": "<token>"} → the token; absent, null, not an object or without a string
// "ring" → "" (theater takes CVO2 frames as before).
std::string jsonVideoRing(const std::string& body) {
  const size_t i = valueAt(body, "video");
  if (i == std::string::npos || i >= body.size() || body[i] != '{') return "";
  const size_t end = body.find('}', i);
  if (end == std::string::npos) return "";
  std::string ring = jsonString(body.substr(i, end - i + 1), "ring");
  if (ring.size() > kRingTokenKeepMax) ring.resize(kRingTokenKeepMax);
  return ring;
}

// D7.5.9 / D7.6.10: "tune" in the control: {"depthM": <m> | null, "dyDeg": [left, right]}. `depthM` absent, null, not
// a number, not finite or 0 or less → 0 (infinity), else clamped to [kTuneDepthMinM, kTuneDepthMaxM]; `dyDeg` absent
// or not two numbers → {0, 0}, each not finite → 0, else clamped to ±kTuneDyMaxDeg. No "tune" at all (an older
// companion, or one that sends none): everything 0, the placement of 0.5.1.
void jsonTune(const std::string& body, float& depthM, float dyDeg[2]) {
  depthM = 0.0f;
  dyDeg[0] = dyDeg[1] = 0.0f;
  const size_t i = valueAt(body, "tune");
  if (i == std::string::npos || i >= body.size() || body[i] != '{') return;
  const size_t end = body.find('}', i);
  if (end == std::string::npos) return;
  const std::string obj = body.substr(i, end - i + 1);
  double d = 0.0;
  if (jsonNumber(obj, "depthM", d) && std::isfinite(d) && d > 0.0) {
    depthM = static_cast<float>(d < kTuneDepthMinM ? kTuneDepthMinM : d > kTuneDepthMaxM ? kTuneDepthMaxM : d);
  }
  double dy[2] = {0.0, 0.0};
  const size_t at = valueAt(obj, "dyDeg");
  if (at != std::string::npos && jsonNumbers(obj, at, dy, 2) == 2) {
    for (int e = 0; e < 2; e++) {
      if (!std::isfinite(dy[e])) continue;
      dyDeg[e] = static_cast<float>(dy[e] < -kTuneDyMaxDeg ? -kTuneDyMaxDeg : dy[e] > kTuneDyMaxDeg ? kTuneDyMaxDeg : dy[e]);
    }
  }
}

// D7.5.11: "feather" in the control: a number, clamped to [0, kFeatherMax]; absent, not a number, not finite or
// negative → 0 (hard edges).
float jsonFeather(const std::string& body) {
  double f = 0.0;
  if (!jsonNumber(body, "feather", f) || !std::isfinite(f) || f <= 0.0) return 0.0f;
  return static_cast<float>(f > kFeatherMax ? kFeatherMax : f);
}

// D8.12: "scoreboard" in the control: {"corner": "top-right" | "top-left"} → on, in that corner (anything but
// "top-left", or no corner: top-right); absent, null or not an object → off. Optional "offset": [right, up, ahead]
// (three finite numbers, each clamped to its range; anything else = the layer's own placement) and "widthM" (a
// finite number above 0, clamped; anything else = the layer's own width). D8.12.3 (protocol 5): "anchor": "room" → in
// the room (anything else, or no anchor: head-locked, as a protocol-4 companion's control always is); returns whether
// the object carries "place": true (a request to capture the place again; never part of the state).
bool jsonScoreboard(const std::string& body, Control& c) {
  c.scoreboard = c.scoreboardLeft = c.scoreboardPlaced = c.scoreboardRoom = false;
  c.scoreboardOffset[0] = c.scoreboardOffset[1] = c.scoreboardOffset[2] = 0.0f;
  c.scoreboardWidthM = 0.0f;
  const size_t i = valueAt(body, "scoreboard");
  if (i == std::string::npos || i >= body.size() || body[i] != '{') return false;
  const size_t end = body.find('}', i);
  if (end == std::string::npos) return false;
  const std::string obj = body.substr(i, end - i + 1);
  c.scoreboard = true;
  c.scoreboardLeft = jsonString(obj, "corner") == "top-left";
  c.scoreboardRoom = jsonString(obj, "anchor") == "room";
  double at[3] = {0.0, 0.0, 0.0};
  const size_t o = valueAt(obj, "offset");
  if (o != std::string::npos && jsonNumbers(obj, o, at, 3) == 3 && std::isfinite(at[0]) && std::isfinite(at[1]) && std::isfinite(at[2])) {
    c.scoreboardPlaced = true;
    for (int k = 0; k < 3; k++)
      c.scoreboardOffset[k] = static_cast<float>(at[k] < kScoreboardOffsetMin[k] ? kScoreboardOffsetMin[k] : at[k] > kScoreboardOffsetMax[k] ? kScoreboardOffsetMax[k] : at[k]);
  }
  double w = 0.0;
  if (jsonNumber(obj, "widthM", w) && std::isfinite(w) && w > 0.0)
    c.scoreboardWidthM = static_cast<float>(w < kScoreboardWidthMinM ? kScoreboardWidthMinM : w > kScoreboardWidthMaxM ? kScoreboardWidthMaxM : w);
  return jsonTrue(obj, "place");
}

// `v` with `places` decimals for a log line, locale-free (std::to_string and printf's %f follow the process's locale,
// and VPX's may carry a decimal comma; layer.cpp's `fixed` is the same rule for its JSON).
std::string fixed(double v, int places) {
  if (!std::isfinite(v)) return "?";
  long long scale = 1;
  for (int i = 0; i < places; i++) scale *= 10;
  const long long n = std::llround(std::fabs(v) * static_cast<double>(scale));
  std::string out = (v < 0.0 && n != 0 ? "-" : "") + std::to_string(n / scale);
  if (places > 0) {
    std::string frac = std::to_string(n % scale);
    while (frac.size() < static_cast<size_t>(places)) frac = "0" + frac;
    out += "." + frac;
  }
  return out;
}

// D7.5.2: "eyes" in the control: an array of two objects {"fov": [l, r, u, d], "rect": [x, y, w, h], "render": [w, h]}
// (panel_pipe.h EyeGeometry). True with `out` filled when both are whole and plausible: a finite fov under 89 degrees
// each way with left < right and down < up, a render of 1..16384 a side, a rect inside it. Anything else, absent or
// null: false (not known; never a window placed from half a geometry).
bool jsonEyes(const std::string& body, EyeGeometry* out) {
  size_t i = valueAt(body, "eyes");
  if (i == std::string::npos || i >= body.size() || body[i] != '[') return false;
  i++;
  for (int e = 0; e < 2; e++) {
    i = skipSpace(body, i);
    if (i >= body.size() || body[i] != '{') return false;
    const size_t end = body.find('}', i);
    if (end == std::string::npos) return false;
    const std::string obj = body.substr(i, end - i + 1);
    double fov[4] = {0, 0, 0, 0}, rect[4] = {0, 0, 0, 0}, render[2] = {0, 0};
    const size_t f = valueAt(obj, "fov"), r = valueAt(obj, "rect"), s = valueAt(obj, "render");
    if (f == std::string::npos || r == std::string::npos || s == std::string::npos) return false;
    if (jsonNumbers(obj, f, fov, 4) != 4 || jsonNumbers(obj, r, rect, 4) != 4 || jsonNumbers(obj, s, render, 2) != 2) return false;
    const double lim = 1.553343;  // 89 degrees
    for (double v : fov)
      if (!std::isfinite(v) || std::fabs(v) > lim) return false;
    if (!(fov[0] < fov[1] && fov[3] < fov[2])) return false;
    if (!(render[0] >= 1 && render[0] <= 16384 && render[1] >= 1 && render[1] <= 16384)) return false;
    if (!(rect[2] >= 1 && rect[3] >= 1 && rect[0] >= 0 && rect[1] >= 0 && rect[0] + rect[2] <= render[0] && rect[1] + rect[3] <= render[1])) return false;
    for (int k = 0; k < 4; k++) out[e].fov[k] = static_cast<float>(fov[k]), out[e].rect[k] = static_cast<int32_t>(rect[k]);
    out[e].render[0] = static_cast<int32_t>(render[0]), out[e].render[1] = static_cast<int32_t>(render[1]);
    i = skipSpace(body, end + 1);
    if (e == 0) {
      if (i >= body.size() || body[i] != ',') return false;
      i++;
    }
  }
  i = skipSpace(body, i);
  return i < body.size() && body[i] == ']';
}

std::string eyeText(const EyeGeometry& g) {
  const auto deg = [](float rad) { return std::to_string(static_cast<int>(std::lround(rad * 57.29578f))); };
  return "fov " + deg(g.fov[0]) + ".." + deg(g.fov[1]) + " across, " + deg(g.fov[3]) + ".." + deg(g.fov[2]) + " up deg, crop " + std::to_string(g.rect[2]) + "x" +
         std::to_string(g.rect[3]) + " at " + std::to_string(g.rect[0]) + "," + std::to_string(g.rect[1]) + " of " + std::to_string(g.render[0]) + "x" +
         std::to_string(g.render[1]);
}

void applyControl(const std::string& body) {
  State& st = state();
  Control c;
  {
    std::lock_guard<std::mutex> lk(st.m);
    c = st.control;
  }
  const std::string mode = jsonString(body, "mode"), stereo = jsonString(body, "stereo"), pos = jsonString(body, "panelPos");
  if (mode == "hidden") c.mode = ViewMode::Hidden;
  else if (mode == "panel") c.mode = ViewMode::Panel;
  else if (mode == "theater") c.mode = ViewMode::Theater;
  if (stereo == "sbs") c.sbs = true;
  else if (stereo == "mono") c.sbs = false;
  if (pos == "center") c.panelCentre = true;
  else if (pos == "low") c.panelCentre = false;
  double scale = 0.0;
  if (jsonNumber(body, "theaterScale", scale)) {
    c.theaterScale = static_cast<float>(scale < kTheaterScaleMin ? kTheaterScaleMin : scale > kTheaterScaleMax ? kTheaterScaleMax : scale);
  }
  CameraRequest cam;
  if (jsonCamera(body, cam)) c.camera = cam;
  // D7.6.1: the companion sends its whole control every time, so a control without "test" turns the pattern off.
  c.test = jsonString(body, "test") == "pattern" ? TestPattern::Pattern : TestPattern::None;
  // D7.5.2: likewise, a control without "eyes" means the sender's eyes are not known.
  EyeGeometry eyes[2];
  c.eyesKnown = jsonEyes(body, eyes);
  c.eyes[0] = c.eyesKnown ? eyes[0] : EyeGeometry{};
  c.eyes[1] = c.eyesKnown ? eyes[1] : EyeGeometry{};
  // D7.5.9, D7.5.11 (layer 0.5.2): likewise, a control without "tune" / "feather" means none.
  jsonTune(body, c.tuneDepthM, c.tuneDyDeg);
  c.feather = jsonFeather(body);
  // D10.2: likewise, a control without "video" means theater takes CVO2 frames.
  c.videoRing = jsonVideoRing(body);
  // D8.12: likewise, a control without "scoreboard" means none.
  const bool scoreboardPlace = jsonScoreboard(body, c);
  // D8.10.3: likewise, a control without "pointer" means off.
  c.pointer = panelPipeReadPointer(body);
  // D8.10.6: likewise, a control without "menu" means the menu is closed.
  c.menu = panelPipeReadMenu(body);
  bool pointerChanged = false, menuChanged = false;
  bool scoreboardChanged = false;
  bool changed = false, cameraChanged = false, testChanged = false, eyesChanged = false, tuneChanged = false, featherChanged = false, videoRingChanged = false;
  {
    std::lock_guard<std::mutex> lk(st.m);
    changed = st.control.mode != c.mode || st.control.sbs != c.sbs || st.control.panelCentre != c.panelCentre ||
              st.control.theaterScale != c.theaterScale;
    cameraChanged = st.control.camera != c.camera;
    testChanged = st.control.test != c.test;
    eyesChanged = st.control.eyesKnown != c.eyesKnown || st.control.eyes[0] != c.eyes[0] || st.control.eyes[1] != c.eyes[1];
    tuneChanged = st.control.tuneDepthM != c.tuneDepthM || st.control.tuneDyDeg[0] != c.tuneDyDeg[0] || st.control.tuneDyDeg[1] != c.tuneDyDeg[1];
    featherChanged = st.control.feather != c.feather;
    videoRingChanged = st.control.videoRing != c.videoRing;
    scoreboardChanged = st.control.scoreboard != c.scoreboard || st.control.scoreboardLeft != c.scoreboardLeft || st.control.scoreboardPlaced != c.scoreboardPlaced ||
                        st.control.scoreboardWidthM != c.scoreboardWidthM || st.control.scoreboardOffset[0] != c.scoreboardOffset[0] ||
                        st.control.scoreboardOffset[1] != c.scoreboardOffset[1] || st.control.scoreboardOffset[2] != c.scoreboardOffset[2] ||
                        st.control.scoreboardRoom != c.scoreboardRoom;
    pointerChanged = st.control.pointer != c.pointer;
    menuChanged = st.control.menu != c.menu;
    st.control = c;
  }
  if (pointerChanged) {
    logLine(c.pointer ? std::string("pipe: the controller pointer is on (a laser where a hand points at the panel; the trigger there clicks and is held back from VPX)")
                      : std::string("pipe: the controller pointer is off"));
  }
  if (menuChanged) {
    logLine(c.menu ? std::string("pipe: the menu is open (the left thumbstick moves through it and is held back from VPX)")
                   : std::string("pipe: the menu is closed (the left thumbstick is VPX's)"));
  }
  if (scoreboardChanged) {
    logLine(c.scoreboard ? std::string("pipe: scoreboard asked, ") + (c.scoreboardLeft ? "top left" : "top right") + " (drawn in hidden and theater)" +
                               (c.scoreboardRoom ? ", fixed in the room" : "") +
                               (c.scoreboardPlaced ? ", centre " + fixed(c.scoreboardOffset[0], 2) + " m to the side, " + fixed(c.scoreboardOffset[1], 2) + " m up, " +
                                                         fixed(c.scoreboardOffset[2], 2) + " m ahead"
                                                   : std::string()) +
                               (c.scoreboardWidthM > 0.0f ? ", " + fixed(c.scoreboardWidthM, 2) + " m wide" : std::string())
                         : std::string("pipe: scoreboard off"));
  }
  // D8.12.3: a request, not a state (as "report" below): every control that carries it asks again.
  if (scoreboardPlace) {
    g_scoreboardPlaceSerial.fetch_add(1);
    logLine("pipe: the companion asked to place the scoreboard again, where the head points");
  }
  if (videoRingChanged) {
    logLine(c.videoRing.empty() ? std::string("pipe: theater video from the pipe (CVO2)") : "pipe: theater video from the recv ring '" + c.videoRing + "'");
  }
  if (eyesChanged) {
    logLine(c.eyesKnown ? "pipe: the sender's eyes: left " + eyeText(c.eyes[0]) + "; right " + eyeText(c.eyes[1])
                        : std::string("pipe: the sender's eyes not given (VPX's centre-crop rule places the stereo window)"));
  }
  if (testChanged) logLine(c.test == TestPattern::Pattern ? "pipe: calibration pattern asked" : "pipe: calibration pattern off");
  if (tuneChanged) {
    logLine("pipe: tune: window depth " + (c.tuneDepthM > 0.0f ? fixed(c.tuneDepthM, 2) + " m" : std::string("infinity")) + ", vertical offset left " +
            fixed(c.tuneDyDeg[0], 2) + " deg, right " + fixed(c.tuneDyDeg[1], 2) + " deg");
  }
  if (featherChanged) {
    logLine(c.feather > 0.0f ? "pipe: window edges feathered over " + std::to_string(std::lround(c.feather * 100.0f)) + "% of the eye's width"
                             : std::string("pipe: window edges hard"));
  }
  // D7.6.2: a request, not a state: every control that carries it asks again.
  if (jsonTrue(body, "report")) {
    g_reportSerial.fetch_add(1);
    logLine("pipe: the companion asked for the session report");
  }
  if (changed) {
    const char* m = c.mode == ViewMode::Hidden ? "hidden" : c.mode == ViewMode::Panel ? "panel" : "theater";
    logLine(std::string("pipe: mode ") + m + (c.sbs ? ", stereo sbs" : ", stereo mono") + (c.panelCentre ? ", panel centre" : ", panel low") +
            (c.theaterScale != 1.0f ? ", theater scale " + std::to_string(c.theaterScale) : std::string()));
  }
  if (cameraChanged) {
    logLine(c.camera.on ? "pipe: camera asked: each eye in a " + std::to_string(c.camera.width) + "x" + std::to_string(c.camera.height) + " box at " +
                              std::to_string(c.camera.fps) + " fps" + (c.camera.whole ? ", the whole render (no crop)" : "") +
                              (c.camera.eye >= 0 ? std::string(", one eye (") + (c.camera.eye == 0 ? "left" : "right") + ")" : std::string(", both eyes")) +
                              (c.camera.ring.empty() ? std::string() : ", into the send ring '" + c.camera.ring + "'")
                        : std::string("pipe: camera off"));
  }
}

// Back to the defaults (a new companion starts from them; a protocol-1 one never sends a control).
void resetControl() {
  State& st = state();
  std::lock_guard<std::mutex> lk(st.m);
  st.control = Control{};
}

// "CVH1" + our protocol version. A protocol-1 companion never reads it: 8 bytes sit in its socket's buffer, harmless.
void sendHello() {
  uint8_t hello[8] = {'C', 'V', 'H', '1', 0, 0, 0, 0};
  put32(hello + 4, kPipeProtocol);
  if (!panelPipeSend(hello, sizeof hello))
    logLine("pipe: could not send the hello (error " + std::to_string(GetLastError()) + "); the companion stays on protocol 1 (the panel only)");
}

// Reads messages from a connected client until it disconnects or sends something unreadable. Returns why it stopped.
std::string readMessages(HANDLE pipe) {
  std::vector<uint8_t> buf;
  bool first[kStreamCount] = {true, true, true};
  for (;;) {
    uint8_t magic[4];
    if (!readExact(pipe, magic, sizeof magic)) return "closed";
    const bool panel = std::memcmp(magic, "CVO1", 4) == 0, video = std::memcmp(magic, "CVO2", 4) == 0;
    const bool scoreboard = std::memcmp(magic, "CVB1", 4) == 0;  // D8.12
    if (panel || video || scoreboard) {
      uint8_t hdr[12];
      if (!readExact(pipe, hdr, sizeof hdr)) return "closed";
      const uint32_t w = le32(hdr), h = le32(hdr + 4), n = le32(hdr + 8);
      if (w == 0 || h == 0 || w > kMaxSide || h > kMaxSide) return "bad_size:" + std::to_string(w) + "x" + std::to_string(h);
      if (static_cast<uint64_t>(n) != static_cast<uint64_t>(w) * h * 4) return "bad_length:" + std::to_string(n);
      buf.resize(n);
      if (!readExact(pipe, buf.data(), n)) return "closed mid-frame";  // the partial frame is dropped
      const int k = video ? 1 : scoreboard ? 2 : 0;
      if (first[k]) {
        logLine(std::string("pipe: first ") + (video ? "video" : scoreboard ? "scoreboard" : "panel") + " frame " + std::to_string(w) + "x" + std::to_string(h));
        first[k] = false;
      }
      State& st = state();
      {
        std::lock_guard<std::mutex> lk(st.m);
        Inbox& box = st.inbox[k];
        box.pixels.swap(buf);
        box.width = w;
        box.height = h;
        box.hasFrame = true;
      }
      g_lastFrameAt[k].store(GetTickCount64());
      continue;
    }
    uint8_t len[4];
    if (!readExact(pipe, len, sizeof len)) return "closed";
    const uint32_t n = le32(len);
    if (n > kMaxMessageBytes) return "bad_message:" + printable(magic) + ":" + std::to_string(n);
    std::string body(n, '\0');
    if (n > 0 && !readExact(pipe, reinterpret_cast<uint8_t*>(&body[0]), n)) return "closed mid-message";
    if (std::memcmp(magic, "CVC1", 4) == 0) applyControl(body);
    else logOnce("pipe_unknown_" + printable(magic), "pipe: skipped a message '" + printable(magic) + "' this layer does not know (newer companion)");
  }
}

// ConnectNamedPipe on an overlapped handle, waited to completion. False: the wait failed (not a client's doing).
bool waitForClient(HANDLE pipe) {
  HANDLE ev = threadEvent();
  if (!ev) return false;
  OVERLAPPED ov{};
  ov.hEvent = ev;
  ResetEvent(ev);
  if (ConnectNamedPipe(pipe, &ov)) return true;  // not expected on an overlapped pipe, but a connection all the same
  const DWORD err = GetLastError();
  if (err == ERROR_PIPE_CONNECTED) return true;
  if (err != ERROR_IO_PENDING) return false;
  DWORD ignored = 0;
  return GetOverlappedResult(pipe, &ov, &ignored, TRUE) != FALSE;
}

void serve() {
  for (;;) {
    try {
      const HANDLE pipe = CreateNamedPipeW(kPanelPipeName, PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
                                           PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, kOutBufferBytes,
                                           kInBufferBytes, 0, nullptr);
      if (pipe == INVALID_HANDLE_VALUE) {
        // ERROR_ACCESS_DENIED here: another process (a second VPX) already serves the name. Keep trying: it may close.
        logOnce("pipe_create", "pipe: CreateNamedPipe failed (error " + std::to_string(GetLastError()) +
                                   "); another process may own \\\\.\\pipe\\castcade-panel; retrying every 2 s");
        Sleep(kRetryMs);
        continue;
      }
      const bool connected = waitForClient(pipe);
      if (connected) {
        logLine("pipe: the companion connected (protocol " + std::to_string(kPipeProtocol) + ")");
        resetControl();
        auto conn = std::make_shared<Conn>();
        conn->pipe = pipe;
        {
          std::lock_guard<std::mutex> lk(state().m);
          state().conn = conn;
        }
        sendHello();
        // D7.6.2: the render thread sends this companion the session report at its next frame (after the hello).
        g_reportSerial.fetch_add(1);
        const std::string why = readMessages(pipe);
        logLine("pipe: the companion disconnected (" + why + ")");
        // Whatever it asked for ends with it: the panel (its last frames fade out within 5 s), never a dark theater, no
        // camera (the camera's worker sees the request go and stops).
        resetControl();
        g_lastFrameAt[1].store(0);
        g_lastFrameAt[2].store(0);  // D8.12: the scoreboard goes with its companion at once (the control's reset drops it too)
        {
          std::lock_guard<std::mutex> lk(state().m);
          if (state().conn == conn) state().conn.reset();
        }
        conn->dead.store(true);
        // A writer waiting on a full pipe wakes with an error; one that started its write after the cancel is cancelled
        // by the next round. With the write mutex held, no writer is inside the handle, and it can close.
        while (!conn->write.try_lock()) {
          CancelIoEx(pipe, nullptr);
          Sleep(10);
        }
        DisconnectNamedPipe(pipe);
        CloseHandle(pipe);
        conn->pipe = INVALID_HANDLE_VALUE;
        conn->write.unlock();
        continue;
      }
      DisconnectNamedPipe(pipe);
      CloseHandle(pipe);
      Sleep(200);
    } catch (...) {
      logOnce("pipe_fault", "pipe: an internal fault in the reader; retrying every 2 s");
      Sleep(kRetryMs);
    }
  }
}

}  // namespace

void panelPipeStart() {
  static std::once_flag once;
  std::call_once(once, [] {
    HMODULE self = nullptr;
    // Pin: the loader unloads the layer dll when the instance goes; this thread blocks in ConnectNamedPipe/ReadFile and
    // cannot be stopped cleanly, so the dll stays mapped for the life of the process instead.
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
                            reinterpret_cast<LPCWSTR>(&panelPipeStart), &self)) {
      logLine("pipe: could not pin the layer dll (error " + std::to_string(GetLastError()) + "); no pipe server, so no panel");
      return;
    }
    std::thread(serve).detach();
    logLine("pipe: serving \\\\.\\pipe\\castcade-panel");
  });
}

bool panelPipeTake(Stream stream, std::vector<uint8_t>& pixels, uint32_t& width, uint32_t& height) {
  State& st = state();
  std::lock_guard<std::mutex> lk(st.m);
  Inbox& box = st.inbox[static_cast<int>(stream)];
  if (!box.hasFrame) return false;
  pixels.swap(box.pixels);
  width = box.width;
  height = box.height;
  box.hasFrame = false;
  return true;
}

bool panelPipeLive(Stream stream) {
  const uint64_t at = g_lastFrameAt[static_cast<int>(stream)].load();
  return at != 0 && GetTickCount64() - at < static_cast<uint64_t>(kPanelHideAfterMs);
}

Control panelPipeControl() {
  State& st = state();
  std::lock_guard<std::mutex> lk(st.m);
  return st.control;
}

bool panelPipeSend(const uint8_t* data, size_t length) {
  std::shared_ptr<Conn> conn;
  {
    std::lock_guard<std::mutex> lk(state().m);
    conn = state().conn;
  }
  if (!conn || conn->dead.load()) return false;
  std::lock_guard<std::mutex> lk(conn->write);
  if (conn->dead.load() || conn->pipe == INVALID_HANDLE_VALUE) return false;
  if (writeAll(conn->pipe, data, length)) return true;
  // The write failed (the companion went, or the pipe broke): the reader's ReadFile fails too and closes the handle.
  conn->dead.store(true);
  return false;
}

uint32_t panelPipeReportSerial() { return g_reportSerial.load(); }

uint32_t panelPipeScoreboardPlaceSerial() { return g_scoreboardPlaceSerial.load(); }

bool panelPipeReadScoreboard(const std::string& body, Control& c) { return jsonScoreboard(body, c); }

bool panelPipeReadPointer(const std::string& body) { return jsonTrue(body, "pointer"); }

bool panelPipeReadMenu(const std::string& body) { return jsonTrue(body, "menu"); }

bool panelPipeConnected() {
  std::lock_guard<std::mutex> lk(state().m);
  return state().conn && !state().conn->dead.load();
}

bool panelPipeSendMessage(const char* magic, const std::string& payload) {
  std::vector<uint8_t> msg(8 + payload.size());
  std::memcpy(msg.data(), magic, 4);
  put32(msg.data() + 4, static_cast<uint32_t>(payload.size()));
  if (!payload.empty()) std::memcpy(msg.data() + 8, payload.data(), payload.size());
  return panelPipeSend(msg.data(), msg.size());
}

bool panelPipeSendStatus(const char* camera, const std::string& why, const std::string& extra) {
  std::string json = std::string("{\"camera\":\"") + camera + "\",\"why\":\"";
  for (char ch : why) {
    if (ch == '"' || ch == '\\') json += '\\';
    json += (ch >= 0x20 && ch != 0x7f) ? ch : ' ';
  }
  json += "\"" + extra + "}";
  std::vector<uint8_t> msg(8 + json.size());
  std::memcpy(msg.data(), "CVS1", 4);
  put32(msg.data() + 4, static_cast<uint32_t>(json.size()));
  std::memcpy(msg.data() + 8, json.data(), json.size());
  return panelPipeSend(msg.data(), msg.size());
}

}  // namespace castcade
