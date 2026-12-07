#include "source_wgc.h"

#include <windows.h>
#include <d3d11.h>
#include <dwmapi.h>
#include <dxgi1_2.h>
#include <inspectable.h>
#include <roapi.h>
#include <winstring.h>
#include <wrl.h>
#include <windows.foundation.h>
#include <windows.foundation.metadata.h>
#include <windows.graphics.capture.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.h>
#include <windows.graphics.directx.direct3d11.interop.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <cwctype>
#include <mutex>
#include <thread>
#include <vector>

#include "libyuv/scale_argb.h"

#include "json.h"
#include "source.h"
#include "util.h"

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Wrappers::HStringReference;
namespace WGC = ABI::Windows::Graphics::Capture;
namespace WFM = ABI::Windows::Foundation::Metadata;
namespace D3D = ABI::Windows::Graphics::DirectX::Direct3D11;
using ABI::Windows::Foundation::ITypedEventHandler;
using ABI::Windows::Graphics::SizeInt32;

namespace {

// ---------------------------------------------------------------- WinRT plumbing without exceptions

// RoInitialize for the calling thread (the finder, the capture thread, the selftest); the pool's callbacks come on
// system threadpool threads, which are MTA already. A thread that is an STA already stays one.
class RoInit {
 public:
  RoInit() { hr_ = RoInitialize(RO_INIT_MULTITHREADED); }
  ~RoInit() { if (hr_ == S_OK || hr_ == S_FALSE) RoUninitialize(); }
 private:
  HRESULT hr_;
};

template <class T>
HRESULT Factory(const WCHAR* runtime_class, ComPtr<T>& out) {
  return RoGetActivationFactory(HStringReference(reinterpret_cast<const wchar_t*>(runtime_class), static_cast<UINT32>(wcslen(reinterpret_cast<const wchar_t*>(runtime_class)))).Get(), __uuidof(T),
                                reinterpret_cast<void**>(out.ReleaseAndGetAddressOf()));
}

std::string Hex(HRESULT hr) {
  char b[16];
  snprintf(b, sizeof b, "0x%08lx", static_cast<unsigned long>(hr));
  return b;
}

// User32 geometry is DPI-virtualised for an unaware thread; the capture is in physical pixels, so every thread that
// measures a window is made per-monitor aware first (what window-geometry.ts does in its probe).
void DpiAware() { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2); }

// ApiInformation::IsPropertyPresent("Windows.Graphics.Capture.GraphicsCaptureSession", "IsBorderRequired"): Windows 11
// (and 10 21H1+). Absent: the yellow capture border stays, nothing else changes.
bool BorderApiPresent() {
  ComPtr<WFM::IApiInformationStatics> api;
  if (FAILED(Factory(RuntimeClass_Windows_Foundation_Metadata_ApiInformation, api))) return false;
  boolean present = 0;
  const HRESULT hr = api->IsPropertyPresent(HStringReference(L"Windows.Graphics.Capture.GraphicsCaptureSession").Get(),
                                            HStringReference(L"IsBorderRequired").Get(), &present);
  return SUCCEEDED(hr) && present;
}

// ---------------------------------------------------------------- finding the window

std::wstring Lower(std::wstring s) {
  for (auto& c : s) c = static_cast<wchar_t>(towlower(c));
  return s;
}

bool Cloaked(HWND h) {
  DWORD c = 0;
  return SUCCEEDED(DwmGetWindowAttribute(h, DWMWA_CLOAKED, &c, sizeof c)) && c != 0;
}

struct FindCtx {
  int pid;
  std::wstring needle;
  WgcWindow best;
  bool found = false;
};

BOOL CALLBACK EnumProc(HWND h, LPARAM l) {
  FindCtx* ctx = reinterpret_cast<FindCtx*>(l);
  if (!IsWindowVisible(h) || IsIconic(h) || Cloaked(h)) return TRUE;
  DWORD pid = 0;
  GetWindowThreadProcessId(h, &pid);
  if (ctx->pid && static_cast<int>(pid) != ctx->pid) return TRUE;
  wchar_t buf[512];
  const int n = GetWindowTextW(h, buf, 512);
  std::wstring title(buf, n > 0 ? n : 0);
  if (!ctx->needle.empty() && Lower(title).find(ctx->needle) == std::wstring::npos) return TRUE;
  RECT r{};
  if (!GetClientRect(h, &r)) return TRUE;
  const int w = r.right - r.left, hh = r.bottom - r.top;
  if (w < 1 || hh < 1) return TRUE;
  if (ctx->found && static_cast<int64_t>(w) * hh <= static_cast<int64_t>(ctx->best.width) * ctx->best.height) return TRUE;
  ctx->best = WgcWindow{reinterpret_cast<uintptr_t>(h), static_cast<int>(pid), Utf8FromWide(title.c_str()), w, hh};
  ctx->found = true;
  return TRUE;
}

// The window's client area inside the captured content (the DWM frame bounds): a windowed VPX's title bar and frame
// are not the playfield. The whole content when it cannot be told or the client area does not lie inside it.
RECT ClientRectIn(HWND hwnd, int cw, int ch) {
  const RECT full{0, 0, cw, ch};
  RECT ext{};
  if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &ext, sizeof ext))) return full;
  RECT cr{};
  POINT p{0, 0};
  if (!GetClientRect(hwnd, &cr) || !ClientToScreen(hwnd, &p)) return full;
  const int l = p.x - ext.left, t = p.y - ext.top;
  const int r = l + (cr.right - cr.left), b = t + (cr.bottom - cr.top);
  if (l < 0 || t < 0 || r > cw || b > ch || r - l < 1 || b - t < 1) return full;
  return RECT{l, t, r, b};
}

}  // namespace

