// castcade-video: the non-VR sender's source (WORK D10.6; docs/design/spectator-video-native.md §3 point 1): Windows
// Graphics Capture of the VPX player window itself. The companion names the window (`source wgc`: the VPX pid and the
// title words `pickCaptureWindow` matches, the fit box and the fps the Electron capture would have used); the helper
// finds the window, captures it through a Direct3D11CaptureFramePool on its own D3D11 device, copies each frame to a
// staging texture, maps it and hands the BGRA rows to the one conversion path (source.cpp): scaled with libyuv to fit
// inside the box (never upscaled, aspect kept: a portrait playfield window stays portrait), decimated to the fps by the
// push clock, converted to NV12. WGC composes the window from the DWM, so it does not care whether VPX renders with
// OpenGL or D3D11 and does not need the window in front; a minimised window, one on another virtual desktop, and a
// DRM-protected one give nothing (README.md).
//
// Written against the WinRT ABI (`windows.graphics.capture.h` + WRL), not C++/WinRT: the helper is built without C++
// exceptions (`_HAS_EXCEPTIONS=0`, `/EHs-c-`, libwebrtc's toolchain shape) and C++/WinRT reports every failure by
// throwing, which would end the process exactly on the paths this source must survive (a window that closed between
// the find and the item, a session Windows refuses).
#pragma once

#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

class Json;
struct SourceConfig;

// A top-level window as the finder sees it: client area in physical pixels.
struct WgcWindow {
  uintptr_t hwnd = 0;
  int pid = 0;
  std::string title;
  int width = 0, height = 0;
};

// EnumWindows: the largest visible, uncloaked, unminimised top-level window of `pid` (0: any process) whose title
// contains `title` (case-insensitive; empty: any title) and whose client area is not empty. false when there is none.
bool FindWgcWindow(int pid, const std::string& title, WgcWindow* out);

// I11.5.2 (0.3.1): a PuP, B2S or DMD *screen* as the player's own VPX shows it. A PuP pack draws one screen as a stack
// of windows of PinUP's process: the screen's own window (`PUPSCREEN5`), often hidden when nothing plays on it, and the
// pop-up screens the pack places over it (`CustomPos "5,0,0,100,100"`: Die Hard Trilogy's mode videos on screen 12,
// Blood Machines' on 11 to 15). VPX 10.8's `CaptureExternalDMD` / `CapturePUP` (captureExt.cpp) finds the named window
// with FindWindow (title, then class; hidden or not), takes its rectangle (GetWindowRect, kept inside its monitor) and
// copies that rectangle out of a duplicate of the monitor: the player sees the whole stack. So does this.
struct ScreenRegion {
  uintptr_t hwnd = 0;          // the named window
  int pid = 0;                 // its process
  std::string title;           // its title
  bool named_visible = false;  // the named window itself is shown
  uintptr_t monitor = 0;       // HMONITOR the rectangle is on
  int mon_x = 0, mon_y = 0;    // that monitor's top-left on the desktop (physical pixels)
  int x = 0, y = 0, width = 0, height = 0;  // the rectangle on the desktop, kept inside the monitor (physical pixels)
  // A shown window (visible, not minimised, not cloaked) of `pid` overlaps the rectangle: the first in z-order. A
  // named window that is hidden with nothing of its program shown over its place gives nothing: the rectangle is then
  // whatever else is on that monitor (the desktop, another program), which is never sent to anyone.
  std::string shown_by;
  bool shown() const { return !shown_by.empty(); }
  // The parts of the rectangle the shown windows of `pid` cover (rectangle-relative); `covered_all` when one of them
  // covers it whole. What none covers is sent black (MaskUncovered): a hidden named window's place may be a whole
  // monitor of which a PuP pop-up covers a corner, and the rest of it is the player's desktop.
  struct Box { int x, y, w, h; };
  std::vector<Box> cover;
  bool covered_all = false;
};

