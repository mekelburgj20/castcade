// castcade-video: two small tools for the two-helper rehearsal of the PuP track (I11.5.2; tools/drive-pup.mjs), no
// libwebrtc in either:
//   --test-window <title> [--seconds n] [--width w --height h] [--color r,g,b] [--class name] [--left]
//       a top-level window of that title (class `CastcadeTestPupWindow`, or --class) filled with one colour and a white
//       bar that moves 30 times a second (WGC only delivers a window that changes). Shown without taking the focus, in
//       the bottom-right corner of the primary work area (--left: bottom-left). Exits after `seconds` (default 30).
//   --ring-watch <role>:<token>[,<role>:<token>...] [--seconds n]
//       the consumer side of each ring (role send / recv / pup / dmd), opened as soon as its producer made it; per ring
//       one JSON line at the end: frames, the sizes seen, and how many frames were mostly magenta (the backglass test
//       window's colour), mostly cyan (the DMD test window's) or neither, from a 16x16 sample grid of each frame.
//   (--test-window --noise: a drifting colour field with a noise block instead, for measuring the PuP encoder.)
//   (--test-window --stack <title2>: a PuP pack's screen stack (0.3.1): the window named <title> is made and left
//   hidden, as PinUP leaves an idle screen, and a second window of this process titled <title2> is shown at its place
//   and draws the colour, as a pop-up screen of the pack placed over it; with --stack-half the second window is half
//   as wide and high, centred, so the rest of the hidden window's place must be sent black.)
#include <windows.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>

#include "frame_ring.h"
#include "json.h"
#include "selftest.h"
#include "util.h"

namespace {

struct TestWindowState {
  COLORREF color;
  int bar = 0;
  bool noise = false;           // --noise: a moving colour field and a noise block (work for the encoder)
  std::vector<uint32_t> pixels;  // --noise: the frame drawn with SetDIBitsToDevice
  uint32_t rng = 0x9e3779b9u;
};

// --noise: a colour field that drifts every frame (gradients a video encoder must code) with a 25 % noise block.
void PaintNoise(HDC dc, TestWindowState* st, int w, int h) {
  st->pixels.resize(static_cast<size_t>(w) * h);
  const int t = st->bar;
  for (int y = 0; y < h; y++) {
    uint32_t* row = st->pixels.data() + static_cast<size_t>(y) * w;
    for (int x = 0; x < w; x++) {
      const uint32_t r = (x + t) & 255, g = (y * 2 + t / 2) & 255, b = (x + y - t) & 255;
      row[x] = 0xFF000000u | (r << 16) | (g << 8) | b;
    }
  }
  for (int y = h / 4; y < h / 2; y++) {
    uint32_t* row = st->pixels.data() + static_cast<size_t>(y) * w;
    for (int x = w / 4; x < w / 2; x++) {
      st->rng ^= st->rng << 13; st->rng ^= st->rng >> 17; st->rng ^= st->rng << 5;
      const uint32_t v = st->rng & 255;
      row[x] = 0xFF000000u | (v << 16) | (v << 8) | v;
    }
  }
  BITMAPINFO bi{};
  bi.bmiHeader.biSize = sizeof bi.bmiHeader;
  bi.bmiHeader.biWidth = w;
  bi.bmiHeader.biHeight = -h;
  bi.bmiHeader.biPlanes = 1;
  bi.bmiHeader.biBitCount = 32;
  bi.bmiHeader.biCompression = BI_RGB;
  SetDIBitsToDevice(dc, 0, 0, w, h, 0, 0, 0, h, st->pixels.data(), &bi, DIB_RGB_COLORS);
}

LRESULT CALLBACK TestWndProc(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
  auto* st = reinterpret_cast<TestWindowState*>(GetWindowLongPtrW(h, GWLP_USERDATA));
  switch (msg) {
    case WM_NCCREATE:
      SetWindowLongPtrW(h, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(reinterpret_cast<CREATESTRUCTW*>(lp)->lpCreateParams));
      break;
    case WM_MOUSEACTIVATE:
      return MA_NOACTIVATE;
    case WM_ERASEBKGND:
      return 1;
    case WM_TIMER:
      if (st) st->bar += 6;
      InvalidateRect(h, nullptr, FALSE);
      return 0;
    case WM_PAINT: {
      PAINTSTRUCT ps;
      HDC dc = BeginPaint(h, &ps);
      RECT rc;
      GetClientRect(h, &rc);
      if (st && st->noise && rc.right > 0 && rc.bottom > 0) {
        PaintNoise(dc, st, rc.right, rc.bottom);
        EndPaint(h, &ps);
        return 0;
      }
      HBRUSH b = CreateSolidBrush(st ? st->color : RGB(255, 0, 255));
      FillRect(dc, &rc, b);
      DeleteObject(b);
      if (st && rc.right > 24) {
        const int x = st->bar % (rc.right - 24);
        RECT bar{x, 0, x + 24, rc.bottom};
        FillRect(dc, &bar, (HBRUSH)GetStockObject(WHITE_BRUSH));
      }
      EndPaint(h, &ps);
      return 0;
    }
    case WM_DESTROY:
      PostQuitMessage(0);
      return 0;
  }
  return DefWindowProcW(h, msg, wp, lp);
}

}  // namespace