bool FindWgcWindow(int pid, const std::string& title, WgcWindow* out) {
  DpiAware();
  FindCtx ctx{pid, Lower(WideFromUtf8(title))};
  EnumWindows(EnumProc, reinterpret_cast<LPARAM>(&ctx));
  if (ctx.found) *out = ctx.best;
  return ctx.found;
}

namespace {
struct NamedCandidate {
  HWND hwnd;
  int pid;
  std::wstring title, cls;  // lower case
  std::string title_utf8;
  bool shown;               // visible, not minimised, not cloaked, with a client area
  RECT rect;                // GetWindowRect (physical pixels: the thread is per-monitor aware)
};

bool Shown(HWND h) {
  if (!IsWindowVisible(h) || IsIconic(h) || Cloaked(h)) return false;
  RECT r{};
  return GetClientRect(h, &r) && r.right - r.left >= 1 && r.bottom - r.top >= 1;
}

// Every top-level window of another process, shown or hidden, in z-order (top first: EnumWindows' order).
BOOL CALLBACK EnumAllProc(HWND h, LPARAM l) {
  auto* all = reinterpret_cast<std::vector<NamedCandidate>*>(l);
  DWORD pid = 0;
  GetWindowThreadProcessId(h, &pid);
  if (pid == GetCurrentProcessId()) return TRUE;  // never our own window (the PuP window sink sits over this name)
  RECT wr{};
  if (!GetWindowRect(h, &wr)) return TRUE;
  wchar_t buf[512];
  const int n = GetWindowTextW(h, buf, 512);
  wchar_t cls[256];
  const int c = GetClassNameW(h, cls, 256);
  const std::wstring title(buf, n > 0 ? n : 0);
  all->push_back(NamedCandidate{h, static_cast<int>(pid), Lower(title), Lower(std::wstring(cls, c > 0 ? c : 0)), Utf8FromWide(title.c_str()), Shown(h), wr});
  return TRUE;
}

int64_t Area(const RECT& r) { return static_cast<int64_t>(std::max(0L, r.right - r.left)) * std::max(0L, r.bottom - r.top); }
}  // namespace

bool FindNamedScreen(const std::vector<std::string>& names, ScreenRegion* out, std::string* matched) {
  DpiAware();
  std::vector<NamedCandidate> all;
  EnumWindows(EnumAllProc, reinterpret_cast<LPARAM>(&all));
  const NamedCandidate* best = nullptr;
  for (const std::string& name : names) {
    const std::wstring want = Lower(WideFromUtf8(name));
    if (want.empty()) continue;
    for (int pass = 0; pass < 2 && !best; pass++) {  // the title first, then the class name
      for (const NamedCandidate& c : all) {
        if ((pass == 0 ? c.title : c.cls) != want || Area(c.rect) < 1) continue;
        if (!best || (c.shown && !best->shown) || (c.shown == best->shown && Area(c.rect) > Area(best->rect))) best = &c;
      }
    }
    if (best) {
      if (matched) *matched = name;
      break;
    }
  }
  if (!best) return false;
  // The rectangle as VPX copies it (captureExt.cpp): the window's rectangle, kept inside the monitor it is on.
  const HMONITOR mon = MonitorFromRect(&best->rect, MONITOR_DEFAULTTONEAREST);
  MONITORINFO mi{};
  mi.cbSize = sizeof mi;
  if (!mon || !GetMonitorInfoW(mon, &mi)) return false;
  const RECT& m = mi.rcMonitor;
  const int mw = m.right - m.left, mh = m.bottom - m.top;
  ScreenRegion s;
  s.hwnd = reinterpret_cast<uintptr_t>(best->hwnd);
  s.pid = best->pid;
  s.title = best->title_utf8;
  s.named_visible = best->shown;
  s.monitor = reinterpret_cast<uintptr_t>(mon);
  s.mon_x = m.left;
  s.mon_y = m.top;
  s.width = std::min<int>(best->rect.right - best->rect.left, mw);
  s.height = std::min<int>(best->rect.bottom - best->rect.top, mh);
  s.x = std::clamp<int>(best->rect.left, m.left, m.right - s.width);
  s.y = std::clamp<int>(best->rect.top, m.top, m.bottom - s.height);
  const RECT region{s.x, s.y, s.x + s.width, s.y + s.height};
  for (const NamedCandidate& c : all) {  // z-order: the topmost shown window of the same program over the region first
    if (c.pid != s.pid || !c.shown) continue;
    RECT in{};
    if (!IntersectRect(&in, &region, &c.rect)) continue;
    if (s.shown_by.empty()) s.shown_by = c.title_utf8.empty() ? "(untitled)" : c.title_utf8;
    s.cover.push_back(ScreenRegion::Box{in.left - s.x, in.top - s.y, in.right - in.left, in.bottom - in.top});
    if (EqualRect(&in, &region)) s.covered_all = true;
  }
  *out = s;
  return true;
}