// The first of `names`, in their order, found as the exact title (case-insensitive) of a top-level window of another
// process, else as its exact class name (case-insensitive), shown or hidden (VPX's FindWindow); a shown one before a
// hidden one, the largest of several. Its rectangle as VPX copies it, and what is shown there. false when none.
bool FindNamedScreen(const std::vector<std::string>& names, ScreenRegion* out, std::string* matched);
std::string ScreenWords(const ScreenRegion& s);

// Blacks out (BGRA 0,0,0,255) every pixel of a w x h picture of the rectangle that none of `cover` contains; `cover`
// is in the rectangle's own pixels (rw x rh), scaled to the picture's. `keep` is the caller's cache of the mask.
void MaskUncovered(uint8_t* bgra, int stride, int w, int h, int rw, int rh, const std::vector<ScreenRegion::Box>& cover, std::vector<uint8_t>* keep);

// GraphicsCaptureSession::IsSupported() behind the activation factories: false (with why) where WGC cannot run
// (Windows before 1903, or no desktop session to compose from: CI).
bool WgcSupported(std::string* why);

// One capture of one window. `Start` makes the item for the HWND (IGraphicsCaptureItemInterop), a free-threaded
// B8G8R8A8 pool of two buffers on a fresh D3D11 device, cursor off, the yellow border off where the API exists
// (checked with ApiInformation::IsPropertyPresent), and runs; every `FrameArrived` reaches `on_frame` on the pool's
// thread with the window's client area as BGRA rows (the title bar and frame of a windowed VPX are cropped away by the
// DWM frame bounds; a borderless or fullscreen window is handed over whole). A resized window recreates the pool at
// the new size behind the frame. `Stop` closes the session and the pool; no callback runs after it returns.
class WgcCapture {
 public:
  using FrameFn = std::function<void(const uint8_t* bgra, int stride, int width, int height)>;
  WgcCapture();
  ~WgcCapture();
  WgcCapture(const WgcCapture&) = delete;
  WgcCapture& operator=(const WgcCapture&) = delete;

  bool Start(uintptr_t hwnd, FrameFn on_frame, std::string* err);
  // I11.5.2 (0.3.1): the whole monitor (IGraphicsCaptureItemInterop::CreateForMonitor), each frame cropped to
  // `SetCrop`'s rectangle (monitor-relative, physical pixels) on the GPU before the copy to the CPU.
  bool StartMonitor(uintptr_t hmonitor, int crop_x, int crop_y, int crop_w, int crop_h, FrameFn on_frame, std::string* err);
  void SetCrop(int x, int y, int w, int h);
  void Stop();
  // The item's Closed event fired: the window is gone.
  bool closed() const;
  // Frames handed to on_frame, and the mean texture copy + map time per frame in microseconds.
  int64_t frames() const;
  double copy_map_us() const;

 private:
  bool StartItem(uintptr_t hwnd, uintptr_t hmonitor, int crop_x, int crop_y, int crop_w, int crop_h, FrameFn on_frame, std::string* err);
  struct Impl;
  std::shared_ptr<Impl> impl_;
};

// The `source wgc` command's fields into `cfg` (kind, pid, title, width, height, fps): one of pid / title, a fit box of
// at least 64x64, fps 1..120. false with the reason for `error bad_command`.
bool ParseWgcSource(const Json& c, SourceConfig* cfg, std::string* err);

// `--wgc-selftest [--pid n | --title "..."] [--seconds 5]`: captures the window (default: any "Visual Pinball Player",
// else this process's console window) for `seconds` and prints frames, size, mean copy + map µs. Prints `skipped: no
// capture session` and returns 0 where WGC is not supported or the item cannot be made (CI); 1 when a window was
// captured and no frame came. With `names` (comma-separated, `--screen "PUPSCREEN5,PUPSCREEN1"`): the screen region of
// FindNamedScreen instead (what a `pupsource` sends), printing what was found and the colour at its centre.
int RunWgcSelftest(int pid, const std::string& title, int seconds, const std::string& names = "");
