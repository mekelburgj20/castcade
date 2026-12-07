// castcade-audio: table sound for a Castcade match (D2.8, 2026-11-01; audio-helper/README.md). Architecture B runs one
// VPX per player, so each rig hears its own table even while another player is up. This process does the two things
// Electron cannot: it mutes this rig's VPX (and the table's side processes) in the Windows audio engine while another
// player is up, and it captures the VPX process tree's own sound (process loopback) while this rig is up, so the
// companion can send it to the others as a second WebRTC audio track. Nothing runs inside VPX (ADR 0001). D2.10
// (2026-11-05, 0.2.0): it also sets the session volume of the tree (`level`) while this rig is up, so the player's own
// table sits under the other players' voices, and puts it back (`unlevel`). D2.8.4 (2026-12-05, 0.3.0): the tap also
// captures the table's side processes (PinUP Player, the B2S backglass server), which COM starts outside VPX's tree,
// and mixes them into the same stream (src/mix.h says how); the wire format is unchanged. D2.8.6 (2026-12-07, 0.3.1):
// a mute or a volume left on a process that exited before it was taken back (Windows keeps both per program file, so
// the next VPX of that exe started muted) is taken back on the next process of that exe (src/leftover.h says how).
//
//   castcade-audio.exe [--state <file>] [--version] [-help]
//
// stdin: one text command per line: `mute <pid>`, `unmute <pid>`, `tap <pid>`, `untap`, `level <pid> <percent>`,
// `unlevel <pid>`, `quit`.
// stdout: text event lines (`ready`, `muted`, `unmuted`, `tap-on`, `tap-off`, `tap-unavailable`, `tap-error`,
// `leveled`, `unleveled`, `error`) and binary audio frames: "CAU1" + u32 LE byteLength + byteLength bytes of float32
// interleaved stereo at 48 kHz (10 ms = 3840 bytes). stderr: log lines. On stdin EOF, `quit`, a broken stdout or a
// fatal error every session this process muted is unmuted and every one it levelled is put back before it exits;
// `--state` records them on disk so a later run restores what a crash left.
// Exit codes: 0 normal, 2 COM / CoreAudio could not start, 64 bad arguments.
#include <windows.h>

#include <objbase.h>
#include <objidl.h>
#include <propidl.h>

#include <audioclient.h>
#include <audiopolicy.h>
#include <mmdeviceapi.h>
#include <tlhelp32.h>

#if defined(__has_include)
#if __has_include(<audioclientactivationparams.h>)
#include <audioclientactivationparams.h>
#define CASTCADE_HAVE_ACTIVATION_PARAMS 1
#endif
#endif

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cerrno>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <fstream>
#include <functional>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>

#include "leftover.h"
#include "mix.h"

#ifndef CASTCADE_AUDIO_VERSION
#define CASTCADE_AUDIO_VERSION "0.0.0-dev"
#endif

#ifndef CASTCADE_HAVE_ACTIVATION_PARAMS
// audioclientactivationparams.h (Windows SDK 10.0.20348+); spelled out for older SDKs and MinGW, layout identical.
typedef enum AUDIOCLIENT_ACTIVATION_TYPE {
  AUDIOCLIENT_ACTIVATION_TYPE_DEFAULT = 0,
  AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1
} AUDIOCLIENT_ACTIVATION_TYPE;
typedef enum PROCESS_LOOPBACK_MODE {
  PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0,
  PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE = 1
} PROCESS_LOOPBACK_MODE;
typedef struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
  DWORD TargetProcessId;
  PROCESS_LOOPBACK_MODE ProcessLoopbackMode;
} AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS;
typedef struct AUDIOCLIENT_ACTIVATION_PARAMS {
  AUDIOCLIENT_ACTIVATION_TYPE ActivationType;
  union {
    AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
  };
} AUDIOCLIENT_ACTIVATION_PARAMS;
#endif

namespace {

constexpr int kExitOk = 0;
constexpr int kExitAudio = 2;
constexpr int kExitBadArgs = 64;

// VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK (audioclientactivationparams.h).
constexpr wchar_t kProcessLoopbackDevice[] = L"VAD\\Process_Loopback";
// Process loopback arrived in Windows 10 2004 (build 19041).
constexpr DWORD kMinLoopbackBuild = 19041;
// Sessions appear lazily (VPX opens its DirectSound session at its first sound): a muted tree is looked at this often.
constexpr auto kRescan = std::chrono::seconds(2);
constexpr DWORD kRate = 48000;
constexpr WORD kChannels = 2;
// One frame on stdout: 10 ms.
constexpr size_t kFrameSamples = kRate / 100 * kChannels;
// The table's side processes: COM-launched by the table script, so not in VPX's process tree. Muted and levelled with
// it, and (D2.8.4) captured beside its tap. PinUpDisplay.exe is PinUP's display process where a setup runs one.
const wchar_t* const kSideProcesses[] = {L"PinUpPlayer.exe", L"PinUpDisplay.exe", L"B2SBackglassServerEXE.exe"};
// A side capture that fails to start is tried again at the next rescans, this many times per process, then left.
constexpr int kSideAttempts = 3;

// ---- small COM pointer ----
template <class T>
class Com {
 public:
  Com() = default;
  ~Com() { reset(); }
  Com(const Com&) = delete;
  Com& operator=(const Com&) = delete;
  Com(Com&& o) noexcept : p_(o.p_) { o.p_ = nullptr; }
  Com& operator=(Com&& o) noexcept {
    if (this != &o) {
      reset();
      p_ = o.p_;
      o.p_ = nullptr;
    }
    return *this;
  }
  void reset() {
    if (p_) p_->Release();
    p_ = nullptr;
  }
  T** put() {
    reset();
    return &p_;
  }
  void** putVoid() { return reinterpret_cast<void**>(put()); }
  T* get() const { return p_; }
  T* operator->() const { return p_; }
  explicit operator bool() const { return p_ != nullptr; }

 private:
  T* p_ = nullptr;
};

template <class U, class T>
Com<U> qi(T* from) {
  Com<U> out;
  if (from) from->QueryInterface(__uuidof(U), out.putVoid());
  return out;
}

std::string hex(HRESULT hr) {
  char buf[16];
  std::snprintf(buf, sizeof buf, "0x%08lx", static_cast<unsigned long>(hr));
  return buf;
}

std::string narrow(const std::wstring& w) {
  if (w.empty()) return {};
  const int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
  std::string s(static_cast<size_t>(n > 0 ? n : 0), '\0');
  if (n > 0) WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), s.data(), n, nullptr, nullptr);
  return s;
}

std::wstring widen(const std::string& s) {
  if (s.empty()) return {};
  const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
  std::wstring w(static_cast<size_t>(n > 0 ? n : 0), L'\0');
  if (n > 0) MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), w.data(), n);
  return w;
}

// ---- stdout (text events and frames) and stderr (log) ----
std::mutex g_outMu;
std::atomic<bool> g_outBroken{false};

void logLine(const std::string& s) {
  std::fprintf(stderr, "%s\n", s.c_str());
  std::fflush(stderr);
}