void MaskUncovered(uint8_t* bgra, int stride, int w, int h, int rw, int rh, const std::vector<ScreenRegion::Box>& cover, std::vector<uint8_t>* keep) {
  if (w < 1 || h < 1 || rw < 1 || rh < 1) return;
  const size_t n = static_cast<size_t>(w) * h;
  if (keep->size() != n) {
    keep->assign(n, 0);
    for (const auto& b : cover) {  // the box in the picture's pixels, rounded outwards
      const int x0 = std::max(0, static_cast<int>(static_cast<int64_t>(b.x) * w / rw));
      const int y0 = std::max(0, static_cast<int>(static_cast<int64_t>(b.y) * h / rh));
      const int x1 = std::min(w, static_cast<int>((static_cast<int64_t>(b.x + b.w) * w + rw - 1) / rw));
      const int y1 = std::min(h, static_cast<int>((static_cast<int64_t>(b.y + b.h) * h + rh - 1) / rh));
      for (int y = y0; y < y1; y++) std::fill(keep->begin() + static_cast<size_t>(y) * w + x0, keep->begin() + static_cast<size_t>(y) * w + x1, uint8_t{1});
    }
  }
  for (int y = 0; y < h; y++) {
    uint32_t* row = reinterpret_cast<uint32_t*>(bgra + static_cast<size_t>(y) * stride);
    const uint8_t* k = keep->data() + static_cast<size_t>(y) * w;
    for (int x = 0; x < w; x++)
      if (!k[x]) row[x] = 0xFF000000u;
  }
}

static bool SameCover(const ScreenRegion& a, const ScreenRegion& b) {
  if (a.covered_all != b.covered_all || a.cover.size() != b.cover.size()) return false;
  for (size_t i = 0; i < a.cover.size(); i++) {
    const auto &p = a.cover[i], &q = b.cover[i];
    if (p.x != q.x || p.y != q.y || p.w != q.w || p.h != q.h) return false;
  }
  return true;
}

std::string ScreenWords(const ScreenRegion& s) {
  std::string w = "\"" + s.title + "\"" + (s.named_visible ? "" : " (hidden)") + " " + std::to_string(s.width) + "x" + std::to_string(s.height) + " at " +
                  std::to_string(s.x) + "," + std::to_string(s.y) + " (pid " + std::to_string(s.pid) + ")";
  if (s.shown() && s.shown_by != s.title) w += ", shown there: \"" + s.shown_by + "\" on top";
  if (s.shown() && !s.covered_all) w += ", partly covered by its program (the rest sent black)";
  return w;
}

bool WgcSupported(std::string* why) {
  RoInit ro;
  ComPtr<WGC::IGraphicsCaptureSessionStatics> statics;
  const HRESULT hr = Factory(RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureSession, statics);
  if (FAILED(hr)) {
    *why = "Windows.Graphics.Capture is not available (" + Hex(hr) + ")";
    return false;
  }
  boolean ok = 0;
  if (FAILED(statics->IsSupported(&ok)) || !ok) {
    *why = "GraphicsCaptureSession::IsSupported() is false";
    return false;
  }
  return true;
}

// ---------------------------------------------------------------- the capture

struct WgcCapture::Impl {
  std::mutex mu;
  bool stopped = false;
  HWND hwnd = nullptr;
  // StartMonitor: the whole monitor, cropped to `crop` (monitor-relative; guarded by mu).
  bool monitor_mode = false;
  RECT monitor_crop{};
  FrameFn on_frame;
  ComPtr<ID3D11Device> dev;
  ComPtr<ID3D11DeviceContext> ctx;
  ComPtr<D3D::IDirect3DDevice> rt_dev;
  ComPtr<WGC::IGraphicsCaptureItem> item;
  ComPtr<WGC::IDirect3D11CaptureFramePool> pool;
  ComPtr<WGC::IGraphicsCaptureSession> session;
  EventRegistrationToken frame_token{}, closed_token{};
  SizeInt32 pool_size{};
  ComPtr<ID3D11Texture2D> staging;
  int staging_w = 0, staging_h = 0;
  std::atomic<bool> closed{false};
  std::atomic<int64_t> frames{0};
  std::atomic<int64_t> copy_us{0};