int RunTestWindow(const std::string& title, int seconds, int width, int height, int r, int g, int b, bool noise, const std::string& cls, bool left,
                  const std::string& stack, bool stack_half) {
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  const HINSTANCE inst = GetModuleHandleW(nullptr);
  const std::wstring wcls = WideFromUtf8(cls.empty() ? "CastcadeTestPupWindow" : cls);
  WNDCLASSEXW wc{};
  wc.cbSize = sizeof wc;
  wc.lpfnWndProc = TestWndProc;
  wc.hInstance = inst;
  wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  wc.lpszClassName = wcls.c_str();
  if (!RegisterClassExW(&wc)) {
    fprintf(stderr, "castcade-video: RegisterClassEx failed\n");
    return 1;
  }
  TestWindowState st;
  st.color = RGB(r, g, b);
  st.noise = noise;
  const DWORD style = WS_POPUP;  // no frame: the client area is the window
  // Topmost, as PinUP's screens are: a PuP source captures the place on the monitor (0.3.1), so a window of another
  // program over the test window would be in the picture.
  const DWORD ex = WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST;
  RECT work{};
  SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
  const int x = left ? work.left + 16 : work.right - width - 16, y = work.bottom - height - 16;
  const std::wstring wt = WideFromUtf8(title);
  HWND h = CreateWindowExW(ex, wc.lpszClassName, wt.c_str(), style, x, y, width, height, nullptr, nullptr, inst, &st);
  if (!h) {
    fprintf(stderr, "castcade-video: CreateWindowEx failed\n");
    return 1;
  }
  HWND top = nullptr;
  if (stack.empty()) {
    ShowWindow(h, SW_SHOWNOACTIVATE);
    SetTimer(h, 1, 33, nullptr);
  } else {
    const std::wstring wt2 = WideFromUtf8(stack);
    const int sw = stack_half ? width / 2 : width, sh = stack_half ? height / 2 : height;
    top = CreateWindowExW(ex | WS_EX_TOPMOST, wc.lpszClassName, wt2.c_str(), style, x + (width - sw) / 2, y + (height - sh) / 2, sw, sh, nullptr, nullptr, inst, &st);
    if (!top) {
      fprintf(stderr, "castcade-video: CreateWindowEx failed\n");
      return 1;
    }
    ShowWindow(top, SW_SHOWNOACTIVATE);
    SetTimer(top, 1, 33, nullptr);
  }
  printf("test-window: \"%s\" %dx%d at %d,%d colour %d,%d,%d for %d s%s\n", title.c_str(), width, height, x, y, r, g, b, seconds,
         stack.empty() ? "" : (" (hidden; \"" + stack + "\" shown over " + (stack_half ? "its middle" : "it") + ")").c_str());
  fflush(stdout);
  const int64_t end = NowUs() + static_cast<int64_t>(seconds) * 1000000;
  MSG m;
  while (NowUs() < end) {
    while (PeekMessageW(&m, nullptr, 0, 0, PM_REMOVE)) {
      if (m.message == WM_QUIT) return 0;
      TranslateMessage(&m);
      DispatchMessageW(&m);
    }
    MsgWaitForMultipleObjects(0, nullptr, FALSE, 20, QS_ALLINPUT);
  }
  if (top) DestroyWindow(top);
  DestroyWindow(h);
  return 0;
}