bool writeAll(const void* data, size_t len) {
  if (g_outBroken.load()) return false;
  HANDLE h = GetStdHandle(STD_OUTPUT_HANDLE);
  const char* p = static_cast<const char*>(data);
  while (len > 0) {
    DWORD wrote = 0;
    const DWORD chunk = static_cast<DWORD>(std::min<size_t>(len, 1u << 20));
    if (!WriteFile(h, p, chunk, &wrote, nullptr) || wrote == 0) {
      g_outBroken = true;
      return false;
    }
    p += wrote;
    len -= wrote;
  }
  return true;
}

void say(const std::string& line) {
  std::lock_guard<std::mutex> lk(g_outMu);
  const std::string s = line + "\n";
  writeAll(s.data(), s.size());
}

void sendFrame(const float* samples, size_t count) {
  const uint32_t bytes = static_cast<uint32_t>(count * sizeof(float));
  std::vector<unsigned char> buf(8 + bytes);
  std::memcpy(buf.data(), "CAU1", 4);
  for (int i = 0; i < 4; i++) buf[4 + static_cast<size_t>(i)] = static_cast<unsigned char>((bytes >> (8 * i)) & 0xff);
  std::memcpy(buf.data() + 8, samples, bytes);
  std::lock_guard<std::mutex> lk(g_outMu);
  writeAll(buf.data(), buf.size());
}

// ---- the command queue (stdin reader and console handler → worker) ----
std::mutex g_qMu;
std::condition_variable g_qCv;
std::deque<std::string> g_queue;
HANDLE g_cleanedUp = nullptr;

void enqueue(const std::string& cmd) {
  {
    std::lock_guard<std::mutex> lk(g_qMu);
    g_queue.push_back(cmd);
  }
  g_qCv.notify_one();
}

BOOL WINAPI onConsoleEvent(DWORD) {
  // Window close, logoff, shutdown: unmute before Windows ends the process (it waits a few seconds for us).
  enqueue("quit");
  if (g_cleanedUp) WaitForSingleObject(g_cleanedUp, 3000);
  return TRUE;
}

DWORD windowsBuild() {
  using RtlGetVersionFn = LONG(WINAPI*)(PRTL_OSVERSIONINFOW);
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (!ntdll) return 0;
  auto fn = reinterpret_cast<RtlGetVersionFn>(reinterpret_cast<void*>(GetProcAddress(ntdll, "RtlGetVersion")));
  if (!fn) return 0;
  RTL_OSVERSIONINFOW v{};
  v.dwOSVersionInfoSize = sizeof v;
  if (fn(&v) != 0) return 0;
  return v.dwBuildNumber;
}

// ---- processes ----
bool sameName(const wchar_t* a, const wchar_t* b) { return CompareStringOrdinal(a, -1, b, -1, TRUE) == CSTR_EQUAL; }

bool isSideName(const wchar_t* name) {
  for (const wchar_t* side : kSideProcesses)
    if (sameName(name, side)) return true;
  return false;
}

struct Proc {
  DWORD pid = 0;
  DWORD parent = 0;
  std::wstring name;
};

std::vector<Proc> snapshotProcesses() {
  std::vector<Proc> out;
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return out;
  PROCESSENTRY32W e{};
  e.dwSize = sizeof e;
  for (BOOL ok = Process32FirstW(snap, &e); ok; ok = Process32NextW(snap, &e)) out.push_back({e.th32ProcessID, e.th32ParentProcessID, e.szExeFile});
  CloseHandle(snap);
  return out;
}

// The exe name of `pid` in the snapshot, for the log ("pid N" when it is gone).
std::string nameOf(const std::vector<Proc>& procs, DWORD pid) {
  for (const Proc& p : procs)
    if (p.pid == pid) return narrow(p.name);
  return "pid " + std::to_string(pid);
}

// The pid and its descendants; `withSides`: plus the side processes (by name).
std::set<DWORD> treeOf(const std::vector<Proc>& procs, DWORD root, bool withSides) {
  std::set<DWORD> out{root};
  std::multimap<DWORD, DWORD> children;
  for (const Proc& p : procs) {
    if (p.pid != p.parent) children.emplace(p.parent, p.pid);
    if (withSides && isSideName(p.name.c_str())) out.insert(p.pid);
  }
  std::vector<DWORD> todo{root};
  while (!todo.empty()) {
    const DWORD p = todo.back();
    todo.pop_back();
    auto range = children.equal_range(p);
    for (auto it = range.first; it != range.second; ++it)
      if (out.insert(it->second).second) todo.push_back(it->second);
  }
  return out;
}

// The pid, its descendants, and the side processes (by name): what a mute or a level covers.
std::set<DWORD> processTree(DWORD root) { return treeOf(snapshotProcesses(), root, true); }

// D2.8.6: the program file of an open process, in lower case (the leftovers' key); "" when it cannot be read.
std::string imagePathOf(HANDLE h) {
  std::wstring buf(32768, L'\0');
  DWORD n = static_cast<DWORD>(buf.size());
  if (!QueryFullProcessImageNameW(h, 0, buf.data(), &n) || n == 0) return {};
  buf.resize(n);
  CharLowerBuffW(buf.data(), n);
  return narrow(buf);
}

// D2.8.6: the program file `pid` runs, in lower case; "" when it has exited or cannot be opened.
std::string exePathOf(DWORD pid) {
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return {};
  DWORD code = 0;
  std::string out;
  if (GetExitCodeProcess(h, &code) && code == STILL_ACTIVE) out = imagePathOf(h);
  CloseHandle(h);
  return out;
}

// D2.8.6: false only when Windows says `pid` no longer runs `exe` (no such process, it has exited, or the pid now runs
// another program). A process this one may not open (an elevated VPX, A6.2) counts as running.
bool stillRuns(DWORD pid, const std::string& exe) {
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return GetLastError() != ERROR_INVALID_PARAMETER;
  DWORD code = 0;
  bool runs = !(GetExitCodeProcess(h, &code) && code != STILL_ACTIVE);
  if (runs && !exe.empty()) {
    const std::string now = imagePathOf(h);
    if (!now.empty() && now != exe) runs = false;
  }
  CloseHandle(h);
  return runs;
}