  void OnFrame() {
    std::lock_guard<std::mutex> l(mu);
    if (stopped) return;
    DpiAware();
    ComPtr<WGC::IDirect3D11CaptureFrame> frame;
    if (FAILED(pool->TryGetNextFrame(&frame)) || !frame) return;
    const int64_t t0 = NowUs();
    SizeInt32 content{};
    frame->get_ContentSize(&content);
    ComPtr<D3D::IDirect3DSurface> surface;
    if (FAILED(frame->get_Surface(&surface)) || !surface) return;
    ComPtr<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess> access;
    ComPtr<ID3D11Texture2D> tex;
    if (FAILED(surface.As(&access)) || FAILED(access->GetInterface(IID_PPV_ARGS(&tex)))) return;
    D3D11_TEXTURE2D_DESC td{};
    tex->GetDesc(&td);
    // The pool's buffers keep their size until recreated: a window that changed size fills part of this one.
    const int cw = std::min<int>(content.Width, static_cast<int>(td.Width));
    const int ch = std::min<int>(content.Height, static_cast<int>(td.Height));
    RECT crop{};
    if (cw >= 1 && ch >= 1) {
      if (!monitor_mode) {
        crop = ClientRectIn(hwnd, cw, ch);
      } else {
        const RECT all{0, 0, cw, ch};
        if (!IntersectRect(&crop, &monitor_crop, &all)) crop = RECT{};
      }
    }
    const int w = crop.right - crop.left, h = crop.bottom - crop.top;
    if (w >= 1 && h >= 1) {
      if (!staging || staging_w != w || staging_h != h) {
        D3D11_TEXTURE2D_DESC sd{};
        sd.Width = w;
        sd.Height = h;
        sd.MipLevels = 1;
        sd.ArraySize = 1;
        sd.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        sd.SampleDesc.Count = 1;
        sd.Usage = D3D11_USAGE_STAGING;
        sd.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        staging.Reset();
        if (SUCCEEDED(dev->CreateTexture2D(&sd, nullptr, &staging))) {
          staging_w = w;
          staging_h = h;
        }
      }
      if (staging) {
        const D3D11_BOX box{static_cast<UINT>(crop.left), static_cast<UINT>(crop.top), 0, static_cast<UINT>(crop.right), static_cast<UINT>(crop.bottom), 1};
        ctx->CopySubresourceRegion(staging.Get(), 0, 0, 0, 0, tex.Get(), 0, &box);
        D3D11_MAPPED_SUBRESOURCE m{};
        if (SUCCEEDED(ctx->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &m))) {
          copy_us += NowUs() - t0;
          frames++;
          if (on_frame) on_frame(static_cast<const uint8_t*>(m.pData), static_cast<int>(m.RowPitch), w, h);
          ctx->Unmap(staging.Get(), 0);
        }
      }
    }
    // The window changed size: the next frames come in buffers of the new size.
    if (content.Width > 0 && content.Height > 0 && (content.Width != pool_size.Width || content.Height != pool_size.Height)) {
      pool_size = content;
      pool->Recreate(rt_dev.Get(), ABI::Windows::Graphics::DirectX::DirectXPixelFormat_B8G8R8A8UIntNormalized, 2, content);
    }
  }
};

WgcCapture::WgcCapture() = default;
WgcCapture::~WgcCapture() { Stop(); }

bool WgcCapture::Start(uintptr_t hwnd, FrameFn on_frame, std::string* err) { return StartItem(hwnd, 0, 0, 0, 0, 0, std::move(on_frame), err); }

bool WgcCapture::StartMonitor(uintptr_t hmonitor, int crop_x, int crop_y, int crop_w, int crop_h, FrameFn on_frame, std::string* err) {
  return StartItem(0, hmonitor, crop_x, crop_y, crop_w, crop_h, std::move(on_frame), err);
}

void WgcCapture::SetCrop(int x, int y, int w, int h) {
  if (!impl_) return;
  std::lock_guard<std::mutex> l(impl_->mu);
  impl_->monitor_crop = RECT{x, y, x + w, y + h};
}