int RunRingWatch(const std::string& specs, int seconds) {
  struct Watch {
    std::string role, token;
    std::atomic<int64_t> frames{0}, magenta{0}, cyan{0}, other{0}, torn{0};
    std::mutex mu;
    std::set<std::pair<uint32_t, uint32_t>> sizes;
    bool opened = false;
  };
  std::vector<std::unique_ptr<Watch>> watches;
  size_t pos = 0;
  while (pos < specs.size()) {
    size_t comma = specs.find(',', pos);
    if (comma == std::string::npos) comma = specs.size();
    const std::string one = specs.substr(pos, comma - pos);
    const size_t colon = one.find(':');
    if (colon == std::string::npos) {
      fprintf(stderr, "castcade-video: --ring-watch wants role:token[,role:token...]\n");
      return 64;
    }
    auto w = std::make_unique<Watch>();
    w->role = one.substr(0, colon);
    w->token = one.substr(colon + 1);
    watches.push_back(std::move(w));
    pos = comma + 1;
  }
  const int64_t end = NowUs() + static_cast<int64_t>(seconds) * 1000000;
  std::vector<std::thread> threads;
  for (auto& wp : watches) {
    Watch* w = wp.get();
    threads.emplace_back([w, end] {
      RingConsumer ring;
      std::string err;
      while (NowUs() < end) {
        if (!ring.open()) {
          if (!ring.Open(w->role, w->token, &err)) {
            std::this_thread::sleep_for(std::chrono::milliseconds(100));
            continue;
          }
          w->opened = true;
        }
        RingConsumer::Frame f;
        if (!ring.Acquire(100, &f)) continue;
        // A 16x16 grid of samples: mostly magenta (R and B high, G low), mostly cyan (G and B high, R low), or neither.
        int64_t mag = 0, cyan = 0, n = 0;
        for (int gy = 0; gy < 16; gy++)
          for (int gx = 0; gx < 16; gx++) {
            const uint32_t x = (f.width - 1) * gx / 15, y = (f.height - 1) * gy / 15;
            const uint8_t* p = f.bgra + static_cast<size_t>(y) * f.stride + static_cast<size_t>(x) * 4;
            n++;
            if (p[2] > 170 && p[1] < 90 && p[0] > 170) mag++;
            if (p[2] < 90 && p[1] > 170 && p[0] > 170) cyan++;
          }
        const uint32_t fw = f.width, fh = f.height;
        if (!ring.Release()) {
          w->torn++;
          continue;
        }
        w->frames++;
        if (mag * 10 >= n * 6) w->magenta++;  // 60 % of the samples (the moving white bar covers the rest)
        else if (cyan * 10 >= n * 6) w->cyan++;
        else w->other++;
        std::lock_guard<std::mutex> l(w->mu);
        w->sizes.insert({fw, fh});
      }
    });
  }
  for (auto& t : threads) t.join();
  int rc = 0;
  for (auto& w : watches) {
    Json j = Json::Object();
    j.Set("ring", Json::String(w->role + ":" + w->token)).Set("opened", Json::Bool(w->opened));
    j.Set("frames", Json::Int(w->frames)).Set("magenta", Json::Int(w->magenta)).Set("cyan", Json::Int(w->cyan)).Set("other", Json::Int(w->other)).Set("torn", Json::Int(w->torn));
    Json sizes = Json::Array();
    for (const auto& s : w->sizes) sizes.Push(Json::String(std::to_string(s.first) + "x" + std::to_string(s.second)));
    j.Set("sizes", sizes);
    printf("%s\n", j.Dump().c_str());
  }
  fflush(stdout);
  return rc;
}