// "vpinballx_gl64_castcade.exe" of a lower-case path, for the log.
std::string baseName(const std::string& path) {
  const size_t slash = path.find_last_of("\\/");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

// D2.8.4: the side processes the tap of `root` needs a capture of its own for (pid → exe name): every one by name,
// except one already inside root's tree (root's own tap carries it) or under another side process (that one's
// capture carries it, process loopback taking the target's tree too).
std::map<DWORD, std::wstring> sideTargets(const std::vector<Proc>& procs, DWORD root) {
  const std::set<DWORD> rootTree = treeOf(procs, root, false);
  std::map<DWORD, DWORD> parentOf;
  std::map<DWORD, std::wstring> sides;
  for (const Proc& p : procs) {
    parentOf[p.pid] = p.parent;
    if (isSideName(p.name.c_str()) && !rootTree.count(p.pid)) sides.emplace(p.pid, p.name);
  }
  std::map<DWORD, std::wstring> out;
  for (const auto& kv : sides) {
    bool under = false;
    DWORD at = kv.first;
    for (int depth = 0; depth < 64 && !under; depth++) {  // bounded: a recycled parent pid can make a loop
      const auto up = parentOf.find(at);
      if (up == parentOf.end() || up->second == at || up->second == 0) break;
      at = up->second;
      if (sides.count(at)) under = true;
    }
    if (!under) out.emplace(kv.first, kv.second);
  }
  return out;
}

// ---- sessions ----
struct SessionRef {
  std::wstring id;  // IAudioSessionControl2::GetSessionInstanceIdentifier: unique per endpoint and session
  DWORD pid = 0;
  Com<ISimpleAudioVolume> volume;
};

// Every session on every active render endpoint (a headset and speakers may both be present).
std::vector<SessionRef> allSessions(IMMDeviceEnumerator* devices) {
  std::vector<SessionRef> out;
  Com<IMMDeviceCollection> list;
  if (FAILED(devices->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, list.put()))) return out;
  UINT n = 0;
  list->GetCount(&n);
  for (UINT i = 0; i < n; i++) {
    Com<IMMDevice> dev;
    if (FAILED(list->Item(i, dev.put()))) continue;
    Com<IAudioSessionManager2> mgr;
    if (FAILED(dev->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr, mgr.putVoid()))) continue;
    Com<IAudioSessionEnumerator> sessions;
    if (FAILED(mgr->GetSessionEnumerator(sessions.put()))) continue;
    int count = 0;
    sessions->GetCount(&count);
    for (int j = 0; j < count; j++) {
      Com<IAudioSessionControl> ctl;
      if (FAILED(sessions->GetSession(j, ctl.put()))) continue;
      Com<IAudioSessionControl2> ctl2 = qi<IAudioSessionControl2>(ctl.get());
      if (!ctl2) continue;
      DWORD pid = 0;
      // S_OK only: AUDCLNT_S_NO_SINGLE_PROCESS is a cross-process (system) session.
      if (ctl2->GetProcessId(&pid) != S_OK) continue;
      LPWSTR raw = nullptr;
      if (FAILED(ctl2->GetSessionInstanceIdentifier(&raw)) || !raw) continue;
      SessionRef s;
      s.id = raw;
      CoTaskMemFree(raw);
      s.pid = pid;
      s.volume = qi<ISimpleAudioVolume>(ctl.get());
      if (s.volume) out.push_back(std::move(s));
    }
  }
  return out;
}

// ---- process loopback ----
using ActivateAudioInterfaceAsyncFn = HRESULT(WINAPI*)(LPCWSTR, REFIID, PROPVARIANT*, IActivateAudioInterfaceCompletionHandler*,
                                                       IActivateAudioInterfaceAsyncOperation**);

class ActivateHandler final : public IActivateAudioInterfaceCompletionHandler, public IAgileObject {
 public:
  ActivateHandler() : done_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}
  ActivateHandler(const ActivateHandler&) = delete;
  ActivateHandler& operator=(const ActivateHandler&) = delete;
  HANDLE done() const { return done_; }

  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == __uuidof(IUnknown) || riid == __uuidof(IActivateAudioInterfaceCompletionHandler)) {
      *ppv = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
    } else if (riid == __uuidof(IAgileObject)) {
      *ppv = static_cast<IAgileObject*>(this);
    } else {
      *ppv = nullptr;
      return E_NOINTERFACE;
    }
    AddRef();
    return S_OK;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return static_cast<ULONG>(InterlockedIncrement(&ref_)); }
  STDMETHODIMP_(ULONG) Release() override {
    const LONG r = InterlockedDecrement(&ref_);
    if (r == 0) delete this;
    return static_cast<ULONG>(r);
  }
  STDMETHODIMP ActivateCompleted(IActivateAudioInterfaceAsyncOperation*) override {
    SetEvent(done_);
    return S_OK;
  }

 private:
  ~ActivateHandler() {
    if (done_) CloseHandle(done_);
  }
  LONG ref_ = 1;
  HANDLE done_;
};

// One process-loopback capture of a process tree. Its thread converts each packet to float32 stereo 48 kHz and hands
// it to the sink: the VPX tap's sink frames it for stdout, a side capture's sink fills its jitter buffer (D2.8.4).
class Capture {
 public:
  using Sink = std::function<void(const float* samples, size_t count)>;
  Capture(ActivateAudioInterfaceAsyncFn activate, Sink sink) : activate_(activate), sink_(std::move(sink)) {}
  ~Capture() { stop(); }
  Capture(const Capture&) = delete;
  Capture& operator=(const Capture&) = delete;

  bool running() const { return thread_.joinable(); }
  DWORD pid() const { return pid_; }