bool WgcCapture::StartItem(uintptr_t hwnd, uintptr_t hmonitor, int crop_x, int crop_y, int crop_w, int crop_h, FrameFn on_frame, std::string* err) {
  Stop();
  auto im = std::make_shared<Impl>();
  im->hwnd = reinterpret_cast<HWND>(hwnd);
  im->monitor_mode = hmonitor != 0;
  im->monitor_crop = RECT{crop_x, crop_y, crop_x + crop_w, crop_y + crop_h};
  im->on_frame = std::move(on_frame);
  HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &im->dev, nullptr, &im->ctx);
  if (FAILED(hr)) {
    *err = "D3D11CreateDevice failed (" + Hex(hr) + ")";
    return false;
  }
  ComPtr<ID3D10Multithread> mt;
  if (SUCCEEDED(im->dev.As(&mt))) mt->SetMultithreadProtected(TRUE);
  ComPtr<IDXGIDevice> dxgi;
  ComPtr<IInspectable> insp;
  if (FAILED(im->dev.As(&dxgi)) || FAILED(hr = CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), &insp)) || FAILED(insp.As(&im->rt_dev))) {
    *err = "CreateDirect3D11DeviceFromDXGIDevice failed (" + Hex(hr) + ")";
    return false;
  }
  ComPtr<IGraphicsCaptureItemInterop> interop;
  if (FAILED(hr = Factory(RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureItem, interop))) {
    *err = "no GraphicsCaptureItem factory (" + Hex(hr) + ")";
    return false;
  }
  if (im->monitor_mode) {
    if (FAILED(hr = interop->CreateForMonitor(reinterpret_cast<HMONITOR>(hmonitor), IID_PPV_ARGS(&im->item)))) {
      *err = "GraphicsCaptureItem::CreateForMonitor failed (" + Hex(hr) + ")";
      return false;
    }
  } else if (FAILED(hr = interop->CreateForWindow(im->hwnd, IID_PPV_ARGS(&im->item)))) {
    *err = "GraphicsCaptureItem::CreateForWindow failed (" + Hex(hr) + ")";
    return false;
  }
  SizeInt32 size{};
  im->item->get_Size(&size);
  if (size.Width < 1 || size.Height < 1) {
    *err = im->monitor_mode ? "the monitor has no size" : "the window has no size";
    return false;
  }
  ComPtr<WGC::IDirect3D11CaptureFramePoolStatics2> pools;
  if (FAILED(hr = Factory(RuntimeClass_Windows_Graphics_Capture_Direct3D11CaptureFramePool, pools)) ||
      FAILED(hr = pools->CreateFreeThreaded(im->rt_dev.Get(), ABI::Windows::Graphics::DirectX::DirectXPixelFormat_B8G8R8A8UIntNormalized, 2, size, &im->pool))) {
    *err = "Direct3D11CaptureFramePool::CreateFreeThreaded failed (" + Hex(hr) + ")";
    return false;
  }
  im->pool_size = size;
  // The callbacks hold the Impl weakly: one in flight after Stop finds nothing to do.
  std::weak_ptr<Impl> weak = im;
  // A free-threaded pool raises its events on threadpool threads and refuses a delegate that is not agile
  // (RO_E_MUST_BE_AGILE): FtmBase makes these two so.
  using FrameHandler = Microsoft::WRL::Implements<Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::ClassicCom>, ITypedEventHandler<WGC::Direct3D11CaptureFramePool*, IInspectable*>, Microsoft::WRL::FtmBase>;
  using ClosedHandler = Microsoft::WRL::Implements<Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::ClassicCom>, ITypedEventHandler<WGC::GraphicsCaptureItem*, IInspectable*>, Microsoft::WRL::FtmBase>;
  auto on_arrived = Microsoft::WRL::Callback<FrameHandler>(
      [weak](WGC::IDirect3D11CaptureFramePool*, IInspectable*) -> HRESULT {
        if (auto p = weak.lock()) p->OnFrame();
        return S_OK;
      });
  auto on_closed = Microsoft::WRL::Callback<ClosedHandler>(
      [weak](WGC::IGraphicsCaptureItem*, IInspectable*) -> HRESULT {
        if (auto p = weak.lock()) p->closed = true;
        return S_OK;
      });
  if (!on_arrived || !on_closed || FAILED(hr = im->pool->add_FrameArrived(on_arrived.Get(), &im->frame_token))) {
    *err = "FrameArrived handler failed (" + Hex(hr) + ")";
    return false;
  }
  im->item->add_Closed(on_closed.Get(), &im->closed_token);
  if (FAILED(hr = im->pool->CreateCaptureSession(im->item.Get(), &im->session))) {
    *err = "CreateCaptureSession failed (" + Hex(hr) + ")";
    return false;
  }
  ComPtr<WGC::IGraphicsCaptureSession2> s2;
  if (SUCCEEDED(im->session.As(&s2))) s2->put_IsCursorCaptureEnabled(FALSE);
  if (BorderApiPresent()) {
    ComPtr<WGC::IGraphicsCaptureSession3> s3;
    if (SUCCEEDED(im->session.As(&s3))) s3->put_IsBorderRequired(FALSE);
  }
  if (FAILED(hr = im->session->StartCapture())) {
    *err = "StartCapture failed (" + Hex(hr) + ")";
    return false;
  }
  impl_ = std::move(im);
  return true;
}

void WgcCapture::Stop() {
  std::shared_ptr<Impl> im = std::move(impl_);
  if (!im) return;
  {
    std::lock_guard<std::mutex> l(im->mu);  // a callback mid-frame finishes first
    im->stopped = true;
  }
  if (im->pool) im->pool->remove_FrameArrived(im->frame_token);
  if (im->item) im->item->remove_Closed(im->closed_token);
  ComPtr<ABI::Windows::Foundation::IClosable> c;
  if (im->session && SUCCEEDED(im->session.As(&c))) c->Close();
  if (im->pool && SUCCEEDED(im->pool.As(&c))) c->Close();
}

bool WgcCapture::closed() const { return impl_ && impl_->closed.load(); }
int64_t WgcCapture::frames() const { return impl_ ? impl_->frames.load() : 0; }
double WgcCapture::copy_map_us() const {
  if (!impl_) return 0;
  const int64_t n = impl_->frames.load();
  return n ? static_cast<double>(impl_->copy_us.load()) / n : 0;
}

// ---------------------------------------------------------------- the source's wgc run (Source's member, source.h)

namespace {
// Fits w x h inside the box, never upscaled, both sizes even (4:2:0).
void FitBox(int w, int h, int bw, int bh, int* dw, int* dh) {
  const double k = std::min(1.0, std::min(static_cast<double>(bw) / w, static_cast<double>(bh) / h));
  *dw = std::max(2, static_cast<int>(std::lround(w * k)) & ~1);
  *dh = std::max(2, static_cast<int>(std::lround(h * k)) & ~1);
}

std::string WindowWords(const WgcWindow& w) {
  return "\"" + w.title + "\" " + std::to_string(w.width) + "x" + std::to_string(w.height) + " (pid " + std::to_string(w.pid) + ")";
}
}  // namespace