  // Starts capturing the tree of `pid`; on failure returns false with `why` set (and nothing running).
  bool start(DWORD pid, std::string& why) {
    stop();
    Com<IAudioClient> client;
    if (!activateFor(pid, client, why)) return false;
    // float32 stereo 48 kHz first; a client that refuses it gets 16-bit PCM, converted here.
    WAVEFORMATEX fmt{};
    fmt.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
    fmt.nChannels = kChannels;
    fmt.nSamplesPerSec = kRate;
    fmt.wBitsPerSample = 32;
    fmt.nBlockAlign = static_cast<WORD>(fmt.nChannels * fmt.wBitsPerSample / 8);
    fmt.nAvgBytesPerSec = fmt.nSamplesPerSec * fmt.nBlockAlign;
    const DWORD flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
                        AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    const REFERENCE_TIME buffer = 200000;  // 20 ms
    HRESULT hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, buffer, 0, &fmt, nullptr);
    pcm16_ = false;
    if (FAILED(hr)) {
      logLine("audio: float capture of pid " + std::to_string(pid) + " refused (" + hex(hr) + "); trying 16-bit PCM");
      client.reset();
      if (!activateFor(pid, client, why)) return false;
      fmt.wFormatTag = WAVE_FORMAT_PCM;
      fmt.wBitsPerSample = 16;
      fmt.nBlockAlign = static_cast<WORD>(fmt.nChannels * fmt.wBitsPerSample / 8);
      fmt.nAvgBytesPerSec = fmt.nSamplesPerSec * fmt.nBlockAlign;
      hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, buffer, 0, &fmt, nullptr);
      if (FAILED(hr)) {
        why = "initialize_failed:" + hex(hr);
        return false;
      }
      pcm16_ = true;
    }
    HANDLE ev = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    if (!ev) {
      why = "no_event";
      return false;
    }
    hr = client->SetEventHandle(ev);
    Com<IAudioCaptureClient> capture;
    if (SUCCEEDED(hr)) hr = client->GetService(__uuidof(IAudioCaptureClient), capture.putVoid());
    if (SUCCEEDED(hr)) hr = client->Start();
    if (FAILED(hr)) {
      CloseHandle(ev);
      why = "start_failed:" + hex(hr);
      return false;
    }
    client_ = std::move(client);
    capture_ = std::move(capture);
    event_ = ev;
    pid_ = pid;
    stop_ = false;
    frames_ = 0;
    audibleFrames_ = 0;
    peak_ = 0.0f;
    thread_ = std::thread([this] { loop(); });
    return true;
  }

  void stop() {
    if (thread_.joinable()) {
      stop_ = true;
      if (event_) SetEvent(event_);
      thread_.join();
    }
    if (client_) client_->Stop();
    capture_.reset();
    client_.reset();
    if (event_) CloseHandle(event_);
    event_ = nullptr;
    pid_ = 0;
  }

  // What the last capture carried, read after stop(): how long, how much of it with sound, its loudest sample. A
  // capture that ran for minutes with no second of sound is a silent process, or one muted in Windows' mixer.
  std::string summary() const {
    char buf[96];
    std::snprintf(buf, sizeof buf, "%.1f s captured, %.1f s with sound, peak %.3f", static_cast<double>(frames_) / kRate,
                  static_cast<double>(audibleFrames_) / kRate, static_cast<double>(peak_));
    return buf;
  }

  // The capture thread ended on its own (an error); `failure` says why.
  bool failed(std::string& failure) {
    std::lock_guard<std::mutex> lk(failMu_);
    if (failure_.empty()) return false;
    failure = failure_;
    failure_.clear();
    return true;
  }

 private:
  bool activateFor(DWORD pid, Com<IAudioClient>& client, std::string& why) {
    AUDIOCLIENT_ACTIVATION_PARAMS params{};
    params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    params.ProcessLoopbackParams.TargetProcessId = pid;
    params.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
    PROPVARIANT pv{};
    pv.vt = VT_BLOB;
    pv.blob.cbSize = sizeof params;
    pv.blob.pBlobData = reinterpret_cast<BYTE*>(&params);
    auto* handler = new ActivateHandler();
    Com<IActivateAudioInterfaceAsyncOperation> op;
    HRESULT hr = activate_(kProcessLoopbackDevice, __uuidof(IAudioClient), &pv, handler, op.put());
    if (FAILED(hr)) {
      handler->Release();
      why = "activate_failed:" + hex(hr);
      return false;
    }
    const DWORD waited = WaitForSingleObject(handler->done(), 5000);
    handler->Release();
    if (waited != WAIT_OBJECT_0) {
      why = "activate_timeout";
      return false;
    }
    HRESULT result = E_FAIL;
    Com<IUnknown> unk;
    hr = op->GetActivateResult(&result, unk.put());
    if (FAILED(hr) || FAILED(result) || !unk) {
      why = "activate_failed:" + hex(FAILED(hr) ? hr : result);
      return false;
    }
    client = qi<IAudioClient>(unk.get());
    if (!client) {
      why = "no_audio_client";
      return false;
    }
    return true;
  }

  void loop() {
    const HRESULT co = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    std::vector<float> packetBuf;
    packetBuf.reserve(kFrameSamples * 4);
    std::string failure;
    while (!stop_.load()) {
      WaitForSingleObject(event_, 50);
      if (stop_.load()) break;
      for (;;) {
        UINT32 packet = 0;
        HRESULT hr = capture_->GetNextPacketSize(&packet);
        if (FAILED(hr)) {
          failure = "capture_failed:" + hex(hr);
          break;
        }
        if (packet == 0) break;
        BYTE* data = nullptr;
        UINT32 frames = 0;
        DWORD flags = 0;
        hr = capture_->GetBuffer(&data, &frames, &flags, nullptr, nullptr);
        if (FAILED(hr)) {
          failure = "capture_failed:" + hex(hr);
          break;
        }
        const size_t samples = static_cast<size_t>(frames) * kChannels;
        packetBuf.clear();
        if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) || !data) {
          packetBuf.insert(packetBuf.end(), samples, 0.0f);
        } else if (pcm16_) {
          const int16_t* s = reinterpret_cast<const int16_t*>(data);
          for (size_t i = 0; i < samples; i++) packetBuf.push_back(static_cast<float>(s[i]) / 32768.0f);
        } else {
          const float* f = reinterpret_cast<const float*>(data);
          packetBuf.insert(packetBuf.end(), f, f + samples);
        }
        capture_->ReleaseBuffer(frames);
        float peak = 0.0f;
        for (float v : packetBuf) peak = std::max(peak, std::fabs(v));
        frames_ += frames;
        if (peak > 1.0f / 32768.0f) audibleFrames_ += frames;
        peak_ = std::max(peak_, peak);
        sink_(packetBuf.data(), packetBuf.size());
      }
      if (!failure.empty()) break;
      if (g_outBroken.load()) break;
    }
    if (!failure.empty()) {
      std::lock_guard<std::mutex> lk(failMu_);
      failure_ = failure;
    }
    if (SUCCEEDED(co)) CoUninitialize();
  }

  ActivateAudioInterfaceAsyncFn activate_;
  Sink sink_;
  Com<IAudioClient> client_;
  Com<IAudioCaptureClient> capture_;
  HANDLE event_ = nullptr;
  DWORD pid_ = 0;
  bool pcm16_ = false;
  std::atomic<bool> stop_{false};
  std::thread thread_;
  std::mutex failMu_;
  std::string failure_;
  // Written by the capture thread only, read by summary() after stop() has joined it.
  uint64_t frames_ = 0;
  uint64_t audibleFrames_ = 0;
  float peak_ = 0.0f;
};

// D2.8.4: the side captures' jitter buffers, filled by their capture threads and drained by the VPX tap's thread
// (src/mix.h: the approach). Empty, mix() changes nothing, so the stream is what the VPX tap alone gives.
class SideMix {
 public:
  void add(DWORD pid) {
    std::lock_guard<std::mutex> lk(mu_);
    sources_[pid] = std::make_unique<castcade_audio::JitterBuffer>();
  }

  // Forgets the source; `report` gets its jitter counts (left as it was when the source was not there).
  void remove(DWORD pid, std::string& report) {
    std::lock_guard<std::mutex> lk(mu_);
    const auto it = sources_.find(pid);
    if (it == sources_.end()) return;
    report = std::to_string(it->second->underruns()) + " underrun(s), " +
             std::to_string(it->second->dropped() / kChannels * 1000 / kRate) + " ms dropped as late";
    sources_.erase(it);
  }

  void push(DWORD pid, const float* samples, size_t count) {
    std::lock_guard<std::mutex> lk(mu_);
    const auto it = sources_.find(pid);
    if (it != sources_.end()) it->second->push(samples, count);
  }

  bool mix(float* frame, size_t count) {
    std::lock_guard<std::mutex> lk(mu_);
    if (sources_.empty()) return false;
    ptrs_.clear();
    for (auto& kv : sources_) ptrs_.push_back(kv.second.get());
    return castcade_audio::mixFrame(frame, count, ptrs_, scratch_);
  }

 private:
  std::mutex mu_;
  std::map<DWORD, std::unique_ptr<castcade_audio::JitterBuffer>> sources_;
  std::vector<castcade_audio::JitterBuffer*> ptrs_;
  std::vector<float> scratch_;
};

// ---- the worker: mutes, rescans, taps ----
class Engine {
 public:
  Engine(IMMDeviceEnumerator* devices, std::string stateFile, ActivateAudioInterfaceAsyncFn activate, std::string tapUnavailable)
      : devices_(devices),
        stateFile_(std::move(stateFile)),
        activate_(activate),
        tapUnavailable_(std::move(tapUnavailable)),
        tap_(activate, [this](const float* s, size_t n) { onTapSamples(s, n); }) {}