void Source::RunWgc(SourceConfig cfg, uint64_t gen) {
  auto live = [&] { return generation_.load() == gen; };
  auto wait = [&](int ms) {
    for (int t = 0; t < ms && live(); t += 50) std::this_thread::sleep_for(std::chrono::milliseconds(50));
  };
  RoInit ro;
  std::string why;
  if (!WgcSupported(&why)) {
    LogLine("%s: wgc: %s", name_.c_str(), why.c_str());
    SetState("missing");
    while (live()) wait(1000);
    return;
  }
  const int64_t period_us = 1000000 / std::max(1, std::min(120, cfg.fps));
  std::string last_err;
  const char* who = name_.c_str();
  int64_t due_us = 0;
  std::vector<uint8_t> scaled;
  // The screen path's cover (FindNamedScreen): what of the named window's rectangle its program's shown windows
  // cover; the rest of a frame is sent black. Written by the once-a-second check, read on the capture thread.
  struct {
    std::mutex mu;
    bool on = false;  // false: send the frame as it is (the window path, or a rectangle covered whole)
    std::vector<ScreenRegion::Box> cover;
    int rw = 0, rh = 0;
    std::vector<uint8_t> keep;  // the cached mask, rebuilt when the cover or the frame size changes
    int kw = 0, kh = 0;
    std::vector<uint8_t> copy;
  } mask;
  auto set_mask = [&](const ScreenRegion& s) {
    std::lock_guard<std::mutex> l(mask.mu);
    mask.on = !s.covered_all;
    mask.cover = s.cover;
    mask.rw = s.width;
    mask.rh = s.height;
    mask.keep.clear();
  };
  // One captured frame (BGRA rows, already cropped) onto the track: the push clock, the fit, the conversion.
  auto push = [&](const uint8_t* bgra, int stride, int w, int h) {
    // The push clock: the window renders at its own rate; one frame per period goes on (the nearest after it is
    // due), whether or not sending; a window that paused restarts the clock from its next frame.
    const int64_t now = NowUs();
    if (due_us == 0) due_us = now;
    if (now < due_us - period_us / 4) return;
    due_us = std::max(due_us + period_us, now + period_us / 2);
    int dw, dh;
    FitBox(w, h, cfg.width, cfg.height, &dw, &dh);
    {
      std::lock_guard<std::mutex> l(mu_);  // the size it is (or would be) sent at, for the source events
      out_w_ = dw;
      out_h_ = dh;
    }
    if (!enabled_) {
      Count(0);
      return;
    }
    const int64_t t0 = NowUs();
    {
      std::lock_guard<std::mutex> l(mask.mu);
      if (mask.on) {  // a copy (the mapped frame is read-only), with what no PuP window covers made black
        if (mask.kw != w || mask.kh != h) mask.keep.clear();
        mask.kw = w;
        mask.kh = h;
        mask.copy.resize(static_cast<size_t>(w) * 4 * h);
        for (int y = 0; y < h; y++) std::memcpy(mask.copy.data() + static_cast<size_t>(y) * w * 4, bgra + static_cast<size_t>(y) * stride, static_cast<size_t>(w) * 4);
        MaskUncovered(mask.copy.data(), w * 4, w, h, mask.rw, mask.rh, mask.cover, &mask.keep);
        bgra = mask.copy.data();
        stride = w * 4;
      }
    }
    auto buf = webrtc::NV12Buffer::Create(dw, dh);
    if (dw == w && dh == h) {
      ConvertBgraToNv12(bgra, stride, w, h, buf.get());
    } else {
      scaled.resize(static_cast<size_t>(dw) * 4 * dh);
      libyuv::ARGBScale(bgra, stride, w, h, scaled.data(), dw * 4, dw, dh, libyuv::kFilterBilinear);
      ConvertBgraToNv12(scaled.data(), dw * 4, dw, dh, buf.get());
    }
    Count(NowUs() - t0);
    on_frame_(buf, now);
  };

  if (!cfg.titles.empty()) {
    // I11.5.2 (0.3.1): a PuP / B2S / DMD screen by name, captured as the player's VPX shows it (FindNamedScreen): the
    // rectangle of the named window, hidden or not, cut out of a capture of its monitor, so every pop-up screen the
    // pack draws over it comes too. Nothing is sent while nothing of the named window's program is shown there.
    std::string last_why;
    auto not_now = [&](const std::string& why) {
      if (why != last_why) {
        LogLine("%s: wgc: %s", who, why.c_str());
        last_why = why;
      }
      SetState("missing");
      wait(1000);
    };
    while (live()) {
      ScreenRegion scr;
      std::string matched;
      if (!FindNamedScreen(cfg.titles, &scr, &matched)) {
        not_now("no window of that name");
        continue;
      }
      if (!scr.shown()) {
        not_now("\"" + scr.title + "\" is there but hidden, and nothing of its program is shown over its place: nothing to send");
        continue;
      }
      WgcCapture cap;
      std::string err;
      due_us = 0;
      set_mask(scr);
      if (!cap.StartMonitor(scr.monitor, scr.x - scr.mon_x, scr.y - scr.mon_y, scr.width, scr.height, push, &err)) {
        not_now(ScreenWords(scr) + ": " + err);
        continue;
      }
      last_why.clear();
      LogLine("%s: wgc: capturing the screen of %s, as VPX shows it, into a %dx%d box at %d fps (matched \"%s\")", who, ScreenWords(scr).c_str(), cfg.width,
              cfg.height, cfg.fps, matched.c_str());
      SetWindow(ScreenWords(scr));
      {
        std::lock_guard<std::mutex> l(mu_);
        matched_ = matched;
      }
      SetState("ok");
      std::string gone;
      int ticks = 0;
      while (live() && gone.empty()) {
        std::this_thread::sleep_for(std::chrono::milliseconds(100));
        if (cap.closed()) {
          gone = "its monitor is gone";
          break;
        }
        if (++ticks % 10) continue;
        // Once a second: the window may have moved, closed, or been left with nothing shown over it.
        ScreenRegion now;
        std::string now_matched;
        if (!FindNamedScreen(cfg.titles, &now, &now_matched)) gone = "closed";
        else if (!now.shown()) gone = "hidden, with nothing of its program shown over its place";
        else if (now.monitor != scr.monitor || now.hwnd != scr.hwnd) gone = "moved to another monitor or replaced";
        else if (now.x != scr.x || now.y != scr.y || now.width != scr.width || now.height != scr.height || now.shown_by != scr.shown_by ||
                 !SameCover(now, scr)) {
          set_mask(now);
          cap.SetCrop(now.x - now.mon_x, now.y - now.mon_y, now.width, now.height);
          LogLine("%s: wgc: now %s", who, ScreenWords(now).c_str());
          scr = now;
          SetWindow(ScreenWords(scr));
        }
      }
      cap.Stop();
      SetWindow("");
      if (!gone.empty() && live()) {
        LogLine("%s: wgc: the window is %s; looking again", who, gone.c_str());
        SetState("missing");
      }
    }
    return;
  }

  while (live()) {
    WgcWindow win;
    if (!FindWgcWindow(cfg.pid, cfg.title, &win)) {
      SetState("missing");
      wait(1000);
      continue;
    }
    due_us = 0;
    WgcCapture cap;
    std::string err;
    const bool started = cap.Start(win.hwnd, push, &err);
    if (!started) {
      if (err != last_err) {
        LogLine("%s: wgc: %s: %s", who, WindowWords(win).c_str(), err.c_str());
        last_err = err;
      }
      SetState("missing");
      wait(1000);
      continue;
    }
    last_err.clear();
    LogLine("%s: wgc: capturing %s into a %dx%d box at %d fps", who, WindowWords(win).c_str(), cfg.width, cfg.height, cfg.fps);
    SetWindow(WindowWords(win));
    SetState("ok");
    const char* gone = nullptr;
    while (live() && !gone) {
      std::this_thread::sleep_for(std::chrono::milliseconds(100));
      const HWND h = reinterpret_cast<HWND>(win.hwnd);
      RECT r{};
      if (cap.closed() || !IsWindow(h)) gone = "closed";
      else if (IsIconic(h)) gone = "minimised";
      else if (GetClientRect(h, &r) && (r.right - r.left < 1 || r.bottom - r.top < 1)) gone = "no size";
    }
    cap.Stop();
    SetWindow("");
    if (gone && live()) {
      LogLine("%s: wgc: the window is %s; looking again", who, gone);
      SetState("missing");
    }
  }
}