  // A crash of an earlier run left sessions muted or levelled: the state file names them (saveState's format).
  void recover() {
    if (stateFile_.empty()) return;
    std::set<std::wstring> ids;
    std::map<std::wstring, float> levels;
    {
      std::ifstream in(stateFile_, std::ios::binary);
      std::string line;
      while (std::getline(in, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty()) continue;
        if (leftovers_.parse(line)) continue;  // D2.8.6
        if (line.rfind("level ", 0) == 0) {
          // `level <previous volume> <session id>` (the id may hold spaces, so it comes last).
          const size_t sp = line.find(' ', 6);
          if (sp == std::string::npos) continue;
          const float previous = static_cast<float>(std::atof(line.substr(6, sp - 6).c_str()));
          const std::string id = line.substr(sp + 1);
          if (!id.empty() && previous >= 0.0f && previous <= 1.0f) levels.emplace(widen(id), previous);
          continue;
        }
        ids.insert(widen(line));
      }
    }
    if (ids.empty() && levels.empty()) {
      if (!leftovers_.empty()) {
        logLine("audio: " + std::to_string(leftovers_.size()) + " program(s) an earlier run left muted or levelled after they exited: taken back on their next process");
        repairLeftovers();
      }
      return;
    }
    int restored = 0;
    int releveled = 0;
    for (SessionRef& s : allSessions(devices_)) {
      if (ids.count(s.id)) {
        BOOL m = FALSE;
        if (SUCCEEDED(s.volume->GetMute(&m)) && m && SUCCEEDED(s.volume->SetMute(FALSE, nullptr))) restored++;
      }
      const auto lv = levels.find(s.id);
      if (lv != levels.end() && SUCCEEDED(s.volume->SetMasterVolume(lv->second, nullptr))) releveled++;
    }
    logLine("audio: unmuted " + std::to_string(restored) + " session(s) an earlier run left muted (" + std::to_string(ids.size()) +
            " recorded); put back the volume of " + std::to_string(releveled) + " (" + std::to_string(levels.size()) + " recorded)");
    // D2.8.6: what those sessions' processes left if they exited meanwhile (a living one, just restored above, binds
    // its leftover with nothing to do).
    repairLeftovers();
    saveState();
  }

  // `<pid>` as the commands carry it: decimal, non-zero, fits a DWORD.
  static bool parsePid(const std::string& arg, DWORD& pid) {
    char* end = nullptr;
    errno = 0;
    const unsigned long long v = std::strtoull(arg.c_str(), &end, 10);
    if (arg.empty() || arg[0] < '0' || arg[0] > '9' || !end || *end != '\0' || errno == ERANGE || v == 0 || v > 0xffffffffULL) return false;
    pid = static_cast<DWORD>(v);
    return true;
  }

  // One command line; false on quit.
  bool handle(const std::string& line) {
    std::string cmd = line;
    std::string arg;
    const size_t sp = line.find(' ');
    if (sp != std::string::npos) {
      cmd = line.substr(0, sp);
      arg = line.substr(sp + 1);
    }
    if (cmd == "quit") return false;
    if (cmd == "untap") {
      untap();
      return true;
    }
    if (cmd == "mute" || cmd == "unmute" || cmd == "tap" || cmd == "unlevel") {
      DWORD pid = 0;
      if (!parsePid(arg, pid)) {
        say("error bad_pid " + cmd);
        return true;
      }
      if (cmd == "mute") mute(pid);
      else if (cmd == "unmute") unmute(pid);
      else if (cmd == "unlevel") unlevel(pid);
      else tap(pid);
      return true;
    }
    if (cmd == "level") {
      // `level <pid> <percent>`, the percent 10–100.
      std::string pidText = arg;
      std::string pctText;
      const size_t sp2 = arg.find(' ');
      if (sp2 != std::string::npos) {
        pidText = arg.substr(0, sp2);
        pctText = arg.substr(sp2 + 1);
      }
      DWORD pid = 0;
      if (!parsePid(pidText, pid)) {
        say("error bad_pid " + cmd);
        return true;
      }
      char* end = nullptr;
      errno = 0;
      const long pct = std::strtol(pctText.c_str(), &end, 10);
      if (pctText.empty() || pctText[0] < '0' || pctText[0] > '9' || !end || *end != '\0' || errno == ERANGE || pct < 10 || pct > 100) {
        say("error bad_percent " + cmd);
        return true;
      }
      level(pid, static_cast<float>(pct) / 100.0f);
      return true;
    }
    if (!cmd.empty()) say("error unknown_command " + cmd);
    return true;
  }

  void rescan() {
    collectDead();
    repairLeftovers();
    for (DWORD pid : std::vector<DWORD>(targets_.begin(), targets_.end())) scanTarget(pid, false);
    for (DWORD pid : levelPids()) scanLevel(pid, false);
    std::string failure;
    if (tap_.failed(failure)) {
      logLine("audio: tap of pid " + std::to_string(tap_.pid()) + " stopped: " + failure);
      endTap();
      say("tap-error " + failure);
    }
    scanSides();
  }

  void shutdown() {
    untap();
    for (DWORD pid : std::vector<DWORD>(targets_.begin(), targets_.end())) unmute(pid);
    for (DWORD pid : levelPids()) unlevel(pid);
    // Sessions recorded under no target any more (none, normally).
    for (auto& kv : muted_) kv.second.volume->SetMute(FALSE, nullptr);
    muted_.clear();
    for (auto& kv : leveled_) restoreLevel(kv.second);
    leveled_.clear();
    saveState();  // D2.8.6: the leftovers stay in the state file for the next run
  }

 private:
  struct Muted {
    DWORD target = 0;
    DWORD pid = 0;
    std::string exe;  // D2.8.6: the session's program file, lower case ("" when it could not be read)
    Com<ISimpleAudioVolume> volume;
  };
  // D2.10: a session whose volume this helper set; `previous` is what it had, `set` what we gave it last.
  struct Leveled {
    DWORD target = 0;
    DWORD pid = 0;
    float previous = 1.0f;
    float set = 1.0f;
    std::string exe;  // D2.8.6, as Muted's
    Com<ISimpleAudioVolume> volume;
  };
  // D2.8.4: a side process's own capture (exe name for the log).
  struct Side {
    std::string name;
    std::unique_ptr<Capture> capture;
  };

  size_t countFor(DWORD target) const {
    return static_cast<size_t>(std::count_if(muted_.begin(), muted_.end(), [target](const auto& kv) { return kv.second.target == target; }));
  }

  size_t countLeveled(DWORD target) const {
    return static_cast<size_t>(std::count_if(leveled_.begin(), leveled_.end(), [target](const auto& kv) { return kv.second.target == target; }));
  }

  std::vector<DWORD> levelPids() const {
    std::vector<DWORD> out;
    for (const auto& kv : levelTargets_) out.push_back(kv.first);
    return out;
  }

  static bool sameLevel(float a, float b) { return std::fabs(a - b) < 0.005f; }

  // Back to the volume it had, unless the player moved it meanwhile (then it is theirs, as with a mute).
  static void restoreLevel(Leveled& l) {
    float now = 0.0f;
    if (SUCCEEDED(l.volume->GetMasterVolume(&now)) && sameLevel(now, l.set)) l.volume->SetMasterVolume(l.previous, nullptr);
  }