// ---------------------------------------------------------------- the command

bool ParseWgcSource(const Json& c, SourceConfig* cfg, std::string* err) {
  cfg->kind = SourceConfig::Kind::kWgc;
  cfg->pid = c.GetInt("pid", 0);
  cfg->title = c.GetString("title");
  cfg->width = c.GetInt("width", 1280);
  cfg->height = c.GetInt("height", 720);
  cfg->fps = c.GetInt("fps", 30);
  if (cfg->pid <= 0 && cfg->title.empty()) { *err = "source wgc: pid or title required"; return false; }
  if (cfg->width < 64 || cfg->height < 64 || cfg->fps < 1 || cfg->fps > 120) { *err = "source wgc: bad width / height / fps"; return false; }
  return true;
}

// ---------------------------------------------------------------- the selftest

namespace {
// `--wgc-selftest --screen "A,B"`: what a `pupsource` with those titles finds and sends.
int RunScreenSelftest(const std::string& names_csv, int seconds) {
  std::vector<std::string> names;
  size_t pos = 0;
  while (pos <= names_csv.size()) {
    size_t comma = names_csv.find(',', pos);
    if (comma == std::string::npos) comma = names_csv.size();
    if (comma > pos) names.push_back(names_csv.substr(pos, comma - pos));
    pos = comma + 1;
  }
  ScreenRegion scr;
  std::string matched;
  if (!FindNamedScreen(names, &scr, &matched)) {
    printf("wgc-selftest: no window named %s\n", names_csv.c_str());
    return 1;
  }
  printf("screen: matched \"%s\": %s; %s\n", matched.c_str(), ScreenWords(scr).c_str(),
         scr.shown() ? "it would be sent" : "hidden with nothing of its program shown over it: nothing would be sent");
  fflush(stdout);
  if (!scr.shown()) return 1;
  std::mutex mu;
  int last_w = 0, last_h = 0;
  uint32_t centre = 0, corner = 0;
  std::vector<uint8_t> copy, keep;
  WgcCapture cap;
  std::string err;
  if (!cap.StartMonitor(scr.monitor, scr.x - scr.mon_x, scr.y - scr.mon_y, scr.width, scr.height, [&](const uint8_t* bgra, int stride, int w, int h) {
        std::lock_guard<std::mutex> l(mu);
        if (!scr.covered_all) {  // as RunWgc sends it: what no window of the program covers, black
          if (w != last_w || h != last_h) keep.clear();
          copy.resize(static_cast<size_t>(w) * 4 * h);
          for (int y = 0; y < h; y++) memcpy(copy.data() + static_cast<size_t>(y) * w * 4, bgra + static_cast<size_t>(y) * stride, static_cast<size_t>(w) * 4);
          MaskUncovered(copy.data(), w * 4, w, h, scr.width, scr.height, scr.cover, &keep);
          bgra = copy.data();
          stride = w * 4;
        }
        last_w = w;
        last_h = h;
        auto rgb = [&](int x, int y) {
          const uint8_t* p = bgra + static_cast<size_t>(y) * stride + static_cast<size_t>(x) * 4;
          return (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[1]) << 8) | p[0];
        };
        centre = rgb(w / 2, h / 2);
        corner = rgb(w / 16, h / 16);
      }, &err)) {
    printf("wgc-selftest: skipped: no capture session (%s)\n", err.c_str());
    return 0;
  }
  int64_t prev = 0;
  for (int s = 1; s <= seconds; s++) {
    std::this_thread::sleep_for(std::chrono::seconds(1));
    const int64_t n = cap.frames();
    std::lock_guard<std::mutex> l(mu);
    printf("%d: %lld frames (%lld this second), %dx%d, centre rgb %u,%u,%u, corner rgb %u,%u,%u\n", s, static_cast<long long>(n), static_cast<long long>(n - prev),
           last_w, last_h, (centre >> 16) & 255, (centre >> 8) & 255, centre & 255, (corner >> 16) & 255, (corner >> 8) & 255, corner & 255);
    fflush(stdout);
    prev = n;
  }
  const int64_t frames = cap.frames();
  cap.Stop();
  printf("wgc-selftest: frames=%lld size=%dx%d centre_rgb=%u,%u,%u corner_rgb=%u,%u,%u screen=%s (%d s)\n", static_cast<long long>(frames), last_w, last_h,
         (centre >> 16) & 255, (centre >> 8) & 255, centre & 255, (corner >> 16) & 255, (corner >> 8) & 255, corner & 255, ScreenWords(scr).c_str(), seconds);
  fflush(stdout);
  return frames > 0 ? 0 : 1;
}
}  // namespace