  void level(DWORD pid, float gain) {
    collectDead();
    repairLeftovers();
    const bool fresh = levelTargets_.insert_or_assign(pid, gain).second;
    scanLevel(pid, true);
    if (fresh) {
      logLine("audio: setting pid " + std::to_string(pid) + " and its children to " + std::to_string(static_cast<int>(gain * 100.0f + 0.5f)) +
              " % of their volume; rescanning every 2 s");
    }
  }

  // Sets every not-yet-recorded session of the tree to the target's gain (remembering what it had), and follows a
  // changed gain on the sessions already recorded. `always`: report even when nothing changed.
  void scanLevel(DWORD target, bool always) {
    const auto it = levelTargets_.find(target);
    if (it == levelTargets_.end()) return;
    const float gain = it->second;
    const std::set<DWORD> tree = processTree(target);
    size_t changed = 0;
    for (auto& kv : leveled_) {
      Leveled& l = kv.second;
      if (l.target != target || sameLevel(l.set, gain)) continue;
      if (SUCCEEDED(l.volume->SetMasterVolume(gain, nullptr))) {
        l.set = gain;
        changed++;
      }
    }
    for (SessionRef& s : allSessions(devices_)) {
      if (!tree.count(s.pid) || leveled_.count(s.id)) continue;
      float previous = 1.0f;
      if (FAILED(s.volume->GetMasterVolume(&previous))) continue;
      if (FAILED(s.volume->SetMasterVolume(gain, nullptr))) continue;
      Leveled l;
      l.target = target;
      l.pid = s.pid;
      l.previous = previous;
      l.set = gain;
      l.exe = exePathOf(s.pid);
      l.volume = std::move(s.volume);
      leveled_.emplace(s.id, std::move(l));
      changed++;
    }
    if (changed > 0) saveState();
    if (changed > 0 || always) say("leveled " + std::to_string(target) + " " + std::to_string(countLeveled(target)));
  }

  void unlevel(DWORD target) {
    levelTargets_.erase(target);
    size_t n = 0;
    for (auto it = leveled_.begin(); it != leveled_.end();) {
      if (it->second.target != target) {
        ++it;
        continue;
      }
      if (stillRuns(it->second.pid, it->second.exe)) restoreLevel(it->second);
      else leftLevel(it->second);
      it = leveled_.erase(it);
      n++;
    }
    saveState();
    say("unleveled " + std::to_string(target) + " " + std::to_string(n));
  }

  void mute(DWORD pid) {
    collectDead();
    repairLeftovers();
    const bool fresh = targets_.insert(pid).second;
    scanTarget(pid, true);
    if (fresh) logLine("audio: muting pid " + std::to_string(pid) + " and its children, PinUP and B2S; rescanning every 2 s");
  }

  // Mutes every not-yet-recorded, not-already-muted session of the tree. `always`: report even when nothing changed.
  // D2.8.4: one log line per session muted, naming its process, and one per session skipped as already muted (once
  // per mute of the target), so a silent PinUP can be told from a silent VPX in the log.
  void scanTarget(DWORD target, bool always) {
    const std::vector<Proc> procs = snapshotProcesses();
    const std::set<DWORD> tree = treeOf(procs, target, true);
    size_t added = 0;
    for (SessionRef& s : allSessions(devices_)) {
      if (!tree.count(s.pid) || muted_.count(s.id)) continue;
      BOOL already = FALSE;
      if (FAILED(s.volume->GetMute(&already))) continue;
      if (already) {
        // The player muted it themselves: never ours to unmute.
        if (skipLogged_.insert(s.id).second)
          logLine("audio: a session of " + nameOf(procs, s.pid) + " (pid " + std::to_string(s.pid) +
                  ") is already muted in Windows' mixer: left alone as the player's choice (it is silent here, and in the tap)");
        continue;
      }
      if (FAILED(s.volume->SetMute(TRUE, nullptr))) continue;
      logLine("audio: muted a session of " + nameOf(procs, s.pid) + " (pid " + std::to_string(s.pid) + ") for pid " + std::to_string(target));
      Muted m;
      m.target = target;
      m.pid = s.pid;
      m.exe = exePathOf(s.pid);
      m.volume = std::move(s.volume);
      muted_.emplace(s.id, std::move(m));
      added++;
    }
    if (added > 0) saveState();
    if (added > 0 || always) say("muted " + std::to_string(target) + " " + std::to_string(countFor(target)));
  }

  void unmute(DWORD target) {
    targets_.erase(target);
    if (targets_.empty()) skipLogged_.clear();
    size_t n = 0;
    for (auto it = muted_.begin(); it != muted_.end();) {
      if (it->second.target != target) {
        ++it;
        continue;
      }
      BOOL m = FALSE;
      // Still muted (by us): unmute. Unmuted meanwhile (the player): leave it. D2.8.6: its process has exited, so the
      // unmute would not reach what Windows keeps for the program: a leftover, taken back on its next process.
      if (!stillRuns(it->second.pid, it->second.exe)) leftMute(it->second);
      else if (SUCCEEDED(it->second.volume->GetMute(&m)) && m) it->second.volume->SetMute(FALSE, nullptr);
      it = muted_.erase(it);
      n++;
    }
    saveState();
    say("unmuted " + std::to_string(target) + " " + std::to_string(n));
  }

  void tap(DWORD pid) {
    if (!tapUnavailable_.empty()) {
      say("tap-unavailable " + tapUnavailable_);
      return;
    }
    if (tap_.running() && tap_.pid() == pid) {
      say("tap-on " + std::to_string(pid));
      return;
    }
    endTap();
    pending_.clear();
    std::string why;
    if (tap_.start(pid, why)) {
      const std::vector<Proc> procs = snapshotProcesses();
      logLine("audio: tapping " + nameOf(procs, pid) + " (pid " + std::to_string(pid) + "; process loopback, its tree; " +
              sessionNote(treeOf(procs, pid, false)) + ")");
      say("tap-on " + std::to_string(pid));
      scanSides();
    } else {
      logLine("audio: could not tap pid " + std::to_string(pid) + ": " + why);
      say("tap-error " + why);
    }
  }

  void untap() {
    if (endTap()) say("tap-off");
  }

  // Stops the side captures, then the tap, and logs what each carried. False when no tap ran.
  bool endTap() {
    for (auto it = sides_.begin(); it != sides_.end();) it = stopSide(it, "the tap ended");
    sideAttempts_.clear();
    if (!tap_.running()) return false;
    const DWORD pid = tap_.pid();
    tap_.stop();
    logLine("audio: tap of pid " + std::to_string(pid) + " ended: " + tap_.summary());
    return true;
  }

  // The VPX tap's thread: every packet it reads. 10 ms frames go out as they fill, each mixed with the side buffers
  // first (SideMix: with no side capture the frame goes out untouched, as before 0.3.0).
  void onTapSamples(const float* samples, size_t count) {
    pending_.insert(pending_.end(), samples, samples + count);
    size_t at = 0;
    while (pending_.size() - at >= kFrameSamples) {
      mix_.mix(pending_.data() + at, kFrameSamples);
      sendFrame(pending_.data() + at, kFrameSamples);
      at += kFrameSamples;
    }
    pending_.erase(pending_.begin(), pending_.begin() + static_cast<std::ptrdiff_t>(at));
  }

  // D2.8.4: while the VPX tap runs, every side process outside its tree (sideTargets) gets a capture of its own, mixed
  // in. Run at the tap's start and at every rescan: a side process that starts later is added, one that exited or
  // whose capture failed is dropped. A side capture never touches the VPX tap: its failure is logged and that process
  // tried again at the next rescans, kSideAttempts times in all.
  void scanSides() {
    if (!tap_.running()) return;
    for (auto it = sides_.begin(); it != sides_.end();) {
      std::string failure;
      if (!it->second.capture->failed(failure)) {
        ++it;
        continue;
      }
      sideAttempts_[it->first]++;  // a capture that keeps failing is given up like one that never starts
      it = stopSide(it, "stopped: " + failure);
    }
    const std::vector<Proc> procs = snapshotProcesses();
    const std::map<DWORD, std::wstring> want = sideTargets(procs, tap_.pid());
    for (auto it = sides_.begin(); it != sides_.end();) it = want.count(it->first) ? std::next(it) : stopSide(it, "its process is gone");
    for (auto it = sideAttempts_.begin(); it != sideAttempts_.end();) it = want.count(it->first) ? std::next(it) : sideAttempts_.erase(it);
    for (const auto& kv : want) {
      const DWORD pid = kv.first;
      if (sides_.count(pid)) continue;
      int& attempts = sideAttempts_[pid];
      if (attempts >= kSideAttempts) continue;
      const std::string name = narrow(kv.second);
      auto capture = std::make_unique<Capture>(activate_, [this, pid](const float* s, size_t n) { mix_.push(pid, s, n); });
      mix_.add(pid);
      std::string why;
      if (capture->start(pid, why)) {
        logLine("audio: capturing " + name + " (pid " + std::to_string(pid) + ") too, mixed into the tap of pid " + std::to_string(tap_.pid()) +
                " (" + sessionNote({pid}) + ")");
        sides_.emplace(pid, Side{name, std::move(capture)});
      } else {
        std::string ignored;
        mix_.remove(pid, ignored);
        attempts++;
        logLine("audio: could not capture " + name + " (pid " + std::to_string(pid) + "): " + why +
                (attempts >= kSideAttempts ? "; not trying it again" : "; trying again at the next rescan") + "; the tap goes on without it");
      }
    }
  }

  std::map<DWORD, Side>::iterator stopSide(std::map<DWORD, Side>::iterator it, const std::string& why) {
    it->second.capture->stop();
    std::string jitter = "no jitter counts";
    mix_.remove(it->first, jitter);
    logLine("audio: capture of " + it->second.name + " (pid " + std::to_string(it->first) + ") ended, " + why + ": " +
            it->second.capture->summary() + "; " + jitter);
    return sides_.erase(it);
  }

  // How many audio sessions the processes have, and how many of them are muted in Windows' mixer (a muted session taps
  // as silence: README "Mute versus tap"), for the tap's log lines.
  std::string sessionNote(const std::set<DWORD>& pids) {
    size_t n = 0;
    size_t muted = 0;
    for (SessionRef& s : allSessions(devices_)) {
      if (!pids.count(s.pid)) continue;
      n++;
      BOOL m = FALSE;
      if (SUCCEEDED(s.volume->GetMute(&m)) && m) muted++;
    }
    if (n == 0) return "no audio session yet";
    std::string out = std::to_string(n) + " audio session(s)";
    if (muted > 0) out += ", " + std::to_string(muted) + " muted in Windows' mixer, so silent in the tap";
    return out;
  }

  // One line per session held: a muted one is its id alone; a levelled one is `level <previous volume> <id>`. D2.8.6:
  // then the leftovers (leftover.h's lines), and each held session's program as one too, so a crash of this helper
  // that outlives the VPX still has it repaired by the next run (a VPX still running binds it with nothing to do).
  void saveState() {
    if (stateFile_.empty()) return;
    castcade_audio::Leftovers all = leftovers_;
    for (const auto& kv : muted_) all.addMute(kv.second.exe);
    for (const auto& kv : leveled_) all.addLevel(kv.second.exe, kv.second.previous, kv.second.set);
    const std::vector<std::string> left = all.lines();
    if (muted_.empty() && leveled_.empty() && left.empty()) {
      DeleteFileW(widen(stateFile_).c_str());
      return;
    }
    std::ofstream out(stateFile_, std::ios::binary | std::ios::trunc);
    for (const auto& kv : muted_) out << narrow(kv.first) << "\n";
    for (const auto& kv : leveled_) {
      char buf[32];
      std::snprintf(buf, sizeof buf, "%.4f", static_cast<double>(kv.second.previous));
      out << "level " << buf << " " << narrow(kv.first) << "\n";
    }
    for (const std::string& line : left) out << line << "\n";
  }

  // D2.8.6: a held session whose process has exited, still muted / levelled by us.
  void leftMute(const Muted& m) {
    if (m.exe.empty()) return;
    leftovers_.addMute(m.exe);
    logLine("audio: " + baseName(m.exe) + " (pid " + std::to_string(m.pid) +
            ") exited while muted for another player's turn; Windows keeps that mute for the program, so its next process is unmuted here");
  }

  void leftLevel(const Leveled& l) {
    if (l.exe.empty()) return;
    float now = l.set;
    // Moved by the player meanwhile: theirs. (An exited session may no longer answer: then it is taken for ours.)
    if (SUCCEEDED(l.volume->GetMasterVolume(&now)) && !sameLevel(now, l.set)) return;
    leftovers_.addLevel(l.exe, l.previous, l.set);
    logLine("audio: " + baseName(l.exe) + " (pid " + std::to_string(l.pid) + ") exited at the volume set for its player's turn (" +
            std::to_string(static_cast<int>(l.set * 100.0f + 0.5f)) + " %); its next process gets back " +
            std::to_string(static_cast<int>(l.previous * 100.0f + 0.5f)) + " %");
  }

  // D2.8.6: every held session whose process has exited becomes a leftover (its target's mute or level goes on for any
  // process still running).
  void collectDead() {
    bool changed = false;
    for (auto it = muted_.begin(); it != muted_.end();) {
      if (stillRuns(it->second.pid, it->second.exe)) {
        ++it;
        continue;
      }
      leftMute(it->second);
      it = muted_.erase(it);
      changed = true;
    }
    for (auto it = leveled_.begin(); it != leveled_.end();) {
      if (stillRuns(it->second.pid, it->second.exe)) {
        ++it;
        continue;
      }
      leftLevel(it->second);
      it = leveled_.erase(it);
      changed = true;
    }
    if (changed) saveState();
  }