int RunWgcSelftest(int pid, const std::string& title, int seconds, const std::string& names) {
  RoInit ro;
  std::string why;
  if (!WgcSupported(&why)) {
    printf("wgc-selftest: skipped: no capture session (%s)\n", why.c_str());
    return 0;
  }
  DpiAware();
  if (!names.empty()) return RunScreenSelftest(names, seconds);
  WgcWindow win;
  bool found;
  const bool named = pid > 0 || !title.empty();
  if (named) found = FindWgcWindow(pid, title, &win);
  else {
    found = FindWgcWindow(0, "Visual Pinball Player", &win);
    if (!found) {
      const HWND c = GetConsoleWindow();
      RECT r{};
      if (c && GetClientRect(c, &r) && r.right > r.left && r.bottom > r.top) {
        wchar_t buf[512];
        const int n = GetWindowTextW(c, buf, 512);
        win = WgcWindow{reinterpret_cast<uintptr_t>(c), static_cast<int>(GetCurrentProcessId()), Utf8FromWide(std::wstring(buf, n > 0 ? n : 0).c_str()), r.right - r.left, r.bottom - r.top};
        found = true;
      }
    }
  }
  if (!found) {
    if (named) {
      fprintf(stderr, "castcade-video: no visible window matches%s%s\n", pid > 0 ? (" pid " + std::to_string(pid)).c_str() : "", title.empty() ? "" : (" title \"" + title + "\"").c_str());
      return 1;
    }
    printf("wgc-selftest: skipped: no capture session (no window to capture)\n");
    return 0;
  }
  std::mutex mu;
  int last_w = 0, last_h = 0;
  WgcCapture cap;
  std::string err;
  const bool ok = cap.Start(win.hwnd, [&](const uint8_t*, int, int w, int h) {
    std::lock_guard<std::mutex> l(mu);
    last_w = w;
    last_h = h;
  }, &err);
  if (!ok) {
    printf("wgc-selftest: skipped: no capture session (%s: %s)\n", WindowWords(win).c_str(), err.c_str());
    return 0;
  }
  printf("capturing %s for %d s\n", WindowWords(win).c_str(), seconds);
  int64_t prev = 0;
  for (int s = 1; s <= seconds; s++) {
    std::this_thread::sleep_for(std::chrono::seconds(1));
    const int64_t n = cap.frames();
    int w, h;
    {
      std::lock_guard<std::mutex> l(mu);
      w = last_w;
      h = last_h;
    }
    printf("%d: %lld frames (%lld this second), %dx%d%s\n", s, static_cast<long long>(n), static_cast<long long>(n - prev), w, h, cap.closed() ? ", window closed" : "");
    fflush(stdout);
    prev = n;
    if (cap.closed()) break;
  }
  const int64_t frames = cap.frames();
  const double copy = cap.copy_map_us();
  cap.Stop();
  printf("wgc-selftest: frames=%lld size=%dx%d copy_map_us_avg=%.0f fps_avg=%.1f window=%s (%d s)\n", static_cast<long long>(frames), last_w, last_h, copy,
         static_cast<double>(frames) / seconds, WindowWords(win).c_str(), seconds);
  fflush(stdout);
  return frames > 0 ? 0 : 1;
}