  // D2.8.6: takes the leftovers back on the sessions of the next process of their program (leftover.h).
  void repairLeftovers() {
    if (leftovers_.empty()) return;
    std::vector<SessionRef> live = allSessions(devices_);
    std::vector<castcade_audio::Leftovers::Session> views;
    std::map<std::string, ISimpleAudioVolume*> byId;
    std::map<DWORD, std::string> exeOf;
    for (SessionRef& s : live) {
      if (muted_.count(s.id) || leveled_.count(s.id)) continue;  // ours now: never a leftover's
      auto e = exeOf.find(s.pid);
      if (e == exeOf.end()) e = exeOf.emplace(s.pid, exePathOf(s.pid)).first;
      if (e->second.empty()) continue;
      castcade_audio::Leftovers::Session v;
      v.id = narrow(s.id);
      v.pid = s.pid;
      v.exe = e->second;
      BOOL m = FALSE;
      if (FAILED(s.volume->GetMute(&m))) continue;
      v.muted = m != FALSE;
      if (FAILED(s.volume->GetMasterVolume(&v.volume))) continue;
      byId[v.id] = s.volume.get();
      views.push_back(std::move(v));
    }
    bool changed = false;
    const auto actions = leftovers_.consider(views, [](uint32_t pid, const std::string& exe) { return stillRuns(pid, exe); }, changed);
    for (const auto& a : actions) {
      ISimpleAudioVolume* vol = byId[a.id];
      if (!vol) continue;
      std::string did;
      if (a.unmute && SUCCEEDED(vol->SetMute(FALSE, nullptr))) did = "unmuted";
      if (a.setVolume && SUCCEEDED(vol->SetMasterVolume(a.volume, nullptr)))
        did += std::string(did.empty() ? "" : " and ") + "put back to " + std::to_string(static_cast<int>(a.volume * 100.0f + 0.5f)) + " %";
      if (!did.empty())
        logLine("audio: " + did + " a session of " + baseName(a.exe) + " (pid " + std::to_string(a.pid) +
                ") that Windows started as Castcade left an earlier process of it");
      // A session unmuted here is no longer one the player muted: a mute for another player's turn may now take it.
      skipLogged_.erase(widen(a.id));
    }
    if (changed || !actions.empty()) saveState();
  }

  IMMDeviceEnumerator* devices_;
  std::string stateFile_;
  ActivateAudioInterfaceAsyncFn activate_;
  std::string tapUnavailable_;
  // D2.8.4. Declared before the captures that use them, so they outlive every capture thread. pending_ belongs to the
  // VPX tap's thread while it runs (cleared between taps, when none runs).
  SideMix mix_;
  std::vector<float> pending_;
  Capture tap_;
  std::map<DWORD, Side> sides_;
  std::map<DWORD, int> sideAttempts_;
  std::set<std::wstring> skipLogged_;
  std::set<DWORD> targets_;
  std::map<std::wstring, Muted> muted_;
  // D2.10: the pids whose tree is levelled (pid -> gain 0.1–1.0) and the sessions set so far.
  std::map<DWORD, float> levelTargets_;
  std::map<std::wstring, Leveled> leveled_;
  // D2.8.6: mutes and volumes left on processes that exited (leftover.h).
  castcade_audio::Leftovers leftovers_;
};

void usage() {
  std::printf(
      "castcade-audio %s: table sound for a Castcade match (mute this rig's VPX, capture its sound, set its volume).\n"
      "usage: castcade-audio.exe [--state <file>] [--version] [-help]\n"
      "stdin, one per line: mute <pid> | unmute <pid> | tap <pid> | untap | level <pid> <percent> | unlevel <pid> | quit\n"
      "stdout: event lines and \"CAU1\" + u32 LE byteLength + float32 stereo 48 kHz frames; stderr: log.\n",
      CASTCADE_AUDIO_VERSION);
}

int run(int argc, char** argv) {
  std::string stateFile;
  for (int i = 1; i < argc; i++) {
    const std::string a = argv[i];
    if (a == "--version") {
      std::printf("castcade-audio %s\n", CASTCADE_AUDIO_VERSION);
      return kExitOk;
    }
    if (a == "-help" || a == "--help" || a == "-h" || a == "/?") {
      usage();
      return kExitOk;
    }
    if (a == "--state" && i + 1 < argc) {
      stateFile = argv[++i];
      continue;
    }
    std::fprintf(stderr, "castcade-audio: unknown argument %s (try -help)\n", a.c_str());
    return kExitBadArgs;
  }

  HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(hr)) {
    logLine("audio: COM did not start (" + hex(hr) + ")");
    return kExitAudio;
  }
  Com<IMMDeviceEnumerator> devices;
  hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), devices.putVoid());
  if (FAILED(hr)) {
    logLine("audio: no CoreAudio device enumerator (" + hex(hr) + ")");
    CoUninitialize();
    return kExitAudio;
  }

  std::string tapUnavailable;
  ActivateAudioInterfaceAsyncFn activate = nullptr;
  const DWORD build = windowsBuild();
  if (build != 0 && build < kMinLoopbackBuild) {
    tapUnavailable = "windows_too_old:" + std::to_string(build);
  } else {
    HMODULE mmdevapi = LoadLibraryW(L"Mmdevapi.dll");
    if (mmdevapi)
      activate = reinterpret_cast<ActivateAudioInterfaceAsyncFn>(reinterpret_cast<void*>(GetProcAddress(mmdevapi, "ActivateAudioInterfaceAsync")));
    if (!activate) tapUnavailable = "no_activate_audio_interface";
  }

  g_cleanedUp = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  SetConsoleCtrlHandler(onConsoleEvent, TRUE);

  int code = kExitOk;
  {
    Engine engine(devices.get(), stateFile, activate, tapUnavailable);
    try {
      engine.recover();
      say(std::string("ready ") + CASTCADE_AUDIO_VERSION);
      if (!tapUnavailable.empty()) say("tap-unavailable " + tapUnavailable);
      logLine(std::string("audio: castcade-audio ") + CASTCADE_AUDIO_VERSION + " ready (Windows build " + std::to_string(build) + ", tap " +
              (tapUnavailable.empty() ? "available" : tapUnavailable) + ")");

      // stdin: a blocking reader on its own thread; EOF (the companion closed it or died) is a quit.
      std::thread reader([] {
        std::string line;
        while (std::getline(std::cin, line)) {
          if (!line.empty() && line.back() == '\r') line.pop_back();
          enqueue(line);
        }
        enqueue("quit");
      });
      reader.detach();

      auto lastScan = std::chrono::steady_clock::now();
      bool running = true;
      while (running) {
        std::deque<std::string> cmds;
        {
          std::unique_lock<std::mutex> lk(g_qMu);
          g_qCv.wait_for(lk, kRescan, [] { return !g_queue.empty(); });
          cmds.swap(g_queue);
        }
        for (const std::string& c : cmds) {
          if (!engine.handle(c)) {
            running = false;
            break;
          }
        }
        if (g_outBroken.load()) running = false;
        const auto now = std::chrono::steady_clock::now();
        if (running && now - lastScan >= kRescan) {
          lastScan = now;
          engine.rescan();
        }
      }
    } catch (const std::exception& e) {
      logLine(std::string("audio: fatal: ") + e.what() + "; unmuting and exiting");
    } catch (...) {
      logLine("audio: fatal error; unmuting and exiting");
    }
    try {
      engine.shutdown();
    } catch (...) {
      logLine("audio: unmute on exit failed");
    }
  }
  logLine("audio: exiting");
  devices.reset();
  if (g_cleanedUp) SetEvent(g_cleanedUp);
  CoUninitialize();
  return code;
}

}  // namespace

int main(int argc, char** argv) { return run(argc, argv); }
