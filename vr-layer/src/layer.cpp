// XrApiLayer_castcade_panel: an implicit OpenXR API layer that puts the Castcade match in VPinballX's frames
// (D7.3, 2026-10-31: the panel as one head-locked quad; D7.4, 2026-10-31: three modes, theater among them;
// vr-layer/README.md; docs/design/alpha-match.md §5).
//
// Why a layer: on the owner's rig (and Krobs') VPX reaches Virtual Desktop's OpenXR runtime through OpenComposite, so
// no SteamVR compositor exists for the OpenVR overlay helper (vr-overlay/) to draw into. OpenComposite carries the
// Khronos loader (built statically from OpenXR-SDK sources), which reads the implicit layer list from the registry, so
// this dll loads inside VPX's process whatever the runtime.
//
// Rules:
//   - active only when the host exe is VPinballX*.exe; anywhere else every function passes straight through;
//   - hooks xrCreateSession (learns the graphics binding: D3D11 or OpenGL on Win32; any other → that session passes
//     through, logged with the binding's name), xrDestroySession, xrEndFrame, xrDestroyInstance (and, D7.5, the
//     swapchain functions);
//   - input comes over \\.\pipe\castcade-panel (panel_pipe.cpp): panel frames, video frames, the mode;
//   - everything of ours (spaces, swapchains, the theater screen's place, the fade) belongs to ONE session: the owner's
//     log (0.2.26) shows OpenComposite creating a D3D11 session 2 s before the real OpenGL one, so nothing is per process;
//   - modes (D7.4): hidden = VPX's frame untouched (the player's own turn); panel = VPX's frame plus the panel quad,
//     low in the view; theater = VPX's projection layers removed, the opponent's video fixed in the room, black around
//     it. A side-by-side (stereo) video is a WINDOW onto the sender's view since D7.4.5 (2026-11-02): one quad per eye,
//     each pixel where the sender's eye saw it, so the opponent's playfield appears life size where the player's own
//     was ("the stereo window", above placeWindows); a mono video (or the panel frame) is one 2.4 m screen 2.6 m
//     ahead. Into or out of theater the view dips to black over 300 ms; with no frame from the companion for 5 s the
//     mode falls back to hidden;
//   - D7.5 (2026-11-02), the camera: hooks xrCreateSwapchain / xrDestroySwapchain / xrEnumerateSwapchainImages /
//     xrAcquireSwapchainImage / xrReleaseSwapchainImage to know the app's swapchain images and which one each
//     xrEndFrame submits; when the companion asks (the control's "camera"), camera.cpp copies the two eye views of
//     the app's projection layer out of VPX's frame and writes them to the pipe as JPEG (a VR sender's picture without
//     a screen capture);
//   - D7.6.2 (2026-11-03), the session report: what the runtime, the system and VPX's frames say (runtime and system
//     names, view configuration, the app's fov, swapchains and last frame, the graphics binding, OpenComposite's
//     marks, the last theater placement), logged once per session as `session:` lines at its first frame and sent to
//     the companion as a CVS1 {"kind": "session", ...} then, on every new connection and on request (sessionFacts);
//   - D7.6.1 (2026-11-03), the calibration pattern: on control "test": "pattern", theater shows a stereo grid the
//     layer draws itself with the geometry the stereo window assumes (drawPatternEye), whatever the mode, until the
//     control (or the pipe) drops it;
//   - D8.12 (2026-11-15), the scoreboard: a small quad over hidden and theater, head-locked in a top corner; D8.12.3
//     (2026-11-21, layer 0.8.0): fixed in the room instead when the control says "anchor": "room" (LOCAL space, a place
//     captured once per session from the head's pose, scoreboard_place.h; "place": true captures it again where the
//     head points); a control without the anchor keeps the head-locked corner exactly as it was; D8.12.3.2
//     (2026-11-24, layer 0.8.1): a board in the room that has been out of view for 8 s (more than 90 degrees to the
//     side of where the head faces, or twice as far away as it was placed) is placed again from the head as it is
//     then (watchScoreboard; the rule is in scoreboard_place.h);
//   - D8.10.3 (2026-12-04, layer 0.9.0, pipe protocol 6), the pointer: the layer adds its own action set to VPX's
//     session (each hand's aim pose and trigger, the left controller's menu button): it hooks
//     xrSuggestInteractionProfileBindings (its bindings ride in the app's call for each controller profile it knows),
//     xrAttachSessionActionSets (its set rides in the app's one attach per session; OpenComposite attaches once),
//     xrSyncActions (its set rides in every sync of the app's) and xrGetActionStateBoolean / Float (while a hand's ray
//     rests on the panel, the app's actions on that hand's trigger read as let go; while the pointer is on, the app's
//     actions on the left menu button too). While the control says "pointer": true and the panel is on screen, each
//     hand's aim ray is cast onto the panel quad (pointer.h): a laser and a dot where it lands, and CVP1 hover / click /
//     leave / menu to the companion. Without "pointer" (a protocol-5 companion) nothing is drawn, held back or sent; the
//     action set is still attached (it must be, before the companion can say anything) and reads nothing;
//   - D8.10.3.2 (2026-12-05, layer 0.9.1), the pointer's buttons: VPX through OpenComposite syncs input only in the
//     session's first 170 ms, and a runtime reads buttons only at a sync (Virtual Desktop's), so the laser moved and
//     nothing clicked. While the pointer is on and VPX has been quiet for 250 ms, the layer syncs once a frame itself,
//     VPX's last active sets with its own (pointerTick; pointerSelfSyncDue in pointer.h), until VPX syncs again;
//   - D8.10.6 (2026-12-06, layer 0.10.0, pipe protocol 7), the left thumbstick in the menu: the layer's set also reads
//     the left thumbstick (x, y and its click, on the profiles that have one); while the control says "pointer": true
//     and "menu": true, a push of the stick is CVP1 "nav" up / down / left / right (repeated while held) and its click
//     "nav" choose (stickStep in pointer.h), and the app's actions on the left thumbstick read as at rest (the
//     xrGetActionStateBoolean / Float hooks, and xrGetActionStateVector2f now too). A profile whose stick bindings the
//     runtime refuses gets the 0.9 bindings without them (no stick there, the pointer as before);
//   - never throws across the API: an exception (or, with /EHa, a structured exception) turns the layer off for the
//     process; an OpenXR call of ours that fails turns it off for that session. Each logs once.
#include <windows.h>

#include <d3d11.h>
#include <tlhelp32.h>

#define XR_NO_PROTOTYPES  // every OpenXR call goes to the next layer's function pointers; the loader is not linked
#define XR_USE_PLATFORM_WIN32
#define XR_USE_GRAPHICS_API_D3D11
#define XR_USE_GRAPHICS_API_OPENGL
#include <openxr/openxr.h>
#include <openxr/openxr_loader_negotiation.h>
#include <openxr/openxr_platform.h>

#include <array>
#include <atomic>
#include <cmath>
#include <condition_variable>
#include <deque>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cwctype>
#include <iterator>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "camera.h"
#include "eye_crop.h"
#include "frame_ring.h"
#include "layer_log.h"
#include "panel_pipe.h"
#include "pointer.h"
#include "scoreboard_place.h"

namespace castcade {
namespace {

constexpr const char* kLayerName = "XR_APILAYER_CASTCADE_panel";

// Placement in the head's space. OpenXR's VIEW space has the same axes as OpenVR's HMD space (+X right, +Y up, -Z
// ahead). D7.4 (2026-10-31, the owner's first run of the layer): the D7.3 panel (0.55 m at 0, -0.28, -0.9, the SteamVR
// helper's default) sat in the direct line of sight over the playfield. "low" is the default now, below that line;
// "center" (panelPos) is the D7.3 placement.
constexpr float kPanelLowWidthM = 0.40f;
constexpr float kPanelLowOffset[3] = {0.0f, -0.42f, -0.9f};
constexpr float kPanelCentreWidthM = 0.55f;
constexpr float kPanelCentreOffset[3] = {0.0f, -0.28f, -0.9f};

// D8.12 (2026-11-15, layer 0.7.0): the scoreboard, a small head-locked quad in a top corner of the view (the owner: "a
// permanent scoreboard panel showing in the top right of the VR pov display - not in the way of the table feed"). 0.32 m
// wide, its centre 1 m ahead, 0.46 m to the side and 0.40 m up, turned to face the eye: about 15 degrees wide (17 to
// 32 degrees to the side), its height by the frame's aspect as the panel's is (0.24 m for the companion's 4:3 frame:
// 14 to 25 degrees up; the card hugs the frame's bottom edge, so a two-player card ends about 20 degrees up). That is
// far above the playfield a player looks down at, and above a 16:9 theater screen (the 2.4 m screen at 2.6 m ends
// 13.5 degrees up at this azimuth, seen from where theater began). A square picture (a VR sender's whole eye, 2.4 m
// tall: 23 degrees up and to the side) passes under the card's inner end by a few degrees at its top corner: further
// out is past where the eye turns comfortably, and the quad is head-locked, so the head cannot bring it closer. The
// numbers are a first placement, not yet seen in a headset: the control's "offset" and "widthM" (panel_pipe.h) move
// it without a new layer. Left: the mirror image.
// D8.12.3 (2026-11-21, layer 0.8.0; the owner after the first match night: "It shouldn't move with head tracking"): this
// head-locked corner is what a control WITHOUT "anchor": "room" gets (an older companion, or the Match tab's "follows my
// head"); with it the quad stands in the room, in LOCAL space, at a place captured from the head (scoreboard_place.h,
// kScoreboardRoomOffset; placeScoreboard below). The width is the same in both.
constexpr float kScoreboardWidthM = 0.32f;
constexpr float kScoreboardOffset[3] = {0.46f, 0.40f, 1.0f};  // right, up, ahead (metres from the head)

// Theater (D7.4): "I want to see his playfield where my playfield was". A 2.4 m screen 2.6 m ahead (~50° wide, about
// what a playfield fills in the headset), fixed in LOCAL space so it stays put when the head turns, placed in front of
// wherever the player faces when theater begins. D7.4.3 (2026-11-01): 2.4 m is the screen's LONGER side. VPX's "both
// eyes" preview centre-crops each eye to its half of the window, so a window about as wide as it is tall gives two
// portrait eyes (540x1080 on a 1080p monitor): width-led sizing made that a 4.8 m tall screen; a portrait eye is now
// height-led, 2.4 m tall and as wide as its aspect says. D7.4.5 (2026-11-02): this sizing is the MONO screen's only (a
// mono sender, or the panel frame in theater). A side-by-side picture at one shared pose did not fuse (the owner: "you
// see them as separate views"); it is now sized and placed per eye from the fov (placeWindows), life size by default,
// kScreenDistanceM its distance and Control::theaterScale its scale.
constexpr float kScreenWidthM = 2.4f;
constexpr float kScreenHeightM = 2.4f;
constexpr float kScreenDistanceM = 2.6f;
// The black around it: a head-locked opaque quad far larger than any field of view (30 m at 3 m: ±78°), submitted
// first so the screen is drawn over it. Runtimes may already show black where no layer covers; this makes it sure.
constexpr float kBackdropSizeM = 30.0f;
constexpr float kBackdropDistanceM = 3.0f;
// The fade: a head-locked black quad over everything, its alpha ramped 0 → 1 → 0, the mode switched at the dark
// middle. XR_KHR_composition_layer_color_scale_bias would fade layers directly, but only an app that enabled it at
// xrCreateInstance may use it; VPX and OpenComposite do not.
constexpr float kShadeSizeM = 12.0f;
constexpr float kShadeDistanceM = 1.0f;
constexpr double kFadeHalfMs = 150.0;  // 150 ms to black, 150 ms back: 300 ms per change
constexpr uint32_t kShadeSide = 8;
constexpr int kShadeLevels = 64;  // the shade's alpha is uploaded in 1/64 steps (an upload per step, not per frame)
// A stalled frame loop must not jump a fade; one frame advances it by at most this much time.
constexpr double kMaxFadeStepMs = 50.0;

// ---- OpenGL without linking it ---------------------------------------------------------------------------------------
// GL 1.1 entry points and wgl* come from the opengl32.dll the app has loaded (GetProcAddress), glBindBuffer from
// wglGetProcAddress. Enum values from the OpenGL registry (gl.xml); typed here so <GL/gl.h> is not needed.
using GLenum = unsigned int;
using GLint = int;
using GLuint = unsigned int;
using GLsizei = int;
constexpr GLenum GL_TEXTURE_2D_ = 0x0DE1;
constexpr GLenum GL_TEXTURE_BINDING_2D_ = 0x8069;
constexpr GLenum GL_UNPACK_ROW_LENGTH_ = 0x0CF2;
constexpr GLenum GL_UNPACK_SKIP_ROWS_ = 0x0CF3;
constexpr GLenum GL_UNPACK_SKIP_PIXELS_ = 0x0CF4;
constexpr GLenum GL_UNPACK_ALIGNMENT_ = 0x0CF5;
constexpr GLenum GL_UNSIGNED_BYTE_ = 0x1401;
constexpr GLenum GL_RGBA_ = 0x1908;
constexpr GLenum GL_BGRA_ = 0x80E1;
constexpr GLenum GL_RGBA8_ = 0x8058;
constexpr GLenum GL_SRGB8_ALPHA8_ = 0x8C43;
constexpr GLenum GL_PIXEL_UNPACK_BUFFER_ = 0x88EC;
constexpr GLenum GL_PIXEL_UNPACK_BUFFER_BINDING_ = 0x88EF;

struct Gl {
  void(WINAPI* bindTexture)(GLenum, GLuint) = nullptr;
  void(WINAPI* texSubImage2D)(GLenum, GLint, GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, const void*) = nullptr;
  void(WINAPI* getIntegerv)(GLenum, GLint*) = nullptr;
  void(WINAPI* pixelStorei)(GLenum, GLint) = nullptr;
  void(WINAPI* bindBuffer)(GLenum, GLuint) = nullptr;  // GL 1.5; null on a context without it (then no PBO can be bound)
  HGLRC(WINAPI* getCurrentContext)() = nullptr;
  HDC(WINAPI* getCurrentDC)() = nullptr;
  BOOL(WINAPI* makeCurrent)(HDC, HGLRC) = nullptr;
  PROC(WINAPI* getProcAddress)(LPCSTR) = nullptr;
  const unsigned char*(WINAPI* getString)(GLenum) = nullptr;  // D7.6.2, the report only (not in ok())
  bool ok() const { return bindTexture && texSubImage2D && getIntegerv && pixelStorei && getCurrentContext && getCurrentDC && makeCurrent && getProcAddress; }
};

template <typename T>
void resolve(HMODULE m, const char* name, T& out) {
  out = reinterpret_cast<T>(reinterpret_cast<void*>(GetProcAddress(m, name)));
}

Gl loadGl() {
  Gl g;
  const HMODULE m = GetModuleHandleW(L"opengl32.dll");
  if (!m) return g;
  resolve(m, "glBindTexture", g.bindTexture);
  resolve(m, "glTexSubImage2D", g.texSubImage2D);
  resolve(m, "glGetIntegerv", g.getIntegerv);
  resolve(m, "glPixelStorei", g.pixelStorei);
  resolve(m, "wglGetCurrentContext", g.getCurrentContext);
  resolve(m, "wglGetCurrentDC", g.getCurrentDC);
  resolve(m, "wglMakeCurrent", g.makeCurrent);
  resolve(m, "wglGetProcAddress", g.getProcAddress);
  resolve(m, "glGetString", g.getString);
  return g;
}

// ---- dispatch ---------------------------------------------------------------------------------------------------------

struct Next {
  PFN_xrGetInstanceProcAddr getInstanceProcAddr = nullptr;
  PFN_xrDestroyInstance destroyInstance = nullptr;
  PFN_xrResultToString resultToString = nullptr;
  PFN_xrGetSystemProperties getSystemProperties = nullptr;
  PFN_xrCreateSession createSession = nullptr;
  PFN_xrDestroySession destroySession = nullptr;
  PFN_xrEndFrame endFrame = nullptr;
  PFN_xrCreateReferenceSpace createReferenceSpace = nullptr;
  PFN_xrLocateSpace locateSpace = nullptr;
  PFN_xrLocateViews locateViews = nullptr;  // D7.4.5; optional: without it the stereo window uses assumed eyes
  PFN_xrEnumerateSwapchainFormats enumerateSwapchainFormats = nullptr;
  PFN_xrCreateSwapchain createSwapchain = nullptr;
  PFN_xrDestroySwapchain destroySwapchain = nullptr;
  PFN_xrEnumerateSwapchainImages enumerateSwapchainImages = nullptr;
  PFN_xrAcquireSwapchainImage acquireSwapchainImage = nullptr;
  PFN_xrWaitSwapchainImage waitSwapchainImage = nullptr;
  PFN_xrReleaseSwapchainImage releaseSwapchainImage = nullptr;
  // D7.6.2, the session report only; optional (null: "unknown" in the report).
  PFN_xrGetInstanceProperties getInstanceProperties = nullptr;
  PFN_xrEnumerateViewConfigurationViews enumerateViewConfigurationViews = nullptr;
  // D8.10.3, the pointer; optional as a set (any one missing below this layer: no pointer, everything else as before).
  PFN_xrStringToPath stringToPath = nullptr;
  PFN_xrPathToString pathToString = nullptr;
  PFN_xrCreateActionSet createActionSet = nullptr;
  PFN_xrCreateAction createAction = nullptr;
  PFN_xrSuggestInteractionProfileBindings suggestInteractionProfileBindings = nullptr;
  PFN_xrAttachSessionActionSets attachSessionActionSets = nullptr;
  PFN_xrSyncActions syncActions = nullptr;
  PFN_xrGetActionStateBoolean getActionStateBoolean = nullptr;
  PFN_xrGetActionStateFloat getActionStateFloat = nullptr;
  PFN_xrCreateActionSpace createActionSpace = nullptr;
  PFN_xrGetCurrentInteractionProfile getCurrentInteractionProfile = nullptr;  // the report only
  // D8.10.6: optional (null: the app's vector actions on the left stick are not held back while the menu is open).
  PFN_xrGetActionStateVector2f getActionStateVector2f = nullptr;
  bool pointerFns() const {
    return stringToPath && pathToString && createActionSet && createAction && suggestInteractionProfileBindings && attachSessionActionSets && syncActions &&
           getActionStateBoolean && getActionStateFloat && createActionSpace;
  }
};

// D7.6.2: what the app asked for at xrCreateInstance (OpenComposite's own instance, in VPX's case).
struct InstanceInfo {
  std::string application, engine;
  uint32_t applicationVersion = 0, engineVersion = 0;
  XrVersion apiVersion = 0;
  std::vector<std::string> extensions, apiLayers;
};

struct Instance {
  XrInstance handle = XR_NULL_HANDLE;
  Next next;
  bool hooked = false;  // VPX, and every function we need resolved
  bool pointer = false; // D8.10.3: hooked, and every function the pointer needs resolved too
  InstanceInfo info;    // D7.6.2
};

enum class Api { None, D3D11, OpenGL };

// The byte order of what goes into a swapchain: the panel page's paint is BGRA (Chromium), the video frames RGBA
// (canvas getImageData, so the companion converts nothing; D7.4).
enum class Order { BGRA, RGBA };

// One swapchain of ours and what we know about it. Each session has the panel, the video, the shade (8x8 black,
// alpha = the fade; also the backdrop, drawn without its alpha), the calibration pattern and (D8.12) the scoreboard.
struct Surface {
  const char* name = "";
  Order order = Order::BGRA;
  XrSwapchain swapchain = XR_NULL_HANDLE;
  int64_t format = 0;
  bool swapRedBlue = false;  // D3D11: the data's order is not the format's, R and B are swapped on upload
  uint32_t width = 0, height = 0;
  std::vector<XrSwapchainImageD3D11KHR> d3dImages;
  std::vector<XrSwapchainImageOpenGLKHR> glImages;
  bool released = false;  // an image has been released, so a quad may reference the swapchain (XR_ERROR_LAYER_INVALID otherwise)
};

// The geometry theater assumes for one eye of a side-by-side picture (eyeCrop, above placeWindows): the fov used and
// where it came from, the render size, the crop of it (the sender's, else VPX's centre crop) and that crop's tangent rect.
struct EyeCrop {
  XrFovf fov{};
  const char* fovFrom = "assumed";
  bool rectKnown = false;
  float w = 0.0f, h = 0.0f;
  float x = 0.0f, y = 0.0f, fw = 0.0f, fh = 0.0f;
  float l = 0.0f, r = 0.0f, d = 0.0f, u = 0.0f;
};

struct Session {
  XrSession handle = XR_NULL_HANDLE;
  XrInstance instance = XR_NULL_HANDLE;
  Next next;
  Api api = Api::None;
  bool off = false;  // one of our OpenXR calls failed in this session: pass-through from then on
  uint32_t maxLayers = XR_MIN_COMPOSITION_LAYERS_SUPPORTED;
  uint32_t maxWidth = 4096, maxHeight = 4096;
  ID3D11Device* device = nullptr;  // the app's; not AddRef'd (it outlives the session by the spec's rules)
  HDC dc = nullptr;
  HGLRC rc = nullptr;
  Gl gl;
  XrSpace view = XR_NULL_HANDLE;   // head-locked: the panel, the backdrop, the shade
  XrSpace local = XR_NULL_HANDLE;  // fixed in the room: the theater screen (D7.4)
  Surface panel, video, shade;
  Surface scoreboard;  // D8.12 (0.7.0): the small corner scoreboard's frames (CVB1)
  int scoreboardShown = -1;  // what the last frame drew, for one log line per change: -1 none, 0 top right, 1 top left, +2 in the room
  // D8.12.3 (0.8.0): the scoreboard's place in the room: the capture of the head it is worked out from (none until the
  // scoreboard is first shown with "anchor": "room" in this session; kept for the session's life, whatever the control
  // does meanwhile; taken again by "place it again" and, since 0.8.1, when the board has stood out of view), the corner
  // the control named at the last look, the pipe's place-request serial at the last look and, while a request waits for
  // the head's pose, when it was seen (0: none waits).
  bool scoreAnchored = false;
  ScoreboardAnchor scoreAnchor;
  bool scoreCornerLeft = false;
  uint32_t scorePlaceSerial = 0;
  uint64_t scoreGazeAskedAt = 0;
  // D8.12.3.2 (0.8.1): the board puts itself back in view: the hold's state (scoreboard_place.h) and when the head was
  // last read for it (0: not watching: the board is not shown in the room).
  ScoreboardWatch scoreWatch;
  uint64_t scoreWatchAt = 0;
  std::vector<uint8_t> pixels, staging;
  uint32_t pixelsW = 0, pixelsH = 0;
  // D7.4: the mode on screen, the fade (0 clear .. 1 black), the shade's uploaded level, the screen's place.
  ViewMode shown = ViewMode::Hidden;
  double fade = 0.0;
  uint64_t lastTick = 0;
  int shadeLevel = -1;
  XrPosef screenPose{};
  // D7.4.5, the stereo window: what VPX submits (each eye's fov and render size, from its projection layer, recorded
  // every frame), each eye's pose in head space (xrLocateViews at the recentre), the recentre's head position and frame
  // (its yaw then pitch, no roll: D7.4.7), and the two eye quads placed from them (recomputed when an input changes,
  // logged when the result does).
  bool appViewsSeen = false;
  std::array<XrFovf, 2> appFov{};
  std::array<XrExtent2Di, 2> appRect{};
  bool eyesLocated = false;
  std::array<XrPosef, 2> eyePose{};
  std::array<XrFovf, 2> locatedFov{};
  XrVector3f theaterHead{0.0f, 0.0f, 0.0f};
  XrQuaternionf theaterFrame{0.0f, 0.0f, 0.0f, 1.0f};
  bool windowDirty = true;
  uint32_t windowW = 0, windowH = 0;
  float windowScale = 0.0f;
  // D7.5.9 / D7.6.10 (0.5.2): the tune the window was last placed with (Control::tuneDepthM, tuneDyDeg).
  float windowDepthM = 0.0f;
  std::array<float, 2> windowDyDeg{};
  // D7.5.11 (0.5.2): the feather applied to the last video frame uploaded (0: hard edges, or not side by side).
  float videoFeather = 0.0f;
  bool windowEyesKnown = false;  // D7.5.2: the window was placed from the control's eyes (below)
  std::array<EyeGeometry, 2> windowEyes{};
  std::array<XrPosef, 2> windowPose{};
  std::array<XrExtent2Df, 2> windowSize{};
  std::string windowLog;
  int windowLogs = 0;
  std::array<XrCompositionLayerQuad, 10> quads{};  // at most: the backdrop, two eye windows, the scoreboard, the shade; or the panel, two beams, two dots, the shade
  std::vector<const XrCompositionLayerBaseHeader*> layers;
  // D7.5: the camera (made on first need); `cameraSeen` = the control asked for it at the last tick, so one more tick
  // runs after it is turned off (to stop it).
  std::unique_ptr<Camera> camera;
  bool cameraSeen = false;
  // D10.2 (0.6.0): the recv ring theater takes its picture from while the control names one (Control::videoRing):
  // the consumer (null while the helper has not made the ring, or it died), the token it is for, when to try opening
  // it again, when its last frame was taken (liveness, videoLive) and whether "waiting" was logged for this token.
  std::unique_ptr<RingConsumer> videoRing;
  std::string videoRingToken;
  uint64_t videoRingRetryAt = 0;
  uint64_t videoRingFrameAt = 0;
  bool videoRingWaitLogged = false, videoRingFirstFrame = true;
  // D7.6.2, the session report: facts read at xrCreateSession, the last frame's layers, the last placement's inputs.
  XrSystemId systemId = XR_NULL_SYSTEM_ID;
  InstanceInfo instanceInfo;
  std::string binding;  // what the graphics binding was, in words (also for a binding we do not draw in)
  bool runtimeKnown = false;
  std::string runtimeName;
  XrVersion runtimeVersion = 0;
  bool systemKnown = false;
  std::string systemName;
  uint32_t vendorId = 0;
  bool orientationTracking = false, positionTracking = false;
  std::vector<XrViewConfigurationView> configViews;
  std::string configViewsWhy;  // why configViews is empty
  std::string glVersion, glRenderer, glVendor;
  uint32_t d3dFeatureLevel = 0;
  uint32_t lastLayerCount = 0;
  std::array<int32_t, 8> lastLayerTypes{};
  size_t lastLayerTypeCount = 0;
  bool lastViewsSeen = false;
  std::array<XrSwapchainSubImage, 2> lastViewImage{};
  float theaterYawDeg = 0.0f, theaterPitchDeg = 0.0f;
  bool theaterPlaced = false;
  std::array<EyeCrop, 2> windowCrop{};
  bool reportLogged = false;
  uint32_t reportSerial = 0;
  bool modulesRead = false;
  std::vector<std::string> modules;  // VR-related modules in VPX's process (full paths), read once
  // D7.6.1, the calibration pattern: its swapchain, the geometry it was drawn for, when, and whether it is asked.
  Surface pattern;
  std::array<EyeCrop, 2> patternCrop{};
  uint32_t patternEyeW = 0, patternEyeH = 0;
  uint64_t patternAt = 0;
  bool patternOn = false;
  // D8.10.3, the pointer: whether the layer's action set rides in this session (attached with the app's; synced with
  // the app's last sync), each hand's aim space (made on first need), what each hand's ray did at the last frame, each
  // hand's trigger against the panel (pointer.h), the left menu button at the last sync, the hand the companion hears
  // about, the last hover sent and its swapchain (a dot and a beam, drawn once). `pointerM` guards `ray` and `hands`:
  // the sync hook reads the rays the frame hook writes (both on VPX's thread in practice; the lock makes it sure).
  std::atomic<bool> pointerAttached{false};
  std::atomic<bool> pointerSynced{false};
  // When the set was attached; D8.10.3.2 (0.9.1): when VPX last synced its input (GetTickCount64, 0 = never in this
  // session) and the action sets it made active then (copied, under appSetsM), how many syncs VPX and the layer made,
  // and whether the layer syncs input itself now (pointerSelfSyncDue: VPX quiet for 250 ms, or never synced 2 s after
  // the attach; VPX's last active sets go with the layer's, so VPX's actions stay active), with VPX's sets or, after
  // the runtime refused those once, its own alone. selfSyncLogs caps the start / stop lines of an app that flaps.
  std::atomic<uint64_t> attachedAt{0};
  std::atomic<uint64_t> lastAppSyncAt{0};
  std::mutex appSetsM;
  std::vector<XrActiveActionSet> appActiveSets;
  std::atomic<uint32_t> appSyncs{0};
  uint32_t selfSyncs = 0;
  bool selfSyncing = false;
  bool selfSyncWithAppSets = true;
  uint32_t selfSyncLogs = 0;
  // When the pointer came up in this session (the companion asks for it and the layer's set is attached), and whether
  // the one diagnostic line 10 s later is out.
  uint64_t pointerUpAt = 0;
  bool pointerDiagLogged = false;
  bool aimSpacesTried = false;
  std::array<XrSpace, 2> aimSpace{XR_NULL_HANDLE, XR_NULL_HANDLE};
  struct HandRay {
    bool nearby = false, on = false;
    float u = 0.0f, v = 0.0f, distance = 0.0f;
    PlaceVec origin, dir, at;
  };
  std::mutex pointerM;
  std::array<HandRay, 2> ray{};
  std::array<PointerHand, 2> hands{};
  bool menuDown = false;
  PointerStick stick;  // D8.10.6: the left thumbstick against the open menu
  int activeHand = 1;
  bool hovering = false;
  float hoverU = -1.0f, hoverV = -1.0f;
  uint64_t hoverAt = 0;
  bool pointerShown = false;  // for one log line per change
  Surface pointer;
  PlacePose panelPose;  // the panel quad as the last frame drew it (VIEW space), and its size
  float panelW = 0.0f, panelH = 0.0f;
};

std::mutex g_mutex;
std::map<XrInstance, std::shared_ptr<Instance>> g_instances;
std::map<XrSession, std::shared_ptr<Session>> g_sessions;
// D7.5: the app's swapchains (never ours: the layer calls the next layer's functions directly for its own), by handle.
std::map<XrSwapchain, std::shared_ptr<AppSwapchain>> g_appSwapchains;
PFN_xrGetInstanceProcAddr g_lastNextGipa = nullptr;  // for calls on XR_NULL_HANDLE (one runtime per process)
std::atomic<bool> g_disabled{false};

// D8.10.3, the pointer's action set: one per process, as the runtime is (made in the instance that VPX's first
// xrSuggestInteractionProfileBindings or xrAttachSessionActionSets names; dropped with that instance). `holds`: the
// app's actions bound to a hand's trigger (bit 1 left, 2 right), the left menu button (bit 4) or (D8.10.6) the left
// thumbstick (bit 8), from the app's own suggestions; `g_holdBits` says which of those VPX must read as let go now (set
// at each sync, read at each get).
constexpr uint32_t kHoldLeftTrigger = 1, kHoldRightTrigger = 2, kHoldLeftMenu = 4, kHoldLeftStick = 8;
struct PointerGlobal {
  std::mutex m;
  XrInstance instance = XR_NULL_HANDLE;
  bool tried = false, ok = false;
  std::string why;  // why there is no action set (ok false after tried)
  XrActionSet set = XR_NULL_HANDLE;
  XrAction select = XR_NULL_HANDLE, aim = XR_NULL_HANDLE, menu = XR_NULL_HANDLE;
  XrAction stickX = XR_NULL_HANDLE, stickY = XR_NULL_HANDLE, stickClick = XR_NULL_HANDLE;  // D8.10.6
  XrPath hand[2] = {XR_NULL_PATH, XR_NULL_PATH};
  std::vector<std::string> appProfiles, merged, refused, own;
  std::vector<std::string> noStick;  // D8.10.6: profiles whose stick bindings the runtime refused (the pointer without the stick)
  std::map<XrAction, uint32_t> holds;
  uint32_t syncs = 0, syncFailures = 0;
  bool ownDone = false;  // the layer's own suggestions were made (at the first attach)
  void reset() {
    instance = XR_NULL_HANDLE;
    tried = ok = ownDone = false;
    why.clear();
    set = XR_NULL_HANDLE;
    select = aim = menu = XR_NULL_HANDLE;
    stickX = stickY = stickClick = XR_NULL_HANDLE;
    hand[0] = hand[1] = XR_NULL_PATH;
    appProfiles.clear(), merged.clear(), refused.clear(), own.clear(), noStick.clear();
    holds.clear();
    syncs = syncFailures = 0;
  }
};
PointerGlobal g_ptr;
std::atomic<uint32_t> g_holdBits{0};

// VPinballX*.exe, case-insensitive; read once. Everything else (other OpenXR apps on this PC) gets a pure pass-through.
bool hostIsVpx() {
  static const bool vpx = [] {
    wchar_t path[MAX_PATH * 2];
    const DWORD n = GetModuleFileNameW(nullptr, path, static_cast<DWORD>(sizeof path / sizeof path[0]));
    if (n == 0 || n >= sizeof path / sizeof path[0]) return false;
    std::wstring name(path, n);
    const size_t slash = name.find_last_of(L"\\/");
    if (slash != std::wstring::npos) name = name.substr(slash + 1);
    for (wchar_t& c : name) c = static_cast<wchar_t>(std::towlower(c));
    return name.size() >= 13 && name.compare(0, 9, L"vpinballx") == 0 && name.compare(name.size() - 4, 4, L".exe") == 0;
  }();
  return vpx;
}

std::string exeName() {
  char path[MAX_PATH * 2];
  const DWORD n = GetModuleFileNameA(nullptr, path, static_cast<DWORD>(sizeof path));
  std::string s(path, n < sizeof path ? n : 0);
  const size_t slash = s.find_last_of("\\/");
  return slash == std::string::npos ? s : s.substr(slash + 1);
}

void disable(const std::string& why) {
  if (!g_disabled.exchange(true)) logLine("off for the rest of this process: " + why);
}

std::string resultName(const Next& n, XrInstance instance, XrResult r) {
  char buf[XR_MAX_RESULT_STRING_SIZE] = {};
  if (n.resultToString && instance != XR_NULL_HANDLE && XR_SUCCEEDED(n.resultToString(instance, r, buf))) return buf;
  return "XrResult " + std::to_string(static_cast<int>(r));
}

const char* bindingName(XrStructureType t) {
  switch (static_cast<int>(t)) {
    case XR_TYPE_GRAPHICS_BINDING_D3D11_KHR: return "D3D11";
    case XR_TYPE_GRAPHICS_BINDING_OPENGL_WIN32_KHR: return "OpenGL (Win32)";
    case XR_TYPE_GRAPHICS_BINDING_D3D12_KHR: return "D3D12";
    case XR_TYPE_GRAPHICS_BINDING_VULKAN_KHR: return "Vulkan";  // = XR_TYPE_GRAPHICS_BINDING_VULKAN2_KHR
    default: return nullptr;
  }
}

// ---- placement --------------------------------------------------------------------------------------------------------

// A quad at `offset` (head space) turned so its front (+Z) faces the eye, kept upright: the SteamVR helper's
// facingOrigin() (vr-overlay/src/main.cpp) as a quaternion. At the low offset that is a ~25° tilt back.
XrPosef facingEye(const float offset[3]) {
  // The arithmetic is in scoreboard_place.h since D8.12.3 (the scoreboard in the room turns to face a place with it
  // too, and tools/scoreboard_place_test.cpp proves it at build time); the same operations as since D7.3.
  const PlacePose f = placeFacingOrigin(offset);
  XrPosef p{};
  p.position = {f.position.x, f.position.y, f.position.z};
  p.orientation = {f.orientation.x, f.orientation.y, f.orientation.z, f.orientation.w};
  return p;
}

// Straight ahead in head space at `distance`, facing the eye (identity: a quad's front is +Z, the eye is at +Z of it).
XrPosef ahead(float distance) {
  XrPosef p{};
  p.position = {0.0f, 0.0f, -distance};
  p.orientation = {0.0f, 0.0f, 0.0f, 1.0f};
  return p;
}

// ---- one session ------------------------------------------------------------------------------------------------------

// Fails the session (pass-through from now on) with one log line naming the call.
bool check(Session& s, XrResult r, const char* what) {
  if (XR_SUCCEEDED(r)) return true;
  s.off = true;
  logLine(std::string("session: ") + what + " failed (" + resultName(s.next, s.instance, r) + "); the layer is off for this session");
  return false;
}

// The app's GL context current on this thread for the duration (the spec lets the runtime's swapchain calls and ours
// run with it bound here, never bound elsewhere, during xrEndFrame), then whatever was current before.
class GlContextScope {
 public:
  explicit GlContextScope(Session& s) : s_(s) {
    prevRc_ = s.gl.getCurrentContext();
    prevDc_ = s.gl.getCurrentDC();
    ok_ = prevRc_ == s.rc || s.gl.makeCurrent(s.dc, s.rc) != FALSE;
  }
  ~GlContextScope() {
    if (prevRc_ != s_.rc) s_.gl.makeCurrent(prevDc_, prevRc_);
  }
  bool ok() const { return ok_; }
  GlContextScope(const GlContextScope&) = delete;
  GlContextScope& operator=(const GlContextScope&) = delete;

 private:
  Session& s_;
  HGLRC prevRc_ = nullptr;
  HDC prevDc_ = nullptr;
  bool ok_ = false;
};

// For an OpenGL session: the app's context current for the rest of this xrEndFrame (made once, on the first upload).
bool glReady(Session& s, std::unique_ptr<GlContextScope>& scope) {
  if (s.api != Api::OpenGL) return true;
  if (scope) return scope->ok();
  scope = std::make_unique<GlContextScope>(s);
  if (!scope->ok()) {
    s.off = true;
    logLine("session: wglMakeCurrent on the app's context failed (error " + std::to_string(GetLastError()) + "); the layer is off for this session");
    return false;
  }
  if (!s.gl.bindBuffer) {
    // wglGetProcAddress answers 1, 2, 3 or -1 instead of null on some drivers.
    const auto p = reinterpret_cast<intptr_t>(s.gl.getProcAddress("glBindBuffer"));
    if (p != 0 && p != 1 && p != 2 && p != 3 && p != -1) s.gl.bindBuffer = reinterpret_cast<decltype(s.gl.bindBuffer)>(p);
  }
  return true;
}

// Our two spaces, made on first need (in this session; the D3D11 session OpenComposite makes first gets its own).
// VIEW and LOCAL are the two reference spaces every runtime must support.
bool ensureSpaces(Session& s) {
  if (s.view == XR_NULL_HANDLE) {
    XrReferenceSpaceCreateInfo si{XR_TYPE_REFERENCE_SPACE_CREATE_INFO};
    si.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_VIEW;
    si.poseInReferenceSpace.orientation.w = 1.0f;
    if (!check(s, s.next.createReferenceSpace(s.handle, &si, &s.view), "xrCreateReferenceSpace(VIEW)")) return false;
  }
  if (s.local == XR_NULL_HANDLE) {
    XrReferenceSpaceCreateInfo si{XR_TYPE_REFERENCE_SPACE_CREATE_INFO};
    si.referenceSpaceType = XR_REFERENCE_SPACE_TYPE_LOCAL;
    si.poseInReferenceSpace.orientation.w = 1.0f;
    if (!check(s, s.next.createReferenceSpace(s.handle, &si, &s.local), "xrCreateReferenceSpace(LOCAL)")) return false;
  }
  return true;
}

bool isRgbaFormat(int64_t f) { return f == DXGI_FORMAT_R8G8B8A8_UNORM_SRGB || f == DXGI_FORMAT_R8G8B8A8_UNORM; }

// sRGB first: Chromium's pixels (the paint and the canvas) are sRGB-encoded, and an _SRGB swapchain tells the
// compositor so (in a UNORM one most runtimes would read them as linear and show them washed out). On D3D11 the format
// of the data's own byte order first, so the upload copies without swapping.
int64_t pickFormat(const Session& s, Order order, const std::vector<int64_t>& have) {
  std::vector<int64_t> want;
  if (s.api == Api::D3D11) {
    if (order == Order::RGBA)
      want = {DXGI_FORMAT_R8G8B8A8_UNORM_SRGB, DXGI_FORMAT_B8G8R8A8_UNORM_SRGB, DXGI_FORMAT_R8G8B8A8_UNORM, DXGI_FORMAT_B8G8R8A8_UNORM};
    else
      want = {DXGI_FORMAT_B8G8R8A8_UNORM_SRGB, DXGI_FORMAT_R8G8B8A8_UNORM_SRGB, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R8G8B8A8_UNORM};
  } else {
    want = {GL_SRGB8_ALPHA8_, GL_RGBA8_};
  }
  for (int64_t f : want)
    for (int64_t h : have)
      if (f == h) return f;
  return 0;
}

void dropSwapchain(Session& s, Surface& surf) {
  if (surf.swapchain != XR_NULL_HANDLE) s.next.destroySwapchain(surf.swapchain);
  surf.swapchain = XR_NULL_HANDLE;
  surf.released = false;
  surf.width = surf.height = 0;
  surf.d3dImages.clear();
  surf.glImages.clear();
}

// A swapchain at this size for the surface (a new size makes a new one). False: skipped (too big) or the session is off.
bool ensureSwapchain(Session& s, Surface& surf, uint32_t w, uint32_t h) {
  if (surf.swapchain != XR_NULL_HANDLE && surf.width == w && surf.height == h) return true;
  if (w > s.maxWidth || h > s.maxHeight) {
    logOnce(std::string("frame_too_big_") + surf.name, std::string("session: a ") + std::to_string(w) + "x" + std::to_string(h) + " " + surf.name +
                                                          " frame is larger than the runtime's " + std::to_string(s.maxWidth) + "x" +
                                                          std::to_string(s.maxHeight) + " swapchain limit; frames that size are skipped");
    return false;
  }
  if (!ensureSpaces(s)) return false;
  dropSwapchain(s, surf);
  uint32_t count = 0;
  if (!check(s, s.next.enumerateSwapchainFormats(s.handle, 0, &count, nullptr), "xrEnumerateSwapchainFormats")) return false;
  std::vector<int64_t> formats(count);
  if (!check(s, s.next.enumerateSwapchainFormats(s.handle, count, &count, formats.data()), "xrEnumerateSwapchainFormats")) return false;
  formats.resize(count);
  surf.format = pickFormat(s, surf.order, formats);
  if (surf.format == 0) {
    s.off = true;
    logLine("session: the runtime offers no RGBA8 / BGRA8 swapchain format; the layer is off for this session");
    return false;
  }
  surf.swapRedBlue = s.api == Api::D3D11 && isRgbaFormat(surf.format) != (surf.order == Order::RGBA);
  XrSwapchainCreateInfo ci{XR_TYPE_SWAPCHAIN_CREATE_INFO};
  ci.usageFlags = XR_SWAPCHAIN_USAGE_SAMPLED_BIT | XR_SWAPCHAIN_USAGE_COLOR_ATTACHMENT_BIT | XR_SWAPCHAIN_USAGE_TRANSFER_DST_BIT;
  ci.format = surf.format;
  ci.sampleCount = 1;
  ci.width = w;
  ci.height = h;
  ci.faceCount = 1;
  ci.arraySize = 1;
  ci.mipCount = 1;
  if (!check(s, s.next.createSwapchain(s.handle, &ci, &surf.swapchain), "xrCreateSwapchain")) return false;
  if (!check(s, s.next.enumerateSwapchainImages(surf.swapchain, 0, &count, nullptr), "xrEnumerateSwapchainImages")) return false;
  if (s.api == Api::D3D11) {
    surf.d3dImages.assign(count, XrSwapchainImageD3D11KHR{XR_TYPE_SWAPCHAIN_IMAGE_D3D11_KHR});
    if (!check(s, s.next.enumerateSwapchainImages(surf.swapchain, count, &count, reinterpret_cast<XrSwapchainImageBaseHeader*>(surf.d3dImages.data())),
               "xrEnumerateSwapchainImages"))
      return false;
  } else {
    surf.glImages.assign(count, XrSwapchainImageOpenGLKHR{XR_TYPE_SWAPCHAIN_IMAGE_OPENGL_KHR});
    if (!check(s, s.next.enumerateSwapchainImages(surf.swapchain, count, &count, reinterpret_cast<XrSwapchainImageBaseHeader*>(surf.glImages.data())),
               "xrEnumerateSwapchainImages"))
      return false;
  }
  surf.width = w;
  surf.height = h;
  logLine(std::string("session: ") + surf.name + " swapchain " + std::to_string(w) + "x" + std::to_string(h) + ", format " + std::to_string(surf.format) +
          ", " + std::to_string(count) + " images");
  return true;
}

// The pixels as the swapchain wants them: D3D11 top-down (R/B swapped when the data's order is not the format's),
// OpenGL bottom-up (the spec puts a GL swapchain image's origin at its bottom-left; uploaded in the data's own order).
const uint8_t* prepared(Session& s, const Surface& surf, const uint8_t* src, uint32_t w, uint32_t h) {
  const size_t row = static_cast<size_t>(w) * 4;
  const bool flip = s.api == Api::OpenGL;
  if (!flip && !surf.swapRedBlue) return src;
  s.staging.resize(row * h);
  for (uint32_t y = 0; y < h; y++) {
    const uint8_t* in = src + row * y;
    uint8_t* out = s.staging.data() + row * (flip ? h - 1 - y : y);
    if (!surf.swapRedBlue) {
      std::memcpy(out, in, row);
      continue;
    }
    for (size_t i = 0; i < row; i += 4) {
      out[i] = in[i + 2];
      out[i + 1] = in[i + 1];
      out[i + 2] = in[i];
      out[i + 3] = in[i + 3];
    }
  }
  return s.staging.data();
}

void uploadGl(Session& s, GLuint texture, GLenum order, uint32_t w, uint32_t h, const uint8_t* px) {
  const Gl& gl = s.gl;
  GLint prevTex = 0, prevRow = 0, prevSkipRows = 0, prevSkipPixels = 0, prevAlign = 4, prevPbo = 0;
  gl.getIntegerv(GL_TEXTURE_BINDING_2D_, &prevTex);
  gl.getIntegerv(GL_UNPACK_ROW_LENGTH_, &prevRow);
  gl.getIntegerv(GL_UNPACK_SKIP_ROWS_, &prevSkipRows);
  gl.getIntegerv(GL_UNPACK_SKIP_PIXELS_, &prevSkipPixels);
  gl.getIntegerv(GL_UNPACK_ALIGNMENT_, &prevAlign);
  // A pixel-unpack buffer the app left bound would turn our pointer into an offset into it.
  if (gl.bindBuffer) gl.getIntegerv(GL_PIXEL_UNPACK_BUFFER_BINDING_, &prevPbo);
  if (prevPbo) gl.bindBuffer(GL_PIXEL_UNPACK_BUFFER_, 0);
  gl.pixelStorei(GL_UNPACK_ROW_LENGTH_, 0);
  gl.pixelStorei(GL_UNPACK_SKIP_ROWS_, 0);
  gl.pixelStorei(GL_UNPACK_SKIP_PIXELS_, 0);
  gl.pixelStorei(GL_UNPACK_ALIGNMENT_, 4);
  gl.bindTexture(GL_TEXTURE_2D_, texture);
  gl.texSubImage2D(GL_TEXTURE_2D_, 0, 0, 0, static_cast<GLsizei>(w), static_cast<GLsizei>(h), order, GL_UNSIGNED_BYTE_, px);
  gl.bindTexture(GL_TEXTURE_2D_, static_cast<GLuint>(prevTex));
  gl.pixelStorei(GL_UNPACK_ROW_LENGTH_, prevRow);
  gl.pixelStorei(GL_UNPACK_SKIP_ROWS_, prevSkipRows);
  gl.pixelStorei(GL_UNPACK_SKIP_PIXELS_, prevSkipPixels);
  gl.pixelStorei(GL_UNPACK_ALIGNMENT_, prevAlign);
  if (prevPbo) gl.bindBuffer(GL_PIXEL_UNPACK_BUFFER_, static_cast<GLuint>(prevPbo));
}

// `px` (top-down, the surface's byte order, w*h*4) into the surface's next image. Inside xrEndFrame, so on the thread
// and with the guarantees the app gives for its own frame submission.
void upload(Session& s, Surface& surf, std::unique_ptr<GlContextScope>& scope, const uint8_t* px, uint32_t w, uint32_t h) {
  if (!glReady(s, scope)) return;
  if (!ensureSwapchain(s, surf, w, h)) return;
  uint32_t index = 0;
  XrSwapchainImageAcquireInfo ai{XR_TYPE_SWAPCHAIN_IMAGE_ACQUIRE_INFO};
  if (!check(s, s.next.acquireSwapchainImage(surf.swapchain, &ai, &index), "xrAcquireSwapchainImage")) return;
  XrSwapchainImageWaitInfo wi{XR_TYPE_SWAPCHAIN_IMAGE_WAIT_INFO};
  wi.timeout = XR_INFINITE_DURATION;
  if (!check(s, s.next.waitSwapchainImage(surf.swapchain, &wi), "xrWaitSwapchainImage")) return;
  const uint8_t* data = prepared(s, surf, px, w, h);
  if (s.api == Api::D3D11) {
    ID3D11DeviceContext* ctx = nullptr;
    s.device->GetImmediateContext(&ctx);
    if (ctx) {
      ctx->UpdateSubresource(surf.d3dImages.at(index).texture, 0, nullptr, data, w * 4, w * h * 4);
      ctx->Release();
    }
  } else {
    uploadGl(s, surf.glImages.at(index).image, surf.order == Order::RGBA ? GL_RGBA_ : GL_BGRA_, w, h, data);
  }
  XrSwapchainImageReleaseInfo ri{XR_TYPE_SWAPCHAIN_IMAGE_RELEASE_INFO};
  if (!check(s, s.next.releaseSwapchainImage(surf.swapchain, &ri), "xrReleaseSwapchainImage")) return;
  if (!surf.released) logLine(std::string("session: the ") + surf.name + " is up");
  surf.released = true;
}

// The newest frame of a stream (if any) into its surface.
void uploadStream(Session& s, Surface& surf, Stream stream, std::unique_ptr<GlContextScope>& scope) {
  if (!panelPipeTake(stream, s.pixels, s.pixelsW, s.pixelsH)) return;
  upload(s, surf, scope, s.pixels.data(), s.pixelsW, s.pixelsH);
}

// D7.5.11 (0.5.2): a side-by-side video frame's edges softened in place before its upload. In each eye's half (`half`
// columns for the left eye, the rest for the right, as the window quads cut it), the alpha ramps linearly from 0 at
// each of the four edges to 1 over n = round(feather * half) pixels; R, G, B and A alike, since the pixels are
// premultiplied (a faded pixel is darker, never greyer), and a pixel in a side ramp and a top or bottom ramp gets the
// product. Only ramp pixels are touched. `px` is the layer's own buffer (panelPipeTake swapped it out of the inbox,
// and the reader never hands it back as a frame), edited before the runtime sees a byte of it.
void featherEdges(uint8_t* px, uint32_t w, uint32_t h, float feather) {
  const uint32_t half = w / 2;
  const uint32_t n = static_cast<uint32_t>(std::lround(feather * static_cast<float>(half)));
  if (n == 0 || half == 0 || h == 0) return;
  // The ramp in 8.8 fixed point: pixel k from an edge (its centre k + 0.5 pixels in) keeps (k + 0.5) / n of itself;
  // 256 = untouched, exact in `scale`.
  std::vector<uint32_t> ramp(n);
  for (uint32_t k = 0; k < n; k++) ramp[k] = static_cast<uint32_t>(std::lround((static_cast<float>(k) + 0.5f) / static_cast<float>(n) * 256.0f));
  const auto scale = [](uint8_t* p, uint32_t m) {
    for (int i = 0; i < 4; i++) p[i] = static_cast<uint8_t>((static_cast<uint32_t>(p[i]) * m + 128u) >> 8);
  };
  const size_t rowBytes = static_cast<size_t>(w) * 4;
  for (uint32_t y = 0; y < h; y++) {
    uint32_t ay = 256;
    if (y < n) ay = ramp[y];
    if (h - 1 - y < n) ay = (ay * ramp[h - 1 - y]) >> 8;
    uint8_t* line = px + rowBytes * y;
    for (int e = 0; e < 2; e++) {
      const uint32_t x0 = e == 0 ? 0u : half, ew = e == 0 ? half : w - half;
      if (ay < 256) {
        // A row in a top or bottom ramp: every pixel of this eye's half, the side ramps on top of it.
        for (uint32_t x = 0; x < ew; x++) {
          uint32_t a = ay;
          if (x < n) a = (a * ramp[x]) >> 8;
          if (ew - 1 - x < n) a = (a * ramp[ew - 1 - x]) >> 8;
          scale(line + static_cast<size_t>(x0 + x) * 4, a);
        }
        continue;
      }
      // Any other row: the side ramps only (the left one, then the right; both when a half is under 2 n wide).
      for (uint32_t k = 0; k < n && k < ew; k++) scale(line + static_cast<size_t>(x0 + k) * 4, ramp[k]);
      for (uint32_t k = 0; k < n && k < ew; k++) scale(line + static_cast<size_t>(x0 + ew - 1 - k) * 4, ramp[k]);
    }
  }
}

// D10.2: the recv ring theater reads when the control names one ("video": {"ring": <token>}; frame_ring.h): opened
// once the helper has made it (retried every second while it is missing), dropped on a control without it or with
// another token (a disconnect resets the control, so it goes with the companion), and closed when the helper stops
// touching it for 3 s (so its name can go; tried again every second).
constexpr uint64_t kVideoRingRetryMs = 1000;

void videoRingTick(Session& s, const Control& c) {
  const uint64_t now = GetTickCount64();
  if (c.videoRing != s.videoRingToken) {
    if (s.videoRing || !s.videoRingToken.empty())
      logLine(c.videoRing.empty() ? std::string("video: recv ring released; theater takes CVO2 frames from the pipe") : "video: recv ring token changed to '" + c.videoRing + "'");
    s.videoRing.reset();
    s.videoRingToken = c.videoRing;
    s.videoRingRetryAt = 0;
    s.videoRingFrameAt = 0;
    s.videoRingWaitLogged = false;
    s.videoRingFirstFrame = true;
  }
  if (s.videoRingToken.empty()) return;
  if (s.videoRing) {
    if (s.videoRing->producerAlive()) return;
    logLine("video: the recv ring's producer (pid " + std::to_string(s.videoRing->producerPid()) + ") has not touched it for 3 s: closed; " +
            std::to_string(s.videoRing->taken()) + " frames taken, " + std::to_string(s.videoRing->skipped()) + " skipped, " + std::to_string(s.videoRing->lapped()) +
            " lapped; waiting for it again");
    s.videoRing.reset();
    s.videoRingRetryAt = now + kVideoRingRetryMs;
    return;
  }
  if (now < s.videoRingRetryAt) return;
  s.videoRingRetryAt = now + kVideoRingRetryMs;
  std::string why;
  bool missing = false;
  s.videoRing = RingConsumer::open("recv", s.videoRingToken, why, missing);
  if (s.videoRing && !s.videoRing->producerAlive()) {
    // A ring left behind (its producer gone, something else still holding the name): not this one.
    s.videoRing.reset();
    missing = true;
    why = "the ring is there but its producer is not";
  }
  if (s.videoRing) {
    logLine("video: recv ring '" + s.videoRingToken + "' open: up to " + std::to_string(s.videoRing->maxWidth()) + "x" + std::to_string(s.videoRing->maxHeight()) +
            " BGRA, producer pid " + std::to_string(s.videoRing->producerPid()) + (s.videoRing->writable() ? "" : " (header read-only: the producer may lap this side)"));
    s.videoRingWaitLogged = false;
    return;
  }
  if (missing) {
    if (!s.videoRingWaitLogged) logLine("video: waiting for the helper's recv ring '" + s.videoRingToken + "' (" + why + "); trying every second");
    s.videoRingWaitLogged = true;
    return;
  }
  logOnce("video_ring_" + s.videoRingToken + ":" + why, "video: recv ring '" + s.videoRingToken + "' cannot be used: " + why + "; trying every second");
}

// D10.2: a live video picture. From the ring: a frame within kPanelHideAfterMs, or a producer still heartbeating (a
// paused stream keeps its last picture; a dead helper hides theater within 3 s, as a dead companion does); without a
// ring, the pipe's rule.
bool videoLive(const Session& s) {
  if (!s.videoRingToken.empty()) {
    if (s.videoRing && s.videoRing->producerAlive()) return true;
    return s.videoRingFrameAt != 0 && GetTickCount64() - s.videoRingFrameAt < static_cast<uint64_t>(kPanelHideAfterMs);
  }
  return panelPipeLive(Stream::Video);
}

// The newest video frame (if any) into its surface, its edges feathered first when the control asks and the picture
// is side by side (D7.5.11; the mono screen keeps hard edges). Applied to every frame taken: each upload is a fresh
// frame from the companion (it re-sends a still picture every 2 s), never one the runtime already holds. D10.2: with a
// recv ring named, the frame comes from it (the pipe's video inbox is drained, not shown); its pixels are BGRA where
// CVO2's are RGBA, so the video surface takes its source's order and is re-made at a switch (the panel has always
// been BGRA, so both orders are proven paths on every rig). A frame may be any size up to the ring's maximum: a new
// size makes a new swapchain, as a CVO2 size change always has (ensureSwapchain).
void uploadVideo(Session& s, const Control& c, std::unique_ptr<GlContextScope>& scope) {
  const bool ring = !s.videoRingToken.empty();
  if (ring) {
    panelPipeTake(Stream::Video, s.pixels, s.pixelsW, s.pixelsH);
    int64_t ptsUs = 0;
    if (!s.videoRing || !s.videoRing->take(s.pixels, s.pixelsW, s.pixelsH, ptsUs)) return;
    s.videoRingFrameAt = GetTickCount64();
    if (s.videoRingFirstFrame) {
      s.videoRingFirstFrame = false;
      logLine("video: first ring frame " + std::to_string(s.pixelsW) + "x" + std::to_string(s.pixelsH) + ", " + std::to_string((ringNowUs() - ptsUs) / 1000) + " ms old");
    }
  } else if (!panelPipeTake(Stream::Video, s.pixels, s.pixelsW, s.pixelsH)) {
    return;
  }
  const Order want = ring ? Order::BGRA : Order::RGBA;
  if (s.video.order != want) {
    if (!glReady(s, scope)) return;
    dropSwapchain(s, s.video);
    s.video.order = want;
  }
  const bool feather = c.feather > 0.0f && c.sbs && s.pixelsW >= 2 && s.pixels.size() >= static_cast<size_t>(s.pixelsW) * s.pixelsH * 4;
  if (feather) featherEdges(s.pixels.data(), s.pixelsW, s.pixelsH, c.feather);
  s.videoFeather = feather ? c.feather : 0.0f;
  upload(s, s.video, scope, s.pixels.data(), s.pixelsW, s.pixelsH);
}

// The shade at `level` / kShadeLevels alpha, premultiplied black (0, 0, 0, a): only when the level changed.
void uploadShade(Session& s, int level, std::unique_ptr<GlContextScope>& scope) {
  if (level == s.shadeLevel && s.shade.released) return;
  std::array<uint8_t, kShadeSide * kShadeSide * 4> px{};
  const auto a = static_cast<uint8_t>((level * 255 + kShadeLevels / 2) / kShadeLevels);
  for (size_t i = 3; i < px.size(); i += 4) px[i] = a;
  upload(s, s.shade, scope, px.data(), kShadeSide, kShadeSide);
  if (s.shade.released) s.shadeLevel = level;
}

// ---- the stereo window (D7.4.5) ---------------------------------------------------------------------------------------
//
// A side-by-side picture is the sender's two eye renders, each cropped: each half is what one of the sender's eyes
// rendered. Since 0.5.1 (D7.5.2) the control's "eyes" say which crop of which fov and render each half is, and the
// window is placed from that (exact for any pair of headsets and any crop rule; the layer camera crops about the
// eye's optical axis since D7.5.8, eye_crop.h). Without them the picture is taken for VPX's own "both eyes" preview
// (the screen capture, or a 0.5.0 camera), which VPX 10.8.0 (Player::PrepareVideoBuffers, ShrinkPreview off) fills
// with a CENTRE CROP of that eye's whole
// render, cut to the half's aspect and scaled to it: render w x h, half aspect outAr; ar = w / h > outAr crops the
// sides (fw = h * outAr, x = (w - fw) / 2, full height), else top and bottom (fh = w / outAr, y = (h - fh) / 2, full
// width). The eye render covers that eye's frustum, which is asymmetric (wider on the outer side), so the render's
// pixel centre is not straight ahead and is not the same direction for the two eyes. Two quads at one pose (D7.4 ..
// D7.4.4) therefore added a crossed disparity of that asymmetry and showed the playfield's own disparities at about
// half their angle: it did not fuse at normal convergence (the owner, 2026-11-02: "if I cross my eyes ... there is a
// point where it is in the right position").
//
// So each half is shown as a WINDOW: one quad per eye, placed so that every pixel is seen from the receiver's eye in
// the direction the sender's eye rendered it. Derivation, in one eye's frame (+X right, +Y up, -Z ahead):
//   1. A perspective render with fov tangents (tL, tR, tD, tU) (OpenXR angleLeft / angleDown are negative, so tL, tD
//      are) maps pixel column u in [0, w] linearly to the tangent tL + (u / w) (tR - tL), and rows likewise to
//      tD .. tU. That is exact: on a plane perpendicular to the axis, tangent is linear in position.
//   2. VPX's crop (x, y, fw, fh) is therefore the tangent rect tL' = tL + (x / w)(tR - tL), tR' = tL + ((x + fw) / w)
//      (tR - tL), tD' = tD + (y / h)(tU - tD), tU' = tD + ((y + fh) / h)(tU - tD). The crop is centred, so whether a
//      render's row 0 is its top (D3D) or bottom (GL) does not matter.
//   3. A quad at distance D on the eye's -Z axis, centred at (D cx, D cy) with cx = (tL' + tR') / 2, cy = (tD' + tU')
//      / 2, sized D (tR' - tL') x D (tU' - tD'), puts the crop's pixel (u, v) at tangent (tL' + u (tR' - tL'), ...)
//      from the eye: the direction the sender's eye rendered it. Each eye sees only its own quad (eyeVisibility), so
//      both eyes get the sender's rays, and the playfield fuses where it stood for the sender: life size. D is free
//      (kScreenDistanceM); the scale S (Control::theaterScale, 1 by default) multiplies the quad's size and centre
//      offset together, which scales the picture's angles about the eye's axis.
//   4. Into LOCAL: the eye's pose in head space (xrLocateViews in VIEW space at the recentre: about ±IPD / 2 in x,
//      identity orientation on parallel-view headsets) then the recentre's head position and frame R_f (the head's
//      yaw then pitch, never its roll, as the mono screen: D7.4.7). Position = head + R_f (eye + R_eye (S D cx, S D
//      cy, -D)); orientation = R_f R_eye; size =
//      (S D (tR' - tL'), S D (tU' - tD')).
// Assumptions, without the control's eyes: the sender's eyes had the receiver's fov and render aspect (the same headset
// model on both ends makes it exact), and the receiver's head stays about where it was at the recentre (the window is
// fixed in the room, so moving the head moves the eyes against it, as with a real window).
// Fallbacks, never dark: no fov from VPX → the fov xrLocateViews gave; neither → ±45° each way; no eye poses → ±0.0315 m.
//
// The frame (0.5.2: D7.5.9, D7.5.10, D7.5.11; the owner on 0.2.34, 2026-11-04): with the picture fused (the pattern's
// grids coincide, the table fuses), the WINDOW'S FRAME still doubled at its edges. Step 3 puts the same tangent in
// each eye on the same pixel, so the frame's edge sits at one tangent in both eyes: zero disparity, a frame at
// infinity, while the eyes converge on the table about a metre away, three to four degrees of uncrossed disparity
// against it. Three controls act on that. Control::tuneDepthM places the frame at a distance (each eye's tangent rect
// shifted by -ex / D, toward the nose: the derivation is in placeWindows) and Control::tuneDyDeg lifts or lowers one
// eye's rect against the other's, both for the video and the calibration pattern, so the bench's sliders can be
// watched. The camera's `whole` (camera.cpp cropFor) sends the eye's whole render instead of a crop, so the frame
// falls where the sender's eye's own view ended, outside the part of the field both eyes share: no frame is left to
// double. Control::feather fades what remains of the frame into the black behind it (uploadVideo), so an edge that
// still doubles is a soft gradient rather than a line.

constexpr float kDegPerRad = 57.29578f;
constexpr float kFallbackHalfFovRad = 0.7853982f;  // 45°
constexpr float kFallbackHalfIpdM = 0.0315f;
constexpr float kFovMismatchRad = 0.01745329f;     // 1°
constexpr int kMaxWindowLogs = 20;                 // per session; a picture whose size keeps changing logs no more

XrQuaternionf quatMul(const XrQuaternionf& a, const XrQuaternionf& b) {
  return {a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y, a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x, a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
          a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z};
}

// v rotated by the unit quaternion q: v + w t + q.xyz x t, t = 2 q.xyz x v.
XrVector3f quatRotate(const XrQuaternionf& q, const XrVector3f& v) {
  const float tx = 2.0f * (q.y * v.z - q.z * v.y), ty = 2.0f * (q.z * v.x - q.x * v.z), tz = 2.0f * (q.x * v.y - q.y * v.x);
  return {v.x + q.w * tx + (q.y * tz - q.z * ty), v.y + q.w * ty + (q.z * tx - q.x * tz), v.z + q.w * tz + (q.x * ty - q.y * tx)};
}

bool fovUsable(const XrFovf& f) {
  const float lim = 1.553343f;  // 89°: a tangent beyond that is no picture
  const float a[4] = {f.angleLeft, f.angleRight, f.angleDown, f.angleUp};
  for (float v : a)
    if (!std::isfinite(v) || std::fabs(v) > lim) return false;
  return f.angleLeft < f.angleRight && f.angleDown < f.angleUp;
}

XrFovf fallbackFov() { return {-kFallbackHalfFovRad, kFallbackHalfFovRad, kFallbackHalfFovRad, -kFallbackHalfFovRad}; }

bool sameFov(const XrFovf& a, const XrFovf& b, float tol) {
  return std::fabs(a.angleLeft - b.angleLeft) <= tol && std::fabs(a.angleRight - b.angleRight) <= tol && std::fabs(a.angleUp - b.angleUp) <= tol &&
         std::fabs(a.angleDown - b.angleDown) <= tol;
}

std::string fmt(const char* f, double a = 0, double b = 0, double c = 0, double d = 0) {
  char buf[160];
  std::snprintf(buf, sizeof buf, f, a, b, c, d);
  return buf;
}

std::string fovText(const XrFovf& f) {
  return fmt("left %+.1f right %+.1f down %+.1f up %+.1f deg", f.angleLeft * kDegPerRad, f.angleRight * kDegPerRad, f.angleDown * kDegPerRad, f.angleUp * kDegPerRad);
}

// Every frame, before anything is dropped: each eye's fov and render size from the app's projection layer (VPX keeps
// rendering the receiver's own table in theater, so this stays current there too).
void noteProjection(Session& s, const XrFrameEndInfo& info) {
  // D7.6.2: the frame's shape for the session report (the layer types, then the projection's two image rects).
  s.lastLayerCount = info.layerCount;
  s.lastLayerTypeCount = 0;
  for (uint32_t i = 0; i < info.layerCount && s.lastLayerTypeCount < s.lastLayerTypes.size(); i++)
    s.lastLayerTypes[s.lastLayerTypeCount++] = info.layers[i] ? static_cast<int32_t>(info.layers[i]->type) : 0;
  for (uint32_t i = 0; i < info.layerCount; i++) {
    const XrCompositionLayerBaseHeader* l = info.layers[i];
    if (!l || l->type != XR_TYPE_COMPOSITION_LAYER_PROJECTION) continue;
    const auto* p = reinterpret_cast<const XrCompositionLayerProjection*>(l);
    if (p->viewCount < 2 || !p->views) return;
    for (size_t e = 0; e < 2; e++) {
      const XrFovf& f = p->views[e].fov;
      const XrExtent2Di& r = p->views[e].subImage.imageRect.extent;
      if (!s.appViewsSeen || !sameFov(f, s.appFov[e], 1e-4f) || r.width != s.appRect[e].width || r.height != s.appRect[e].height) s.windowDirty = true;
      s.appFov[e] = f;
      s.appRect[e] = r;
      s.lastViewImage[e] = p->views[e].subImage;
    }
    s.appViewsSeen = true;
    s.lastViewsSeen = true;
    return;
  }
}

// At the recentre: each eye's pose relative to the head and the runtime's fov for it.
void locateEyes(Session& s, XrTime when) {
  s.eyesLocated = false;
  s.windowDirty = true;
  if (!s.next.locateViews) {
    logOnce("views_missing", "theater: xrLocateViews is not available below this layer; the stereo window assumes eyes 63 mm apart");
    return;
  }
  XrViewLocateInfo li{XR_TYPE_VIEW_LOCATE_INFO};
  li.viewConfigurationType = XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO;
  li.displayTime = when;
  li.space = s.view;
  XrViewState vs{XR_TYPE_VIEW_STATE};
  std::array<XrView, 2> v{};
  for (XrView& x : v) x = XrView{XR_TYPE_VIEW};
  uint32_t n = 0;
  const XrResult r = s.next.locateViews(s.handle, &li, &vs, static_cast<uint32_t>(v.size()), &n, v.data());
  if (XR_FAILED(r) || n < 2) {
    logOnce("views_failed", "theater: xrLocateViews failed (" + (XR_FAILED(r) ? resultName(s.next, s.instance, r) : std::to_string(n) + " view(s)") +
                                "); the stereo window assumes eyes 63 mm apart");
    return;
  }
  for (size_t e = 0; e < 2; e++) {
    const float side = e == 0 ? -1.0f : 1.0f;
    s.eyePose[e].position = (vs.viewStateFlags & XR_VIEW_STATE_POSITION_VALID_BIT) ? v[e].pose.position : XrVector3f{side * kFallbackHalfIpdM, 0.0f, 0.0f};
    XrQuaternionf q{0.0f, 0.0f, 0.0f, 1.0f};
    if (vs.viewStateFlags & XR_VIEW_STATE_ORIENTATION_VALID_BIT) {
      // Renormalised (our quads must carry unit quaternions or xrEndFrame refuses them); a degenerate one is ignored.
      const XrQuaternionf& o = v[e].pose.orientation;
      const float len = std::sqrt(o.x * o.x + o.y * o.y + o.z * o.z + o.w * o.w);
      if (std::isfinite(len) && len > 0.5f) q = {o.x / len, o.y / len, o.z / len, o.w / len};
    }
    s.eyePose[e].orientation = q;
    if (!std::isfinite(s.eyePose[e].position.x) || !std::isfinite(s.eyePose[e].position.y) || !std::isfinite(s.eyePose[e].position.z) ||
        std::fabs(s.eyePose[e].position.x) > 0.2f)
      s.eyePose[e].position = {side * kFallbackHalfIpdM, 0.0f, 0.0f};
    s.locatedFov[e] = v[e].fov;
  }
  s.eyesLocated = true;
  if (s.appViewsSeen)
    for (size_t e = 0; e < 2; e++)
      if (fovUsable(s.appFov[e]) && fovUsable(s.locatedFov[e]) && !sameFov(s.appFov[e], s.locatedFov[e], kFovMismatchRad))
        logOnce("fov_differs", std::string("theater: the ") + (e == 0 ? "left" : "right") + " eye's fov in VPX's frame (" + fovText(s.appFov[e]) +
                                   ") differs from xrLocateViews' (" + fovText(s.locatedFov[e]) + "); the stereo window uses VPX's");
}

// Steps 1 and 2 above for eye `e` of a picture whose eye is `outAr` wide per unit of height. With `sender` (D7.5.2, the
// control's eyes): the sender's fov, render and crop as they are. Without: the fov (VPX's, else xrLocateViews', else
// assumed), the render size, VPX's centre crop and the crop's tangent rect. placeWindows places the quads from it;
// the calibration pattern (D7.6.1) is drawn from the same numbers, always without a sender (it measures this headset).
EyeCrop eyeCrop(const Session& s, size_t e, float outAr, const EyeGeometry* sender) {
  EyeCrop c;
  if (sender) {
    c.fov = {sender->fov[0], sender->fov[1], sender->fov[2], sender->fov[3]};
    c.fovFrom = "the sender";
    c.rectKnown = true;
    c.w = static_cast<float>(sender->render[0]), c.h = static_cast<float>(sender->render[1]);
    c.fw = static_cast<float>(sender->rect[2]), c.fh = static_cast<float>(sender->rect[3]);
    // The rect's y runs from the top; the tangent rows (step 1) run from the bottom, tD .. tU.
    c.x = static_cast<float>(sender->rect[0]), c.y = c.h - static_cast<float>(sender->rect[1]) - c.fh;
    const float tL = std::tan(c.fov.angleLeft), tR = std::tan(c.fov.angleRight), tD = std::tan(c.fov.angleDown), tU = std::tan(c.fov.angleUp);
    c.l = tL + (c.x / c.w) * (tR - tL), c.r = tL + ((c.x + c.fw) / c.w) * (tR - tL);
    c.d = tD + (c.y / c.h) * (tU - tD), c.u = tD + ((c.y + c.fh) / c.h) * (tU - tD);
    const float ar = c.fw / (c.fh > 0.0f ? c.fh : 1.0f);
    if (std::fabs(ar - outAr) > 0.03f * outAr)
      logOnce("sender_aspect", fmt("theater: the sender's crop is %.3f wide per unit of height but the picture's eye is %.3f: the window keeps the crop's angles", ar, outAr));
    return c;
  }
  c.fov = fallbackFov();
  if (s.appViewsSeen && fovUsable(s.appFov[e])) c.fov = s.appFov[e], c.fovFrom = "VPX's frame";
  else if (s.eyesLocated && fovUsable(s.locatedFov[e])) c.fov = s.locatedFov[e], c.fovFrom = "xrLocateViews";
  else logOnce("fov_assumed", "theater: no field of view from VPX's frame or xrLocateViews; the stereo window assumes 45 degrees each way");
  const float tL = std::tan(c.fov.angleLeft), tR = std::tan(c.fov.angleRight), tD = std::tan(c.fov.angleDown), tU = std::tan(c.fov.angleUp);
  // The render's size: VPX's (only its aspect matters); unknown → square pixels in tangent space.
  c.rectKnown = s.appViewsSeen && s.appRect[e].width > 0 && s.appRect[e].height > 0;
  c.w = c.rectKnown ? static_cast<float>(s.appRect[e].width) : (tR - tL) * 1000.0f;
  c.h = c.rectKnown ? static_cast<float>(s.appRect[e].height) : (tU - tD) * 1000.0f;
  // VPX's crop, ShrinkPreview off (see above).
  c.x = 0.0f, c.y = 0.0f, c.fw = c.w, c.fh = c.h;
  if (c.w / c.h > outAr) c.fw = c.h * outAr, c.x = (c.w - c.fw) * 0.5f;
  else c.fh = c.w / outAr, c.y = (c.h - c.fh) * 0.5f;
  c.l = tL + (c.x / c.w) * (tR - tL), c.r = tL + ((c.x + c.fw) / c.w) * (tR - tL);
  c.d = tD + (c.y / c.h) * (tU - tD), c.u = tD + ((c.y + c.fh) / c.h) * (tU - tD);
  return c;
}

// The two eye quads for a side-by-side picture of picW x picH (each eye picW / 2 wide), at scale `scale`; `sender` is
// the control's two eyes (D7.5.2) or null; `depthM` and `dyDeg` (left, right) are the control's tune (D7.5.9 / D7.6.10,
// 0.5.2: 0 = the frame at infinity, no offset: the placement of 0.5.1).
void placeWindows(Session& s, uint32_t picW, uint32_t picH, float scale, const EyeGeometry* sender, float depthM, const float dyDeg[2]) {
  s.windowDirty = false;
  s.windowW = picW, s.windowH = picH, s.windowScale = scale;
  s.windowDepthM = depthM;
  s.windowDyDeg = {dyDeg[0], dyDeg[1]};
  s.windowEyesKnown = sender != nullptr;
  if (sender) s.windowEyes = {sender[0], sender[1]};
  const float outAr = static_cast<float>(picW / 2) / static_cast<float>(picH > 0 ? picH : 1);
  const float D = kScreenDistanceM, SD = scale * kScreenDistanceM;
  std::string eyes[2];
  for (size_t e = 0; e < 2; e++) {
    const EyeCrop c = eyeCrop(s, e, outAr, sender ? &sender[e] : nullptr);
    s.windowCrop[e] = c;
    const XrFovf& f = c.fov;
    const char* fovFrom = c.fovFrom;
    XrPosef eye{};
    eye.orientation = {0.0f, 0.0f, 0.0f, 1.0f};
    eye.position = {(e == 0 ? -1.0f : 1.0f) * kFallbackHalfIpdM, 0.0f, 0.0f};
    if (s.eyesLocated) eye = s.eyePose[e];
    const bool rectKnown = c.rectKnown;
    const float w = c.w, h = c.h, x = c.x, y = c.y, fw = c.fw, fh = c.fh;
    // D7.5.9: the frame at depth D. A frame edge at x = X in head space, D ahead, is seen by an eye at x = ex at the
    // tangent (X - ex) / D. The placement above shows the edge at one tangent t in both eyes (X = t D, D infinite);
    // to put it at D the eye's tangent becomes t - ex / D. The left eye (ex < 0) moves its rect right, toward the
    // nose, the right eye left: an uncrossed disparity of IPD / D, the frame at D. D7.6.10: the vertical offset
    // moves eye e's rect up (positive) or down by dyDeg[e]. A shift moves the quad's centre only (size is a
    // difference of tangents), so every pixel keeps its angular size.
    const float shiftX = depthM > 0.0f ? -eye.position.x / depthM : 0.0f;
    const float shiftY = std::tan(dyDeg[e] / kDegPerRad);
    const float l = c.l + shiftX, r = c.r + shiftX, d = c.d + shiftY, u = c.u + shiftY;
    const float cx = (l + r) * 0.5f, cy = (d + u) * 0.5f;
    const XrVector3f onAxis = quatRotate(eye.orientation, {SD * cx, SD * cy, -D});
    const XrVector3f inHead = {eye.position.x + onAxis.x, eye.position.y + onAxis.y, eye.position.z + onAxis.z};
    const XrVector3f inLocal = quatRotate(s.theaterFrame, inHead);
    s.windowPose[e].position = {s.theaterHead.x + inLocal.x, s.theaterHead.y + inLocal.y, s.theaterHead.z + inLocal.z};
    s.windowPose[e].orientation = quatMul(s.theaterFrame, eye.orientation);
    s.windowSize[e] = {SD * (r - l), SD * (u - d)};
    eyes[e] = std::string(e == 0 ? "left" : "right") + " eye: fov " + fovText(f) + " (" + fovFrom + ")" + fmt(", eye at x %+.4f y %+.4f z %+.4f m", eye.position.x, eye.position.y, eye.position.z) +
              (rectKnown ? fmt(", render %.0fx%.0f", w, h) : std::string(", render size unknown")) + fmt(", crop %.0fx%.0f at %.0f,%.0f", fw, fh, x, y) +
              fmt(", quad %.2f x %.2f m", s.windowSize[e].width, s.windowSize[e].height) + fmt(" centred %+.2f, %+.2f m off the eye's axis", SD * cx, SD * cy);
  }
  const XrVector3f a = s.eyesLocated ? s.eyePose[0].position : XrVector3f{-kFallbackHalfIpdM, 0.0f, 0.0f};
  const XrVector3f b = s.eyesLocated ? s.eyePose[1].position : XrVector3f{kFallbackHalfIpdM, 0.0f, 0.0f};
  const float ipd = std::sqrt((b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y) + (b.z - a.z) * (b.z - a.z));
  const std::string line = "theater: stereo window, scale " + fmt("%.2f", scale) + (scale == 1.0f ? " (life size)" : "") + ", " + fmt("%.2f", D) +
                           " m ahead, video eye " + std::to_string(picW / 2) + "x" + std::to_string(picH) + (sender ? ", crop from the sender" : "") + ", eyes from " +
                           (s.eyesLocated ? "xrLocateViews" : "assumed") + fmt(", IPD %.1f mm", ipd * 1000.0f) +
                           (depthM > 0.0f ? fmt(", window depth %.2f m", depthM) : std::string()) +
                           (dyDeg[0] != 0.0f || dyDeg[1] != 0.0f ? fmt(", vertical offset left %+.1f deg right %+.1f deg", dyDeg[0], dyDeg[1]) : std::string()) +
                           "; " + eyes[0] + "; " + eyes[1];
  if (line == s.windowLog) return;
  s.windowLog = line;
  if (s.windowLogs < kMaxWindowLogs) {
    s.windowLogs++;
    logLine(line);
  } else {
    logOnce("window_log_limit", "theater: the stereo window keeps changing (the video's size, most likely); further changes are not logged");
  }
}

// ---- the calibration pattern (D7.6.1) ---------------------------------------------------------------------------------
//
// On control "test": "pattern", theater shows a side-by-side picture the layer draws itself instead of the companion's
// feed (no companion frames needed): in each eye, lines at known angles from that eye's axis, drawn with exactly the
// geometry theater assumes for a sender (eyeCrop: the fov and render size of VPX's frame, VPX's centre crop to the
// picture's aspect) and placed by placeWindows like any side-by-side picture, at Control::theaterScale. If the stereo
// window is right, a pixel drawn at angle a is seen at angle a from its eye, so the two grids land on each other (one
// grid, at infinity); a doubled line at a labelled angle measures the error there. Vertical lines at a horizontal angle
// atan(tx) of k * 5 degrees, horizontal lines at a vertical angle atan(ty) of k * 5 degrees (every 10 thicker and
// labelled along the eye's axis), circles at 10 and 20 degrees from the axis and a cross on it in the eye's colour
// (left warm, right cool), and a large L / R in the eye's outer top corner. Drawn on the render thread when its
// geometry changes (at most once a second; about 2 Mpixel, a few ms), uploaded once, the pixels then freed.

constexpr uint32_t kPatternEyeH = 1024;
constexpr double kPatternEyeMinW = 256.0, kPatternEyeMaxW = 2048.0;
constexpr uint64_t kPatternRedrawMs = 1000;

struct Rgb {
  uint8_t r, g, b;
};
constexpr Rgb kPatternBack{18, 18, 22};
constexpr Rgb kPatternGrid5{84, 84, 92};
constexpr Rgb kPatternGrid10{205, 205, 205};
constexpr Rgb kPatternText{240, 240, 240};
constexpr Rgb kPatternEye[2] = {{255, 136, 0}, {0, 168, 255}};  // left warm (orange), right cool (blue)

// A 5x7 font for the labels: '0'-'9', '-', 'L', 'R'; bit 4 of each row is its leftmost column.
const uint8_t* glyph(char ch) {
  static const uint8_t digits[10][7] = {
      {0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E}, {0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E}, {0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F},
      {0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E}, {0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02}, {0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E},
      {0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E}, {0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08}, {0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E},
      {0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C}};
  static const uint8_t minus[7] = {0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00};
  static const uint8_t letterL[7] = {0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F};
  static const uint8_t letterR[7] = {0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11};
  if (ch >= '0' && ch <= '9') return digits[ch - '0'];
  if (ch == '-') return minus;
  if (ch == 'L') return letterL;
  if (ch == 'R') return letterR;
  return nullptr;
}

// One eye's half of the RGBA picture (top-down): columns x0 .. x0 + w of rows 0 .. h, the whole picture `stride` wide.
struct EyeCanvas {
  uint8_t* px;
  uint32_t stride;
  int32_t x0, w, h;
  void fill(int32_t x, int32_t y, int32_t fw, int32_t fh, Rgb c) const {
    const int32_t xa = x < 0 ? 0 : x, ya = y < 0 ? 0 : y;
    const int32_t xb = x + fw > w ? w : x + fw, yb = y + fh > h ? h : y + fh;
    if (xa >= xb || ya >= yb) return;
    for (int32_t yy = ya; yy < yb; yy++) {
      uint8_t* p = px + (static_cast<size_t>(yy) * stride + static_cast<size_t>(x0 + xa)) * 4;
      for (int32_t xx = xa; xx < xb; xx++, p += 4) p[0] = c.r, p[1] = c.g, p[2] = c.b, p[3] = 255;
    }
  }
};

int32_t textWidth(const std::string& t, int32_t scale) { return t.empty() ? 0 : static_cast<int32_t>(t.size()) * 6 * scale - scale; }

void drawText(const EyeCanvas& cv, int32_t x, int32_t y, const std::string& t, int32_t scale, Rgb c) {
  for (const char ch : t) {
    if (const uint8_t* g = glyph(ch)) {
      for (int32_t row = 0; row < 7; row++)
        for (int32_t col = 0; col < 5; col++)
          if ((g[row] >> (4 - col)) & 1) cv.fill(x + col * scale, y + row * scale, scale, scale, c);
    }
    x += 6 * scale;
  }
}

int32_t pixel(float v) { return static_cast<int32_t>(std::lround(v)); }

// Eye `e` of the pattern for the crop `c` (its tangent rect: columns from c.l to c.r, rows from c.u at the top to c.d).
void drawPatternEye(const EyeCanvas& cv, const EyeCrop& c, size_t e) {
  const int32_t W = cv.w, H = cv.h;
  const float spanX = c.r - c.l, spanY = c.u - c.d;
  cv.fill(0, 0, W, H, kPatternBack);
  if (!(spanX > 0.0f) || !(spanY > 0.0f)) return;
  const auto colOf = [&](float t) { return (t - c.l) / spanX * static_cast<float>(W); };
  const auto rowOf = [&](float t) { return (c.u - t) / spanY * static_cast<float>(H); };
  const auto tanDeg = [](float deg) { return std::tan(deg / kDegPerRad); };
  const Rgb eye = kPatternEye[e];
  const float minX = std::atan(c.l) * kDegPerRad, maxX = std::atan(c.r) * kDegPerRad;
  const float minY = std::atan(c.d) * kDegPerRad, maxY = std::atan(c.u) * kDegPerRad;
  // The grid: every 5 degrees, every 10 thicker, the axis thickest.
  for (int k = static_cast<int>(std::ceil(minX / 5.0f)); static_cast<float>(k) * 5.0f <= maxX; k++) {
    const bool ten = k % 2 == 0;
    const int32_t t = k == 0 ? 3 : ten ? 2 : 1;
    cv.fill(pixel(colOf(tanDeg(static_cast<float>(k) * 5.0f)) - 0.5f * static_cast<float>(t)), 0, t, H, ten ? kPatternGrid10 : kPatternGrid5);
  }
  for (int k = static_cast<int>(std::ceil(minY / 5.0f)); static_cast<float>(k) * 5.0f <= maxY; k++) {
    const bool ten = k % 2 == 0;
    const int32_t t = k == 0 ? 3 : ten ? 2 : 1;
    cv.fill(0, pixel(rowOf(tanDeg(static_cast<float>(k) * 5.0f)) - 0.5f * static_cast<float>(t)), W, t, ten ? kPatternGrid10 : kPatternGrid5);
  }
  // The circles at 10 and 20 degrees from the axis, 0.6 degrees thick: bands of tangent radius, per pixel.
  float lo2[2], hi2[2];
  const float ring[2] = {10.0f, 20.0f};
  for (int i = 0; i < 2; i++) {
    const float a = tanDeg(ring[i] - 0.3f), b = tanDeg(ring[i] + 0.3f);
    lo2[i] = a * a, hi2[i] = b * b;
  }
  for (int32_t y = 0; y < H; y++) {
    const float ty = c.u - (static_cast<float>(y) + 0.5f) / static_cast<float>(H) * spanY;
    for (int32_t x = 0; x < W; x++) {
      const float tx = c.l + (static_cast<float>(x) + 0.5f) / static_cast<float>(W) * spanX;
      const float r2 = tx * tx + ty * ty;
      if ((r2 >= lo2[0] && r2 <= hi2[0]) || (r2 >= lo2[1] && r2 <= hi2[1])) cv.fill(x, y, 1, 1, eye);
    }
  }
  // The cross on the axis, arms 3 degrees long, in the eye's colour.
  const int32_t ax = pixel(colOf(0.0f)), ay = pixel(rowOf(0.0f));
  const int32_t armX = pixel(colOf(tanDeg(3.0f))) - ax, armY = pixel(rowOf(-tanDeg(3.0f))) - ay;
  cv.fill(ax - armX, ay - 3, 2 * armX + 1, 7, eye);
  cv.fill(ax - 3, ay - armY, 7, 2 * armY + 1, eye);
  // The labels every 10 degrees, along the axis lines (beside each line, clear of the axis).
  const int32_t s = 3, glyphH = 7 * s;
  for (int k = static_cast<int>(std::ceil(minX / 10.0f)); static_cast<float>(k) * 10.0f <= maxX; k++)
    if (k != 0) drawText(cv, pixel(colOf(tanDeg(static_cast<float>(k) * 10.0f))) + 5, ay + 8, std::to_string(k * 10), s, kPatternText);
  for (int k = static_cast<int>(std::ceil(minY / 10.0f)); static_cast<float>(k) * 10.0f <= maxY; k++)
    if (k != 0) drawText(cv, ax + 8, pixel(rowOf(tanDeg(static_cast<float>(k) * 10.0f))) - 6 - glyphH, std::to_string(k * 10), s, kPatternText);
  // The eye's letter, large, in its outer top corner.
  const int32_t big = 16;
  const std::string letter = e == 0 ? "L" : "R";
  const int32_t lx = e == 0 ? W * 14 / 100 : W * 86 / 100 - textWidth(letter, big);
  drawText(cv, lx, H * 14 / 100, letter, big, eye);
}

// The pattern in its swapchain: drawn again when the geometry it is drawn for changes (VPX's fov or render size), at
// most once a second; each eye kPatternEyeH high and as wide as VPX's render aspect says (so the crop is the whole
// render, give or take a pixel's rounding).
void patternTick(Session& s, std::unique_ptr<GlContextScope>& scope) {
  const bool rectKnown = s.appViewsSeen && s.appRect[0].width > 0 && s.appRect[0].height > 0;
  uint32_t eyeW = kPatternEyeH;
  if (rectKnown) {
    const double w = std::round(static_cast<double>(kPatternEyeH) * s.appRect[0].width / s.appRect[0].height);
    eyeW = static_cast<uint32_t>(w < kPatternEyeMinW ? kPatternEyeMinW : w > kPatternEyeMaxW ? kPatternEyeMaxW : w);
  }
  const uint32_t eyeH = kPatternEyeH;
  const float outAr = static_cast<float>(eyeW) / static_cast<float>(eyeH);
  const std::array<EyeCrop, 2> crops = {eyeCrop(s, 0, outAr, nullptr), eyeCrop(s, 1, outAr, nullptr)};
  bool same = s.pattern.released && s.patternEyeW == eyeW && s.patternEyeH == eyeH;
  for (size_t e = 0; e < 2 && same; e++) {
    const EyeCrop& a = crops[e];
    const EyeCrop& b = s.patternCrop[e];
    same = std::fabs(a.l - b.l) < 1e-4f && std::fabs(a.r - b.r) < 1e-4f && std::fabs(a.d - b.d) < 1e-4f && std::fabs(a.u - b.u) < 1e-4f;
  }
  if (same) return;
  const uint64_t now = GetTickCount64();
  if (s.patternAt != 0 && now - s.patternAt < kPatternRedrawMs) return;
  s.patternAt = now;
  const uint32_t picW = 2 * eyeW;
  std::vector<uint8_t> px(static_cast<size_t>(picW) * eyeH * 4);
  for (size_t e = 0; e < 2; e++) {
    const EyeCanvas cv{px.data(), picW, static_cast<int32_t>(e * eyeW), static_cast<int32_t>(eyeW), static_cast<int32_t>(eyeH)};
    drawPatternEye(cv, crops[e], e);
  }
  const uint64_t drawMs = GetTickCount64() - now;
  upload(s, s.pattern, scope, px.data(), picW, eyeH);
  if (s.off || !s.pattern.released) return;
  s.patternEyeW = eyeW, s.patternEyeH = eyeH, s.patternCrop = crops;
  std::string eyes;
  for (size_t e = 0; e < 2; e++) {
    const EyeCrop& c = crops[e];
    eyes += std::string(e == 0 ? "; left" : "; right") + " eye (fov from " + c.fovFrom + ")" +
            fmt(" %+.1f .. %+.1f deg across, %+.1f .. %+.1f deg up", std::atan(c.l) * kDegPerRad, std::atan(c.r) * kDegPerRad, std::atan(c.d) * kDegPerRad,
                std::atan(c.u) * kDegPerRad);
  }
  logLine("test: calibration pattern drawn, each eye " + std::to_string(eyeW) + "x" + std::to_string(eyeH) + eyes + "; " + std::to_string(drawMs) + " ms");
}

// D7.4: theater begins: the screen goes 2.6 m in front of where the head points now, in LOCAL space, where it then
// stays. D7.4.7 (2026-11-02): turned by the head's yaw AND pitch, never its roll, the pitch clamped to ±75° (never
// overhead or underfoot). The receiver is looking down at his own playfield when the other player's ball starts, about
// where the sender looks at his, so the window lands where the eyes already are; turned by the yaw only (level, at eye
// height), the sender's low playfield fell up to 55° below a level gaze, beyond the headset's view (fourth run). A
// location the runtime cannot give puts it in front of LOCAL's origin (the head at the session's start, by the spec).
constexpr float kMaxTheaterPitchRad = 1.308997f;  // 75°

void recentre(Session& s, XrTime when) {
  float yaw = 0.0f, pitch = 0.0f;
  XrVector3f head{0.0f, 0.0f, 0.0f};
  XrSpaceLocation loc{XR_TYPE_SPACE_LOCATION};
  const XrResult r = s.next.locateSpace(s.view, s.local, when, &loc);
  if (XR_SUCCEEDED(r)) {
    if (loc.locationFlags & XR_SPACE_LOCATION_ORIENTATION_VALID_BIT) {
      const XrQuaternionf& q = loc.pose.orientation;
      // The head's forward (-Z) in LOCAL: minus the rotation matrix's third column.
      const float fx = -2.0f * (q.x * q.z + q.w * q.y);
      const float fy = -2.0f * (q.y * q.z - q.w * q.x);
      const float fz = -(1.0f - 2.0f * (q.x * q.x + q.y * q.y));
      // A turn of `pitch` about +X, then of `yaw` about +Y, takes (0, 0, -1) to (-sin yaw cos pitch, sin pitch,
      // -cos yaw cos pitch): yaw from the forward's x and z, pitch from its y against its horizontal length. Looking
      // straight up or down: keep yaw 0 (the pitch, clamped, still holds).
      const float horiz2 = fx * fx + fz * fz;
      if (horiz2 > 0.01f) yaw = std::atan2(-fx, -fz);
      pitch = std::atan2(fy, std::sqrt(horiz2));
      if (!std::isfinite(pitch)) pitch = 0.0f;
      pitch = std::fmax(-kMaxTheaterPitchRad, std::fmin(kMaxTheaterPitchRad, pitch));
    }
    if (loc.locationFlags & XR_SPACE_LOCATION_POSITION_VALID_BIT) head = loc.pose.position;
  } else {
    logOnce("locate_failed", "theater: xrLocateSpace(VIEW in LOCAL) failed (" + resultName(s.next, s.instance, r) + "); the screen goes ahead of LOCAL's origin");
  }
  // The frame R_yaw R_pitch (the pitch turns in the head's own frame first; no roll). The mono screen and the stereo
  // window's eye quads (placeWindows) both use it, so they agree.
  const XrQuaternionf qYaw{0.0f, std::sin(yaw * 0.5f), 0.0f, std::cos(yaw * 0.5f)};
  const XrQuaternionf qPitch{std::sin(pitch * 0.5f), 0.0f, 0.0f, std::cos(pitch * 0.5f)};
  s.theaterFrame = quatMul(qYaw, qPitch);
  const XrVector3f fwd = quatRotate(s.theaterFrame, {0.0f, 0.0f, -kScreenDistanceM});
  s.screenPose.position = {head.x + fwd.x, head.y + fwd.y, head.z + fwd.z};
  s.screenPose.orientation = s.theaterFrame;
  s.theaterHead = head;
  s.theaterYawDeg = yaw * kDegPerRad, s.theaterPitchDeg = pitch * kDegPerRad, s.theaterPlaced = true;
  logLine("theater: the screen is placed 2.6 m ahead, yaw " + std::to_string(static_cast<int>(yaw * kDegPerRad)) + " degrees, pitch " +
          std::to_string(static_cast<int>(pitch * kDegPerRad)) + " degrees in LOCAL space");
  locateEyes(s, when);
}

// D8.12.3 (2026-11-21, layer 0.8.0): the scoreboard's place in the room, captured from the head now: VIEW in LOCAL at
// the frame's display time, as the recentre above reads it. LOCAL because it is gravity-aligned (the board's "upright"
// is the room's), does not move while the head moves or turns, and is the space the theater screen has stood in on
// every rig since D7.4; the app's own spaces are never touched (the layer does not hook them), and a table VPX moves
// with its own recentre key moves in VPX's maths, which no space of the runtime follows: that is what "place it again"
// is for (and, since 0.8.1, watchScoreboard below, when the board ends up out of view). `atGaze` false: the corner rule
// (up and to the side of where the head faced); true: where the head points.
// False when the runtime gives no orientation for the head at this instant (tracking not up yet, or the call failed):
// nothing is kept, the caller draws the board head-locked this frame and asks again at the next. A position the
// runtime cannot give is LOCAL's origin (the head at the session's start, by the spec), as for theater.
constexpr uint64_t kScoreboardGazeWaitMs = 1000;  // a "place it again" the head's pose cannot answer within this is dropped

bool placeScoreboard(Session& s, XrTime when, bool atGaze) {
  XrSpaceLocation loc{XR_TYPE_SPACE_LOCATION};
  const XrResult r = s.next.locateSpace(s.view, s.local, when, &loc);
  if (XR_FAILED(r)) {
    logOnce("scoreboard_locate_failed", "scoreboard: xrLocateSpace(VIEW in LOCAL) failed (" + resultName(s.next, s.instance, r) +
                                            "); it follows the head until the runtime gives the head's pose");
    return false;
  }
  if (!(loc.locationFlags & XR_SPACE_LOCATION_ORIENTATION_VALID_BIT)) {
    logOnce("scoreboard_no_pose", "scoreboard: the runtime has no pose for the head yet; it follows the head until it has");
    return false;
  }
  const bool positioned = (loc.locationFlags & XR_SPACE_LOCATION_POSITION_VALID_BIT) != 0;
  const PlaceVec head = positioned ? PlaceVec{loc.pose.position.x, loc.pose.position.y, loc.pose.position.z} : PlaceVec{};
  const XrQuaternionf& q = loc.pose.orientation;
  s.scoreAnchor = scoreboardAnchor(head, {q.x, q.y, q.z, q.w}, atGaze);
  s.scoreAnchored = true;
  s.scoreWatch = {};  // D8.12.3.2: a count against the place it had is not one against this place
  const std::string from = fmt("the head at %.2f, %.2f, %.2f m", s.scoreAnchor.head.x, s.scoreAnchor.head.y, s.scoreAnchor.head.z) +
                           (positioned ? "" : " (no position from the runtime: LOCAL's origin)") + fmt(", yaw %.0f degrees", s.scoreAnchor.yaw * kDegPerRad);
  logLine(atGaze ? "scoreboard: placed again where the head points (" + from +
                       fmt(", pitch %.0f degrees), %.2f m away, in LOCAL space", s.scoreAnchor.pitch * kDegPerRad, kScoreboardGazeDistanceM)
                 : "scoreboard: placed in the room, up and to the side of where the head faced (" + from +
                       "), in LOCAL space; it stays there while it is in view");
  return true;
}

// D8.12.3.2 (2026-11-24, layer 0.8.1): the board puts itself back in view. Match night 2026-11-23: the place above was
// taken while the owner still faced his PC; he turned about 130 degrees to his arcade controls and recentred the table
// in VPX (in VPX's own maths: nothing the layer can see), and the board stood "almost behind me when playing". So
// while the board is shown in the room the head is read ten times a second (VIEW in LOCAL at the frame's display
// time, as the capture reads it), and scoreboard_place.h decides: out of view for 8 s as the head kept facing one way
// → the corner rule again, from this very pose. No word from the companion and none to it: the pipe protocol is as
// it was.
// A pose counts only when the runtime says the head's orientation is valid AND tracked (a headset asleep or one that
// lost tracking gives a last or a guessed pose: never placed from, and that time is not counted). A position the
// runtime cannot give is taken to be where the head was at the capture, so the turn alone decides there.
constexpr uint64_t kScoreboardWatchStepMs = 100;

void watchScoreboard(Session& s, XrTime when, const Control& c) {
  const uint64_t now = GetTickCount64();
  if (s.scoreWatchAt != 0 && now - s.scoreWatchAt < kScoreboardWatchStepMs) return;
  const float dt = s.scoreWatchAt == 0 ? 0.0f : static_cast<float>(now - s.scoreWatchAt) / 1000.0f;
  s.scoreWatchAt = now;
  if (s.view == XR_NULL_HANDLE || s.local == XR_NULL_HANDLE) return;
  XrSpaceLocation loc{XR_TYPE_SPACE_LOCATION};
  if (XR_FAILED(s.next.locateSpace(s.view, s.local, when, &loc))) return;
  if (!(loc.locationFlags & XR_SPACE_LOCATION_ORIENTATION_VALID_BIT)) return;
  if (!(loc.locationFlags & XR_SPACE_LOCATION_ORIENTATION_TRACKED_BIT)) {
    logOnce("scoreboard_untracked", "scoreboard: the runtime gives a pose for the head that it does not call tracked; while that holds, the time does not "
                                    "count towards putting the board back in view");
    return;
  }
  const bool positioned = (loc.locationFlags & XR_SPACE_LOCATION_POSITION_VALID_BIT) != 0;
  const PlaceVec head = positioned ? PlaceVec{loc.pose.position.x, loc.pose.position.y, loc.pose.position.z} : s.scoreAnchor.head;
  const PlaceQuat q{loc.pose.orientation.x, loc.pose.orientation.y, loc.pose.orientation.z, loc.pose.orientation.w};
  const PlaceVec board = scoreboardRoomPose(s.scoreAnchor, c.scoreboardLeft, c.scoreboardPlaced ? c.scoreboardOffset : kScoreboardRoomOffset).position;
  const float placed = scoreboardPlacedDistance(s.scoreAnchor, board);
  const ScoreboardSight sight = scoreboardSight(head, q, board);
  if (!scoreboardWatchStep(s.scoreWatch, sight, placed, dt)) return;
  const float held = s.scoreWatch.heldSec;
  const bool wasAtGaze = s.scoreAnchor.atGaze;
  s.scoreWatch = {};
  s.scoreAnchor = scoreboardAnchor(head, q, false);
  logLine(fmt("scoreboard: out of view for %.0f s (%.0f degrees to the side of where the head faces, %.2f m away", held, sight.angle * kDegPerRad, sight.distance) +
          fmt("; the limits are %.0f degrees and %.2f m)", kScoreboardLostAngleRad * kDegPerRad, scoreboardFarLimit(placed)) +
          (wasAtGaze ? ", where the player had put it" : "") + ": placed again, up and to the side of where the head faces now (" +
          fmt("the head at %.2f, %.2f, %.2f m", s.scoreAnchor.head.x, s.scoreAnchor.head.y, s.scoreAnchor.head.z) +
          (positioned ? "" : " (no position from the runtime: where it was)") + fmt(", yaw %.0f degrees), in LOCAL space", s.scoreAnchor.yaw * kDegPerRad));
}

// What the companion's mode means now, given what has arrived: theater needs a picture (the video, else the panel
// frame on the screen), panel needs the panel; nothing live for 5 s → hidden, whatever was asked (a crashed
// companion never leaves a player in the dark).
ViewMode wantedMode(const Session& s, const Control& c) {
  // D7.6.1: the calibration pattern needs no frame from the companion; it ends with the control (and so with the pipe).
  if (c.test == TestPattern::Pattern && s.pattern.released) return ViewMode::Theater;
  const bool panelUp = s.panel.released && panelPipeLive(Stream::Panel);
  const bool videoUp = s.video.released && videoLive(s);
  switch (c.mode) {
    case ViewMode::Theater: return videoUp || panelUp ? ViewMode::Theater : ViewMode::Hidden;
    case ViewMode::Panel: return panelUp ? ViewMode::Panel : ViewMode::Hidden;
    default: return ViewMode::Hidden;
  }
}

const char* modeName(ViewMode m) { return m == ViewMode::Hidden ? "hidden" : m == ViewMode::Panel ? "panel" : "theater"; }

// One step of the mode machine. Into or out of theater the world changes: dip to black (fade up to 1, switch at the
// dark middle, fade back). Hidden <-> panel keep VPX's world and only show or drop the small panel: at once.
void stepMode(Session& s, ViewMode wanted, XrTime when) {
  const uint64_t now = GetTickCount64();
  double dt = s.lastTick == 0 ? 0.0 : static_cast<double>(now - s.lastTick);
  if (dt > kMaxFadeStepMs) dt = kMaxFadeStepMs;
  s.lastTick = now;
  const double step = dt / kFadeHalfMs;
  if (wanted == s.shown) {
    s.fade = s.fade - step < 0.0 ? 0.0 : s.fade - step;
    return;
  }
  const bool worldChanges = (wanted == ViewMode::Theater) != (s.shown == ViewMode::Theater);
  if (!worldChanges && s.fade == 0.0) {
    logLine(std::string("mode: ") + modeName(s.shown) + " -> " + modeName(wanted));
    s.shown = wanted;
    return;
  }
  s.fade += step;
  if (s.fade < 1.0) return;
  s.fade = 1.0;
  logLine(std::string("mode: ") + modeName(s.shown) + " -> " + modeName(wanted) + " (through black)");
  s.shown = wanted;
  if (wanted == ViewMode::Theater) recentre(s, when);
}

XrCompositionLayerQuad& quadAt(Session& s, size_t i, XrSpace space, const Surface& surf, XrEyeVisibility eye, int32_t x, int32_t w, XrPosef pose,
                               XrExtent2Df size, bool alpha) {
  XrCompositionLayerQuad& q = s.quads.at(i);
  q = XrCompositionLayerQuad{XR_TYPE_COMPOSITION_LAYER_QUAD};
  // Our pixels are premultiplied (Chromium's paint, the canvas' opaque video, the shade's black): blend by the source
  // alpha as premultiplied (no UNPREMULTIPLIED bit); without the bit the layer is opaque.
  q.layerFlags = alpha ? XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT : 0;
  q.space = space;
  q.eyeVisibility = eye;
  q.subImage.swapchain = surf.swapchain;
  q.subImage.imageRect.offset = {x, 0};
  q.subImage.imageRect.extent = {w, static_cast<int32_t>(surf.height)};
  q.subImage.imageArrayIndex = 0;
  q.pose = pose;
  q.size = size;
  return q;
}

// ---- the session report (D7.6.2) --------------------------------------------------------------------------------------
//
// One fact per entry: a key, its JSON value and one line for vr-layer.log. Logged once per session at its first frame
// (the app's swapchains and fov exist by then; at xrCreateSession they do not), and sent to the companion as CVS1
// {"kind": "session", <key>: <value>, ...} at that frame, after every new connection and on request
// (panelPipeReportSerial). JSON numbers are formatted by hand, never with printf's %f: VPX's process may run in a
// locale with a decimal comma. Facts the runtime did not give are null in the JSON and "unknown" in the log.

struct Fact {
  std::string key, json, text;
};

std::string jstr(const std::string& v) {
  std::string o = "\"";
  for (const char ch : v) {
    const auto u = static_cast<unsigned char>(ch);
    if (ch == '"' || ch == '\\') {
      o += '\\';
      o += ch;
    } else if (u < 0x20 || u == 0x7f) {
      char buf[8];
      std::snprintf(buf, sizeof buf, "\\u%04x", static_cast<unsigned>(u));
      o += buf;
    } else {
      o += ch;
    }
  }
  return o + "\"";
}

std::string jlist(const std::vector<std::string>& items) {
  std::string o = "[";
  for (size_t i = 0; i < items.size(); i++) o += (i ? "," : "") + items[i];
  return o + "]";
}

std::string joined(const std::vector<std::string>& items, const char* sep, const char* none) {
  if (items.empty()) return none;
  std::string o;
  for (size_t i = 0; i < items.size(); i++) o += (i ? sep : "") + items[i];
  return o;
}

// `v` with `places` decimals, locale-free; "null" when not finite.
std::string fixed(double v, int places) {
  if (!std::isfinite(v)) return "null";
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

std::string hex(uint64_t v) {
  char buf[24];
  std::snprintf(buf, sizeof buf, "0x%llx", static_cast<unsigned long long>(v));
  return buf;
}

std::string xrVersionText(XrVersion v) {
  return std::to_string(XR_VERSION_MAJOR(v)) + "." + std::to_string(XR_VERSION_MINOR(v)) + "." + std::to_string(XR_VERSION_PATCH(v));
}

// A char array the runtime filled: up to its first NUL or its size.
std::string fromChars(const char* p, size_t size) { return std::string(p, strnlen(p, size)); }

std::string utf8(const wchar_t* w) {
  const int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
  if (n <= 1) return "";
  std::string s(static_cast<size_t>(n), '\0');
  WideCharToMultiByte(CP_UTF8, 0, w, -1, &s[0], n, nullptr, nullptr);
  s.resize(static_cast<size_t>(n - 1));
  return s;
}

std::string lowerAscii(std::string s) {
  for (char& ch : s)
    if (ch >= 'A' && ch <= 'Z') ch = static_cast<char>(ch - 'A' + 'a');
  return s;
}

std::string baseName(const std::string& path) {
  const size_t slash = path.find_last_of("\\/");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

// The swapchain formats VPX and the runtimes are seen to use (DXGI_FORMAT, or a GL internal format); null otherwise.
const char* formatName(Api api, int64_t f) {
  if (api == Api::D3D11) {
    switch (f) {
      case DXGI_FORMAT_R8G8B8A8_UNORM: return "DXGI_FORMAT_R8G8B8A8_UNORM";
      case DXGI_FORMAT_R8G8B8A8_UNORM_SRGB: return "DXGI_FORMAT_R8G8B8A8_UNORM_SRGB";
      case DXGI_FORMAT_B8G8R8A8_UNORM: return "DXGI_FORMAT_B8G8R8A8_UNORM";
      case DXGI_FORMAT_B8G8R8A8_UNORM_SRGB: return "DXGI_FORMAT_B8G8R8A8_UNORM_SRGB";
      case DXGI_FORMAT_R16G16B16A16_FLOAT: return "DXGI_FORMAT_R16G16B16A16_FLOAT";
      case DXGI_FORMAT_R10G10B10A2_UNORM: return "DXGI_FORMAT_R10G10B10A2_UNORM";
      case DXGI_FORMAT_R11G11B10_FLOAT: return "DXGI_FORMAT_R11G11B10_FLOAT";
      case DXGI_FORMAT_D16_UNORM: return "DXGI_FORMAT_D16_UNORM";
      case DXGI_FORMAT_D24_UNORM_S8_UINT: return "DXGI_FORMAT_D24_UNORM_S8_UINT";
      case DXGI_FORMAT_D32_FLOAT: return "DXGI_FORMAT_D32_FLOAT";
      case DXGI_FORMAT_D32_FLOAT_S8X24_UINT: return "DXGI_FORMAT_D32_FLOAT_S8X24_UINT";
      default: return nullptr;
    }
  }
  switch (f) {
    case 0x8058: return "GL_RGBA8";
    case 0x8C43: return "GL_SRGB8_ALPHA8";
    case 0x8051: return "GL_RGB8";
    case 0x8C41: return "GL_SRGB8";
    case 0x881A: return "GL_RGBA16F";
    case 0x8814: return "GL_RGBA32F";
    case 0x8059: return "GL_RGB10_A2";
    case 0x8C3A: return "GL_R11F_G11F_B10F";
    case 0x81A5: return "GL_DEPTH_COMPONENT16";
    case 0x81A6: return "GL_DEPTH_COMPONENT24";
    case 0x8CAC: return "GL_DEPTH_COMPONENT32F";
    case 0x88F0: return "GL_DEPTH24_STENCIL8";
    case 0x8CAD: return "GL_DEPTH32F_STENCIL8";
    default: return nullptr;
  }
}

std::string usageNames(uint64_t u) {
  struct Bit {
    uint64_t bit;
    const char* name;
  };
  const Bit bits[] = {{XR_SWAPCHAIN_USAGE_COLOR_ATTACHMENT_BIT, "color"}, {XR_SWAPCHAIN_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT, "depth"},
                      {XR_SWAPCHAIN_USAGE_UNORDERED_ACCESS_BIT, "uav"},   {XR_SWAPCHAIN_USAGE_TRANSFER_SRC_BIT, "transfer_src"},
                      {XR_SWAPCHAIN_USAGE_TRANSFER_DST_BIT, "transfer_dst"}, {XR_SWAPCHAIN_USAGE_SAMPLED_BIT, "sampled"},
                      {XR_SWAPCHAIN_USAGE_MUTABLE_FORMAT_BIT, "mutable"}};
  std::vector<std::string> names;
  uint64_t rest = u;
  for (const Bit& b : bits)
    if (u & b.bit) names.push_back(b.name), rest &= ~b.bit;
  if (rest) names.push_back(hex(rest));
  return joined(names, "|", "none");
}

const char* layerTypeName(int32_t t) {
  switch (t) {
    case XR_TYPE_COMPOSITION_LAYER_PROJECTION: return "projection";
    case XR_TYPE_COMPOSITION_LAYER_QUAD: return "quad";
    case XR_TYPE_COMPOSITION_LAYER_CYLINDER_KHR: return "cylinder";
    case XR_TYPE_COMPOSITION_LAYER_CUBE_KHR: return "cube";
    case XR_TYPE_COMPOSITION_LAYER_EQUIRECT_KHR: return "equirect";
    case XR_TYPE_COMPOSITION_LAYER_EQUIRECT2_KHR: return "equirect2";
    default: return nullptr;
  }
}

// The VR-related modules in this process (full paths): OpenVR / OpenComposite, OpenXR loaders and runtimes, API
// layers, SteamVR's and Oculus' clients. Read once per session, on the render thread at its first report.
std::vector<std::string> vrModules() {
  static const wchar_t* const keys[] = {L"openvr", L"opencomposite", L"openxr", L"vrclient", L"virtualdesktop", L"libovr", L"oculus", L"xrapilayer", L"vdxr", L"steamvr"};
  std::vector<std::string> out;
  HANDLE snap = INVALID_HANDLE_VALUE;
  for (int tries = 0; tries < 3 && snap == INVALID_HANDLE_VALUE; tries++) {
    snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE, 0);
    if (snap == INVALID_HANDLE_VALUE && GetLastError() != ERROR_BAD_LENGTH) break;  // ERROR_BAD_LENGTH: a module loaded meanwhile
  }
  if (snap == INVALID_HANDLE_VALUE) return out;
  MODULEENTRY32W me{};
  me.dwSize = static_cast<DWORD>(sizeof me);
  for (BOOL ok = Module32FirstW(snap, &me); ok && out.size() < 32; ok = Module32NextW(snap, &me)) {
    std::wstring name(me.szModule);
    for (wchar_t& ch : name) ch = static_cast<wchar_t>(std::towlower(ch));
    for (const wchar_t* k : keys) {
      if (name.find(k) != std::wstring::npos) {
        out.push_back(utf8(me.szExePath));
        break;
      }
    }
  }
  CloseHandle(snap);
  return out;
}

// GL_VERSION / GL_RENDERER / GL_VENDOR, only while the app's context is current on this thread (never made current
// for this: the report must not change what the frame does).
void readGlStrings(Session& s) {
  if (s.api != Api::OpenGL || !s.gl.getString || !s.gl.getCurrentContext || s.gl.getCurrentContext() != s.rc) return;
  const auto str = [&s](GLenum e) {
    const unsigned char* p = s.gl.getString(e);
    return p ? std::string(reinterpret_cast<const char*>(p)) : std::string();
  };
  s.glVersion = str(0x1F02);
  s.glRenderer = str(0x1F01);
  s.glVendor = str(0x1F00);
}

std::string fovDeg(const XrFovf& f) {
  return "[" + fixed(f.angleLeft * kDegPerRad, 2) + "," + fixed(f.angleRight * kDegPerRad, 2) + "," + fixed(f.angleUp * kDegPerRad, 2) + "," +
         fixed(f.angleDown * kDegPerRad, 2) + "]";
}

std::string jpair(double a, double b, int places = 0) { return "[" + fixed(a, places) + "," + fixed(b, places) + "]"; }

std::string vec3(const XrVector3f& v) { return "[" + fixed(v.x, 4) + "," + fixed(v.y, 4) + "," + fixed(v.z, 4) + "]"; }

std::string pathText(const Next& n, XrInstance instance, XrPath path);  // D8.10.3, the pointer section

std::vector<Fact> sessionFacts(const Session& s) {
  std::vector<Fact> f;
  const auto add = [&f](const char* key, const std::string& json, const std::string& text) { f.push_back(Fact{key, json, text}); };
  const auto nullable = [](const std::string& v) { return v.empty() ? std::string("null") : jstr(v); };
  const auto orUnknown = [](const std::string& v) { return v.empty() ? std::string("unknown") : "'" + v + "'"; };

  add("layer",
      std::string("{\"name\":") + jstr(kLayerName) + ",\"version\":" + jstr(CASTCADE_VR_LAYER_VERSION) + ",\"build\":" + jstr(CASTCADE_BUILD_ID) +
          ",\"openxrHeaders\":" + jstr(CASTCADE_OPENXR_SDK_TAG) + ",\"pipeProtocol\":" + std::to_string(kPipeProtocol) + "}",
      std::string("layer ") + kLayerName + " " CASTCADE_VR_LAYER_VERSION " build " CASTCADE_BUILD_ID " (OpenXR headers " CASTCADE_OPENXR_SDK_TAG
                                           "), pipe protocol " + std::to_string(kPipeProtocol));
  add("process", "{\"exe\":" + jstr(exeName()) + ",\"pid\":" + std::to_string(GetCurrentProcessId()) + "}",
      "process " + exeName() + " pid " + std::to_string(GetCurrentProcessId()));

  const InstanceInfo& ii = s.instanceInfo;
  std::vector<std::string> extJson, layerJson;
  for (const std::string& e : ii.extensions) extJson.push_back(jstr(e));
  for (const std::string& l : ii.apiLayers) layerJson.push_back(jstr(l));
  add("instance",
      "{\"application\":" + jstr(ii.application) + ",\"applicationVersion\":" + std::to_string(ii.applicationVersion) + ",\"engine\":" + jstr(ii.engine) +
          ",\"engineVersion\":" + std::to_string(ii.engineVersion) + ",\"apiVersion\":" + jstr(xrVersionText(ii.apiVersion)) +
          ",\"extensions\":" + jlist(extJson) + ",\"apiLayers\":" + jlist(layerJson) + "}",
      "instance: application '" + ii.application + "' version " + std::to_string(ii.applicationVersion) + ", engine '" + ii.engine + "' version " +
          std::to_string(ii.engineVersion) + ", OpenXR API " + xrVersionText(ii.apiVersion) + "; extensions: " + joined(ii.extensions, ", ", "none") +
          "; API layers the app enabled: " + joined(ii.apiLayers, ", ", "none"));

  add("runtime", s.runtimeKnown ? "{\"name\":" + jstr(s.runtimeName) + ",\"version\":" + jstr(xrVersionText(s.runtimeVersion)) + "}" : std::string("null"),
      s.runtimeKnown ? "runtime '" + s.runtimeName + "' version " + xrVersionText(s.runtimeVersion)
                     : std::string("runtime unknown (xrGetInstanceProperties not available or failed)"));

  add("system",
      s.systemKnown ? "{\"id\":" + jstr(hex(s.systemId)) + ",\"name\":" + jstr(s.systemName) + ",\"vendorId\":" + jstr(hex(s.vendorId)) +
                          ",\"maxLayers\":" + std::to_string(s.maxLayers) + ",\"maxSwapchain\":" + jpair(s.maxWidth, s.maxHeight) +
                          ",\"orientationTracking\":" + (s.orientationTracking ? "true" : "false") + ",\"positionTracking\":" +
                          (s.positionTracking ? "true" : "false") + "}"
                    : std::string("null"),
      s.systemKnown ? "system '" + s.systemName + "' vendor " + hex(s.vendorId) + ", max " + std::to_string(s.maxLayers) + " layers, swapchains up to " +
                          std::to_string(s.maxWidth) + "x" + std::to_string(s.maxHeight) + ", tracking orientation " +
                          (s.orientationTracking ? "yes" : "no") + " position " + (s.positionTracking ? "yes" : "no")
                    : std::string("system unknown (xrGetSystemProperties failed)"));

  const char* apiName = s.api == Api::D3D11 ? "D3D11" : s.api == Api::OpenGL ? "OpenGL" : "none";
  add("graphics",
      std::string("{\"binding\":") + jstr(s.binding) + ",\"api\":" + jstr(apiName) + ",\"glVersion\":" + nullable(s.glVersion) +
          ",\"glRenderer\":" + nullable(s.glRenderer) + ",\"glVendor\":" + nullable(s.glVendor) +
          ",\"d3dFeatureLevel\":" + (s.d3dFeatureLevel ? jstr(hex(s.d3dFeatureLevel)) : std::string("null")) + "}",
      "graphics binding " + s.binding +
          (s.api == Api::OpenGL ? ", GL_VERSION " + orUnknown(s.glVersion) + ", GL_RENDERER " + orUnknown(s.glRenderer) + ", GL_VENDOR " + orUnknown(s.glVendor)
                                : std::string()) +
          (s.api == Api::D3D11 ? ", feature level " + (s.d3dFeatureLevel ? hex(s.d3dFeatureLevel) : std::string("unknown")) : std::string()));

  {
    std::vector<std::string> json, text;
    for (size_t i = 0; i < s.configViews.size(); i++) {
      const XrViewConfigurationView& v = s.configViews[i];
      json.push_back("{\"recommended\":" + jpair(v.recommendedImageRectWidth, v.recommendedImageRectHeight) + ",\"max\":" +
                     jpair(v.maxImageRectWidth, v.maxImageRectHeight) + ",\"samples\":" + jpair(v.recommendedSwapchainSampleCount, v.maxSwapchainSampleCount) +
                     "}");
      text.push_back("view " + std::to_string(i) + " recommended " + std::to_string(v.recommendedImageRectWidth) + "x" +
                     std::to_string(v.recommendedImageRectHeight) + " (max " + std::to_string(v.maxImageRectWidth) + "x" +
                     std::to_string(v.maxImageRectHeight) + "), samples " + std::to_string(v.recommendedSwapchainSampleCount) + " (max " +
                     std::to_string(v.maxSwapchainSampleCount) + ")");
    }
    add("views", s.configViews.empty() ? std::string("null") : jlist(json),
        s.configViews.empty() ? "view configuration unknown (" + s.configViewsWhy + ")" : "view configuration (primary stereo): " + joined(text, "; ", ""));
  }

  {
    std::vector<std::string> json, text;
    if (s.appViewsSeen)
      for (size_t e = 0; e < 2; e++) {
        json.push_back("{\"eye\":" + jstr(e == 0 ? "left" : "right") + ",\"fovDeg\":" + fovDeg(s.appFov[e]) + ",\"render\":" +
                       jpair(s.appRect[e].width, s.appRect[e].height) + "}");
        text.push_back(std::string(e == 0 ? "left" : "right") + " eye fov " + fovText(s.appFov[e]) + ", render " + std::to_string(s.appRect[e].width) + "x" +
                       std::to_string(s.appRect[e].height));
      }
    add("appFov", s.appViewsSeen ? jlist(json) : std::string("null"),
        s.appViewsSeen ? "VPX's last frame: " + joined(text, "; ", "") : std::string("VPX's fov unknown (no projection layer seen yet)"));
  }

  {
    std::vector<std::string> json, text;
    if (s.eyesLocated)
      for (size_t e = 0; e < 2; e++) {
        const XrQuaternionf& q = s.eyePose[e].orientation;
        json.push_back("{\"eye\":" + jstr(e == 0 ? "left" : "right") + ",\"position\":" + vec3(s.eyePose[e].position) + ",\"orientation\":[" +
                       fixed(q.x, 4) + "," + fixed(q.y, 4) + "," + fixed(q.z, 4) + "," + fixed(q.w, 4) + "],\"fovDeg\":" + fovDeg(s.locatedFov[e]) + "}");
        text.push_back(std::string(e == 0 ? "left" : "right") + " eye at" + fmt(" x %+.4f y %+.4f z %+.4f m", s.eyePose[e].position.x, s.eyePose[e].position.y,
                                                                              s.eyePose[e].position.z) +
                       ", fov " + fovText(s.locatedFov[e]));
      }
    add("located", s.eyesLocated ? jlist(json) : std::string("null"),
        s.eyesLocated ? "xrLocateViews at the last recentre: " + joined(text, "; ", "")
                      : std::string("xrLocateViews: not called yet in this session (theater never began) or failed"));
  }

  // The app's swapchains in this session, in creation order of their handles; the last frame's views point into it.
  std::vector<XrSwapchain> handles;
  {
    std::vector<std::string> json, text;
    std::lock_guard<std::mutex> lk(g_mutex);
    const auto mine = reinterpret_cast<uintptr_t>(s.handle);
    for (const auto& kv : g_appSwapchains) {
      const AppSwapchain& a = *kv.second;
      if (a.session != mine || json.size() >= 16) continue;
      handles.push_back(kv.first);
      const char* name = formatName(s.api, a.format);
      const size_t images = a.glImages.empty() ? a.d3dImages.size() : a.glImages.size();
      json.push_back("{\"format\":" + jstr(hex(static_cast<uint64_t>(a.format))) + ",\"formatName\":" + (name ? jstr(name) : std::string("null")) +
                     ",\"size\":" + jpair(a.width, a.height) + ",\"array\":" + std::to_string(a.arraySize) + ",\"faces\":" + std::to_string(a.faceCount) +
                     ",\"mips\":" + std::to_string(a.mipCount) + ",\"samples\":" + std::to_string(a.sampleCount) + ",\"usage\":" + jstr(hex(a.usageFlags)) +
                     ",\"usageNames\":" + jstr(usageNames(a.usageFlags)) + ",\"images\":" + std::to_string(images) + "}");
      text.push_back("#" + std::to_string(handles.size() - 1) + " " + hex(static_cast<uint64_t>(a.format)) + (name ? std::string(" ") + name : std::string()) +
                     " " + std::to_string(a.width) + "x" + std::to_string(a.height) + " array " + std::to_string(a.arraySize) + " samples " +
                     std::to_string(a.sampleCount) + " usage " + usageNames(a.usageFlags) + ", " + std::to_string(images) + " images");
    }
    add("swapchains", jlist(json), "VPX's swapchains: " + joined(text, "; ", "none seen (created before this layer loaded?)"));
  }

  {
    std::vector<std::string> types, typeText, views, viewText;
    for (size_t i = 0; i < s.lastLayerTypeCount; i++) {
      const char* n = layerTypeName(s.lastLayerTypes[i]);
      const std::string t = n ? std::string(n) : "type " + std::to_string(s.lastLayerTypes[i]);
      types.push_back(jstr(t));
      typeText.push_back(t);
    }
    if (s.lastViewsSeen)
      for (size_t e = 0; e < 2; e++) {
        const XrSwapchainSubImage& si = s.lastViewImage[e];
        int index = -1;
        for (size_t h = 0; h < handles.size(); h++)
          if (handles[h] == si.swapchain) index = static_cast<int>(h);
        views.push_back("{\"swapchain\":" + (index >= 0 ? std::to_string(index) : std::string("null")) + ",\"offset\":" +
                        jpair(si.imageRect.offset.x, si.imageRect.offset.y) + ",\"extent\":" + jpair(si.imageRect.extent.width, si.imageRect.extent.height) +
                        ",\"arrayIndex\":" + std::to_string(si.imageArrayIndex) + "}");
        viewText.push_back(std::string(e == 0 ? "left" : "right") + " eye from swapchain " + (index >= 0 ? "#" + std::to_string(index) : std::string("unknown")) +
                           " rect " + std::to_string(si.imageRect.extent.width) + "x" + std::to_string(si.imageRect.extent.height) + " at " +
                           std::to_string(si.imageRect.offset.x) + "," + std::to_string(si.imageRect.offset.y) + ", array index " +
                           std::to_string(si.imageArrayIndex));
      }
    add("lastFrame",
        "{\"layerCount\":" + std::to_string(s.lastLayerCount) + ",\"layerTypes\":" + jlist(types) + ",\"projectionViews\":" +
            (s.lastViewsSeen ? jlist(views) : std::string("null")) + "}",
        "VPX's last frame: " + std::to_string(s.lastLayerCount) + " layer(s) (" + joined(typeText, ", ", "none") + ")" +
            (s.lastViewsSeen ? "; " + joined(viewText, "; ", "") : std::string("; no projection layer")));
  }

  {
    std::string window = "null", text;
    if (!s.windowLog.empty()) {
      const XrVector3f a = s.eyesLocated ? s.eyePose[0].position : XrVector3f{-kFallbackHalfIpdM, 0.0f, 0.0f};
      const XrVector3f b = s.eyesLocated ? s.eyePose[1].position : XrVector3f{kFallbackHalfIpdM, 0.0f, 0.0f};
      const float ipd = std::sqrt((b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y) + (b.z - a.z) * (b.z - a.z));
      std::vector<std::string> eyes;
      for (size_t e = 0; e < 2; e++) {
        const EyeCrop& c = s.windowCrop[e];
        eyes.push_back("{\"fovFrom\":" + jstr(c.fovFrom) + ",\"fovDeg\":" + fovDeg(c.fov) + ",\"renderKnown\":" + (c.rectKnown ? "true" : "false") +
                       ",\"render\":" + jpair(c.w, c.h) + ",\"crop\":[" + fixed(c.x, 0) + "," + fixed(c.y, 0) + "," + fixed(c.fw, 0) + "," + fixed(c.fh, 0) +
                       "],\"tangents\":[" + fixed(c.l, 4) + "," + fixed(c.r, 4) + "," + fixed(c.d, 4) + "," + fixed(c.u, 4) + "],\"quadM\":" +
                       jpair(s.windowSize[e].width, s.windowSize[e].height, 3) + ",\"position\":" + vec3(s.windowPose[e].position) + "}");
      }
      // 0.5.2: the tune the window was placed with (D7.5.9 / D7.6.10) and the feather on the last video frame (D7.5.11).
      window = "{\"scale\":" + fixed(s.windowScale, 2) + ",\"distanceM\":" + fixed(kScreenDistanceM, 2) + ",\"picture\":" + jpair(s.windowW, s.windowH) +
               ",\"eyesFrom\":" + jstr(s.eyesLocated ? "xrLocateViews" : "assumed") + ",\"cropFromSender\":" + std::string(s.windowEyesKnown ? "true" : "false") +
               ",\"tune\":{\"depthM\":" + (s.windowDepthM > 0.0f ? fixed(s.windowDepthM, 2) : std::string("null")) + ",\"dyDeg\":" +
               jpair(s.windowDyDeg[0], s.windowDyDeg[1], 2) + "},\"feather\":" + fixed(s.videoFeather, 3) + ",\"ipdMm\":" + fixed(ipd * 1000.0f, 1) +
               ",\"eyes\":" + jlist(eyes) + "}";
    }
    text = std::string("theater: shown ") + modeName(s.shown) +
           (s.theaterPlaced ? fmt(", last placed at yaw %.1f pitch %.1f deg in LOCAL", s.theaterYawDeg, s.theaterPitchDeg) : std::string(", never placed in this session")) +
           (s.videoFeather > 0.0f ? "; video window edges feathered over " + std::to_string(std::lround(s.videoFeather * 100.0f)) + "% of the eye's width" : std::string()) +
           (s.windowLog.empty() ? std::string("; no stereo window placed yet") : "; last " + s.windowLog);
    add("theater",
        std::string("{\"shown\":") + jstr(modeName(s.shown)) + ",\"placed\":" +
            (s.theaterPlaced ? "{\"yawDeg\":" + fixed(s.theaterYawDeg, 1) + ",\"pitchDeg\":" + fixed(s.theaterPitchDeg, 1) + "}" : std::string("null")) +
            ",\"window\":" + window + ",\"windowLog\":" + nullable(s.windowLog) + "}",
        text);
  }

  // D7.6.1: the calibration pattern.
  add("test", std::string("{\"pattern\":") + (s.patternOn ? "true" : "false") + ",\"eye\":" + (s.patternEyeW ? jpair(s.patternEyeW, s.patternEyeH) : std::string("null")) + "}",
      s.patternOn ? "test: calibration pattern on (each eye " + std::to_string(s.patternEyeW) + "x" + std::to_string(s.patternEyeH) + ")"
                  : std::string("test: calibration pattern off"));

  {
    // OpenComposite: VPX 10.8.0 speaks OpenVR only, so an OpenXR instance inside it is OpenComposite's (or another
    // OpenVR-to-OpenXR shim). The marks, strongest first: its name on the instance, a module named after it, an
    // openvr_api.dll without SteamVR's vrclient beside it.
    const bool named = lowerAscii(ii.application).find("opencomposite") != std::string::npos || lowerAscii(ii.engine).find("opencomposite") != std::string::npos;
    bool ocModule = false, openvrApi = false, vrclient = false;
    std::vector<std::string> mods;
    for (const std::string& m : s.modules) {
      const std::string b = lowerAscii(baseName(m));
      ocModule = ocModule || b.find("opencomposite") != std::string::npos;
      openvrApi = openvrApi || b.rfind("openvr_api", 0) == 0;
      vrclient = vrclient || b.find("vrclient") != std::string::npos;
      mods.push_back(jstr(m));
    }
    const char* verdict = named      ? "yes (the instance's application or engine name)"
                          : ocModule ? "yes (an OpenComposite module is loaded)"
                          : openvrApi && !vrclient ? "likely (openvr_api.dll is loaded without SteamVR's vrclient, and VPX made an OpenXR instance)"
                                                   : "no mark seen";
    add("openComposite",
        std::string("{\"verdict\":") + jstr(verdict) + ",\"namedOnInstance\":" + (named ? "true" : "false") + ",\"module\":" + (ocModule ? "true" : "false") +
            ",\"openvrApi\":" + (openvrApi ? "true" : "false") + ",\"vrclient\":" + (vrclient ? "true" : "false") + "}",
        std::string("OpenComposite: ") + verdict);
    add("modules", jlist(mods), "VR modules in VPX: " + joined(s.modules, ", ", "none found"));
  }
  {
    // D8.10.3, the pointer: whether the layer's action set exists and rides with VPX's, which controller profiles VPX
    // suggested and which carry the layer's bindings, and the profile the runtime gives each hand now. `syncs`: every
    // sync whose pointer input the layer read (VPX's with the layer's set in it, and since 0.9.1 the layer's own while
    // VPX is quiet: `selfSyncs`); `vpxSyncs` and `lastVpxSyncMsAgo` (null: never) are VPX's in this session (D8.10.3.2).
    // D8.10.6: `noStick`, the profiles whose stick bindings the runtime refused; `vpxStickActions`, VPX's actions on the
    // left thumbstick (held back while the menu is open).
    std::string current[2];
    XrPath hand[2] = {XR_NULL_PATH, XR_NULL_PATH};
    std::string state;
    std::vector<std::string> app, merged, refused, own, noStick;
    size_t holds = 0, stickHolds = 0;
    uint32_t syncs = 0, failures = 0;
    {
      std::lock_guard<std::mutex> lk(g_ptr.m);
      state = !g_ptr.tried ? "not made (VPX has suggested no bindings and attached nothing yet)" : g_ptr.ok ? "made" : "refused: " + g_ptr.why;
      hand[0] = g_ptr.hand[0], hand[1] = g_ptr.hand[1];
      app = g_ptr.appProfiles, merged = g_ptr.merged, refused = g_ptr.refused, own = g_ptr.own, noStick = g_ptr.noStick;
      holds = g_ptr.holds.size();
      for (const auto& h : g_ptr.holds) stickHolds += (h.second & kHoldLeftStick) != 0 ? 1 : 0;
      syncs = g_ptr.syncs, failures = g_ptr.syncFailures;
    }
    const uint64_t lastVpx = s.lastAppSyncAt.load(), nowMs = GetTickCount64();
    const std::string vpxAgo = lastVpx == 0 ? "" : std::to_string(nowMs > lastVpx ? nowMs - lastVpx : 0);
    for (size_t e = 0; e < 2; e++) {
      XrInteractionProfileState ps{XR_TYPE_INTERACTION_PROFILE_STATE};
      if (s.pointerAttached && s.next.getCurrentInteractionProfile && hand[e] != XR_NULL_PATH &&
          XR_SUCCEEDED(s.next.getCurrentInteractionProfile(s.handle, hand[e], &ps)))
        current[e] = ps.interactionProfile == XR_NULL_PATH ? "none" : pathText(s.next, s.instance, ps.interactionProfile);
    }
    const auto strs = [](const std::vector<std::string>& v) {
      std::vector<std::string> o;
      for (const std::string& x : v) o.push_back(jstr(x));
      return jlist(o);
    };
    add("pointer",
        "{\"actionSet\":" + jstr(state) + ",\"vpxProfiles\":" + strs(app) + ",\"merged\":" + strs(merged) + ",\"refused\":" + strs(refused) +
            ",\"ownSuggested\":" + strs(own) + ",\"noStick\":" + strs(noStick) + ",\"vpxStickActions\":" + std::to_string(stickHolds) +
            ",\"vpxActionsHeldBack\":" + std::to_string(holds) + ",\"attached\":" + (s.pointerAttached ? "true" : "false") +
            ",\"synced\":" + (s.pointerSynced ? "true" : "false") + ",\"syncs\":" + std::to_string(syncs) + ",\"syncFailures\":" + std::to_string(failures) +
            ",\"vpxSyncs\":" + std::to_string(s.appSyncs.load()) + ",\"selfSyncs\":" + std::to_string(s.selfSyncs) +
            ",\"lastVpxSyncMsAgo\":" + (vpxAgo.empty() ? "null" : vpxAgo) + ",\"profile\":{\"left\":" + (current[0].empty() ? "null" : jstr(current[0])) + ",\"right\":" + (current[1].empty() ? "null" : jstr(current[1])) + "}}",
        "pointer: action set " + state + "; VPX suggested " + joined(app, ", ", "nothing") + "; the layer's bindings ride in " + joined(merged, ", ", "none") +
            (refused.empty() ? "" : "; refused with them: " + joined(refused, ", ", "")) + (own.empty() ? "" : "; suggested by the layer alone: " + joined(own, ", ", "")) +
            "; " + std::to_string(holds) + " of VPX's actions on a trigger, the left menu button or the left thumbstick (" + std::to_string(stickHolds) +
            " on the stick)" + (noStick.empty() ? "" : "; no stick in the menu on " + joined(noStick, ", ", "")) + "; " + (s.pointerAttached ? "attached" : "not attached") +
            " in this session" + (s.pointerAttached ? std::string(", ") + (s.pointerSynced ? "synced" : "not synced yet") : "") + "; input synced " +
            std::to_string(syncs) + " time(s) with the layer's set (the layer's own: " + std::to_string(s.selfSyncs) + "); VPX synced " +
            std::to_string(s.appSyncs.load()) + " time(s), " + (vpxAgo.empty() ? std::string("never") : "last " + vpxAgo + " ms ago") +
            "; the runtime's profile now: left " + (current[0].empty() ? "unknown" : current[0]) + ", right " + (current[1].empty() ? "unknown" : current[1]));
  }
  return f;
}

// The report's turn in this xrEndFrame: logged at the session's first frame, sent whenever panelPipeReportSerial moved
// since the last one (a new connection, a request). The write goes on a thread of its own: a pipe write blocks while
// the companion is slow to read, and the render thread must never wait on it.
void reportTick(Session& s) {
  const uint32_t serial = panelPipeReportSerial();
  const bool first = !s.reportLogged;
  if (!first && serial == s.reportSerial) return;
  s.reportSerial = serial;
  if (!s.modulesRead) {
    s.modules = vrModules();
    s.modulesRead = true;
  }
  if (s.glVersion.empty()) readGlStrings(s);
  const std::vector<Fact> facts = sessionFacts(s);
  if (first) {
    s.reportLogged = true;
    logLine("session: report at this session's first frame (sent to the companion on every connection and on request):");
    for (const Fact& fact : facts) logLine("session: " + fact.text);
  }
  if (!panelPipeConnected()) return;
  std::string json = "{\"kind\":\"session\"";
  for (const Fact& fact : facts) json += ",\"" + fact.key + "\":" + fact.json;
  json += "}";
  if (json.size() > 60 * 1024) {
    logOnce("report_too_big", "session: the report is " + std::to_string(json.size()) + " bytes, over the pipe's 64 KiB message limit; not sent");
    return;
  }
  try {
    std::thread([json]() {
      try {
        if (!panelPipeSendMessage("CVS1", json)) logLine("session: the report could not be written to the pipe (the companion went?)");
      } catch (...) {
      }
    }).detach();
    logLine("session: report sent to the companion (" + std::to_string(json.size()) + " bytes)");
  } catch (...) {
    logOnce("report_thread", "session: could not start a thread to send the report; not sent");
  }
}

// D7.5: the camera's turn in this xrEndFrame: the two eyes of the app's projection layer (fov, rect, the swapchain
// record the hooks keep) to camera.cpp, which issues the GPU copy; nothing when the companion never asked.
void cameraTick(Session& s, const XrFrameEndInfo& info, const Control& c, std::unique_ptr<GlContextScope>& scope) {
  if (!c.camera.on && !s.cameraSeen) return;
  s.cameraSeen = c.camera.on;
  if (!s.camera) s.camera = std::make_unique<Camera>();
  if (!glReady(s, scope)) return;
  std::array<CameraView, 2> views{};
  size_t count = 0;
  for (uint32_t i = 0; i < info.layerCount && count == 0; i++) {
    const XrCompositionLayerBaseHeader* l = info.layers[i];
    if (!l || l->type != XR_TYPE_COMPOSITION_LAYER_PROJECTION) continue;
    const auto* p = reinterpret_cast<const XrCompositionLayerProjection*>(l);
    if (p->viewCount < 2 || !p->views) continue;
    std::lock_guard<std::mutex> lk(g_mutex);
    for (size_t e = 0; e < 2; e++) {
      const XrCompositionLayerProjectionView& pv = p->views[e];
      CameraView& v = views[e];
      v.fovLeft = pv.fov.angleLeft, v.fovRight = pv.fov.angleRight, v.fovUp = pv.fov.angleUp, v.fovDown = pv.fov.angleDown;
      v.rectX = pv.subImage.imageRect.offset.x, v.rectY = pv.subImage.imageRect.offset.y;
      v.rectW = pv.subImage.imageRect.extent.width, v.rectH = pv.subImage.imageRect.extent.height;
      v.arrayIndex = pv.subImage.imageArrayIndex;
      auto it = g_appSwapchains.find(pv.subImage.swapchain);
      if (it != g_appSwapchains.end()) {
        v.swapchain = *it->second;
        v.known = s.api == Api::OpenGL ? !v.swapchain.glImages.empty() : !v.swapchain.d3dImages.empty();
      }
    }
    count = 2;
  }
  s.camera->tick(c.camera, s.api == Api::OpenGL ? CameraApi::OpenGL : CameraApi::D3D11, s.device, count ? views.data() : nullptr, count);
}

// ---- the pointer (D8.10.3) --------------------------------------------------------------------------------------------
//
// The owner after the lobby night of 2026-12-03: "when in VR, I want to easily start the match. Can we use the Quest
// controllers to click start match and other menu items?" The layer adds its own action set to VPX's session (the hooks
// below: its bindings ride in the app's suggestions, its set in the app's attach and every sync of the app's), casts
// each hand's aim ray onto the panel quad at each frame (pointer.h), draws a laser and a dot, and tells the companion
// (CVP1): hover (the ray on the panel moved), click (the trigger went down there), leave, menu (the left controller's
// menu button). The companion turns u, v into mouse events on the panel page. Only while the control says "pointer":
// true (a protocol-6 companion in a match) and the panel is on screen; otherwise nothing is drawn or sent, and VPX's
// input is untouched apart from the left menu button, which is held back from VPX for as long as the pointer is on
// (Castcade's menu button in a match).

// CVP1 messages go out on a thread of their own: a pipe write blocks while the companion is slow to read, and neither
// VPX's input sync nor its frame may wait on it. A hover not yet written is replaced by the next one (the newest wins);
// everything else keeps its order. At most 32 wait; more are dropped (a companion that reads nothing).
class PointerOutbox {
 public:
  void push(const std::string& json, bool hover) {
    std::lock_guard<std::mutex> lk(m_);
    if (!started_) {
      try {
        std::thread([this] { run(); }).detach();
        started_ = true;
      } catch (...) {
        logOnce("pointer_outbox", "pointer: could not start the thread that writes to the companion; no hover or click is sent");
        return;
      }
    }
    if (hover && !q_.empty() && q_.back().hover) q_.back().json = json;
    else if (q_.size() < 32) q_.push_back({json, hover});
    cv_.notify_one();
  }

 private:
  struct Item {
    std::string json;
    bool hover = false;
  };
  void run() {
    for (;;) {
      Item it;
      {
        std::unique_lock<std::mutex> lk(m_);
        cv_.wait(lk, [this] { return !q_.empty(); });
        it = std::move(q_.front());
        q_.pop_front();
      }
      try {
        if (panelPipeConnected()) panelPipeSendMessage("CVP1", it.json);
      } catch (...) {
      }
    }
  }
  std::mutex m_;
  std::condition_variable cv_;
  std::deque<Item> q_;
  bool started_ = false;
};

PointerOutbox& pointerOutbox() {
  static PointerOutbox* o = new PointerOutbox();  // never freed: its thread runs until the process ends (the dll is pinned)
  return *o;
}

float clamp01(float v) { return v < 0.0f ? 0.0f : v > 1.0f ? 1.0f : v; }

std::string pointerJson(const char* kind, float u, float v) {
  return std::string("{\"kind\":\"") + kind + "\",\"u\":" + fixed(clamp01(u), 4) + ",\"v\":" + fixed(clamp01(v), 4) + "}";
}

const char* handName(size_t e) { return e == 0 ? "left" : "right"; }

// The path's text, or "" (the runtime did not give it).
std::string pathText(const Next& n, XrInstance instance, XrPath path) {
  if (!n.pathToString || path == XR_NULL_PATH) return "";
  uint32_t count = 0;
  if (XR_FAILED(n.pathToString(instance, path, 0, &count, nullptr)) || count == 0 || count > 1024) return "";
  std::string text(count, '\0');
  if (XR_FAILED(n.pathToString(instance, path, count, &count, text.data()))) return "";
  return std::string(text.c_str());
}

// The controller profiles the layer adds its bindings to (in the app's own call for that profile; never one the app
// does not suggest, except the two at kPointerOwnProfiles): the input that clicks (the index trigger, or the simple
// controller's select), whether the left controller has a menu button there and (D8.10.6) a thumbstick (x, y, click).
// Each hand's aim pose on all of them.
// A profile the runtime does not know, or a path it refuses, fails the merged call: the app's own call then goes as it
// was (Hook_xrSuggestInteractionProfileBindings), so the worst case is no pointer on that profile.
struct PointerProfile {
  const char* profile;
  const char* select;
  bool menu;
  bool stick;
};
constexpr PointerProfile kPointerProfiles[] = {
    {"/interaction_profiles/oculus/touch_controller", "trigger/value", true, true},
    {"/interaction_profiles/meta/touch_plus_controller", "trigger/value", true, true},
    {"/interaction_profiles/meta/touch_controller_plus", "trigger/value", true, true},
    {"/interaction_profiles/meta/touch_pro_controller", "trigger/value", true, true},
    {"/interaction_profiles/meta/touch_controller_quest_2", "trigger/value", true, true},
    {"/interaction_profiles/meta/touch_controller_quest_1_rift_s", "trigger/value", true, true},
    {"/interaction_profiles/meta/touch_controller_rift_cv1", "trigger/value", true, true},
    {"/interaction_profiles/khr/simple_controller", "select/click", true, false},
    {"/interaction_profiles/valve/index_controller", "trigger/click", false, true},
    {"/interaction_profiles/htc/vive_controller", "trigger/click", true, false},
    {"/interaction_profiles/microsoft/motion_controller", "trigger/value", true, true},
};
// Suggested by the layer alone at the first attach when the app suggested nothing for them (an app that suggests
// another profile only): the Quest's own profile, and the one every runtime must offer.
constexpr const char* kPointerOwnProfiles[] = {"/interaction_profiles/oculus/touch_controller", "/interaction_profiles/khr/simple_controller"};

const PointerProfile* pointerProfile(const std::string& profile) {
  for (const PointerProfile& p : kPointerProfiles)
    if (profile == p.profile) return &p;
  return nullptr;
}

// What an app binding's path means for holding back (kHold*): a hand's trigger (or the simple controller's select),
// the left controller's menu button, or (D8.10.6) the left thumbstick: the stick itself, an axis, its click or a dpad
// direction made of it (XR_EXT_dpad_binding). Anything else: 0. A touch (a finger resting on it) is no press.
uint32_t holdBitsFor(const std::string& path) {
  static const std::string left = "/user/hand/left/input/", right = "/user/hand/right/input/";
  const bool l = path.rfind(left, 0) == 0, r = path.rfind(right, 0) == 0;
  if (!l && !r) return 0;
  const std::string rest = path.substr(l ? left.size() : right.size());
  if (rest == "trigger" || rest == "trigger/value" || rest == "trigger/click" || rest == "select" || rest == "select/click") return l ? kHoldLeftTrigger : kHoldRightTrigger;
  if (l && (rest == "menu" || rest == "menu/click")) return kHoldLeftMenu;
  if (l && (rest == "thumbstick" || (rest.rfind("thumbstick/", 0) == 0 && rest != "thumbstick/touch"))) return kHoldLeftStick;
  return 0;
}

// The pointer's action set in `instance`, once per process (under g_ptr.m). False when there is none: the runtime
// refused part of it (said once; VPX's input is then untouched), or it belongs to another instance.
bool ensurePointerSet(const Next& n, XrInstance instance) {
  if (g_ptr.tried) return g_ptr.ok && g_ptr.instance == instance;
  g_ptr.tried = true;
  g_ptr.instance = instance;
  const auto fail = [&](const std::string& what, XrResult r) {
    g_ptr.why = what + " failed (" + resultName(n, instance, r) + ")";
    logLine("pointer: " + g_ptr.why + "; no controller pointer in this process (VPX's input is untouched)");
    return false;
  };
  XrResult r = n.stringToPath(instance, "/user/hand/left", &g_ptr.hand[0]);
  if (XR_FAILED(r)) return fail("xrStringToPath(/user/hand/left)", r);
  r = n.stringToPath(instance, "/user/hand/right", &g_ptr.hand[1]);
  if (XR_FAILED(r)) return fail("xrStringToPath(/user/hand/right)", r);
  XrActionSetCreateInfo si{XR_TYPE_ACTION_SET_CREATE_INFO};
  strcpy_s(si.actionSetName, "castcade_pointer");
  strcpy_s(si.localizedActionSetName, "Castcade pointer");
  si.priority = 0;
  r = n.createActionSet(instance, &si, &g_ptr.set);
  if (XR_FAILED(r)) return fail("xrCreateActionSet(castcade_pointer)", r);
  const auto action = [&](const char* name, const char* localized, XrActionType type, XrAction& out) {
    XrActionCreateInfo ai{XR_TYPE_ACTION_CREATE_INFO};
    strcpy_s(ai.actionName, name);
    strcpy_s(ai.localizedActionName, localized);
    ai.actionType = type;
    ai.countSubactionPaths = 2;
    ai.subactionPaths = g_ptr.hand;
    return n.createAction(g_ptr.set, &ai, &out);
  };
  r = action("castcade_select", "Castcade: click the panel", XR_ACTION_TYPE_BOOLEAN_INPUT, g_ptr.select);
  if (XR_FAILED(r)) return fail("xrCreateAction(castcade_select)", r);
  r = action("castcade_aim", "Castcade: point at the panel", XR_ACTION_TYPE_POSE_INPUT, g_ptr.aim);
  if (XR_FAILED(r)) return fail("xrCreateAction(castcade_aim)", r);
  r = action("castcade_menu", "Castcade: the match menu", XR_ACTION_TYPE_BOOLEAN_INPUT, g_ptr.menu);
  if (XR_FAILED(r)) return fail("xrCreateAction(castcade_menu)", r);
  // D8.10.6: the left stick's axes and click (bound on the left hand only).
  r = action("castcade_stick_x", "Castcade: menu left and right", XR_ACTION_TYPE_FLOAT_INPUT, g_ptr.stickX);
  if (XR_FAILED(r)) return fail("xrCreateAction(castcade_stick_x)", r);
  r = action("castcade_stick_y", "Castcade: menu up and down", XR_ACTION_TYPE_FLOAT_INPUT, g_ptr.stickY);
  if (XR_FAILED(r)) return fail("xrCreateAction(castcade_stick_y)", r);
  r = action("castcade_stick_click", "Castcade: choose in the menu", XR_ACTION_TYPE_BOOLEAN_INPUT, g_ptr.stickClick);
  if (XR_FAILED(r)) return fail("xrCreateAction(castcade_stick_click)", r);
  g_ptr.ok = true;
  logLine("pointer: the layer's action set is made (each hand's aim pose and trigger, the left menu button, the left thumbstick); it rides with VPX's");
  return true;
}

// The layer's bindings for one profile (under g_ptr.m, the set made), with the left stick's (D8.10.6) when `stick` and
// the profile has one. Empty when the layer knows no such profile or a path does not resolve.
std::vector<XrActionSuggestedBinding> pointerBindings(const Next& n, XrInstance instance, const PointerProfile& p, bool stick) {
  std::vector<XrActionSuggestedBinding> out;
  const auto bind = [&](XrAction a, const std::string& path) {
    XrPath x = XR_NULL_PATH;
    if (XR_FAILED(n.stringToPath(instance, path.c_str(), &x))) return false;
    out.push_back({a, x});
    return true;
  };
  for (const char* hand : {"left", "right"}) {
    const std::string at = std::string("/user/hand/") + hand + "/input/";
    if (!bind(g_ptr.aim, at + "aim/pose") || !bind(g_ptr.select, at + p.select)) return {};
  }
  if (p.menu && !bind(g_ptr.menu, "/user/hand/left/input/menu/click")) return {};
  if (stick && p.stick &&
      (!bind(g_ptr.stickX, "/user/hand/left/input/thumbstick/x") || !bind(g_ptr.stickY, "/user/hand/left/input/thumbstick/y") ||
       !bind(g_ptr.stickClick, "/user/hand/left/input/thumbstick/click")))
    return {};
  return out;
}

// At the first attach: the layer's own suggestion for kPointerOwnProfiles the app made none for (under g_ptr.m).
void pointerOwnSuggestions(const Next& n, XrInstance instance) {
  if (g_ptr.ownDone) return;
  g_ptr.ownDone = true;
  for (const char* profile : kPointerOwnProfiles) {
    bool app = false;
    for (const std::string& p : g_ptr.appProfiles) app = app || p == profile;
    if (app) continue;
    const PointerProfile* pp = pointerProfile(profile);
    XrPath path = XR_NULL_PATH;
    if (!pp || XR_FAILED(n.stringToPath(instance, profile, &path))) continue;
    // D8.10.6: with the stick first; refused, the 0.9 bindings without it.
    XrResult r = XR_ERROR_VALIDATION_FAILURE;
    for (const bool stick : {true, false}) {
      if (!stick && !pp->stick) break;
      std::vector<XrActionSuggestedBinding> b = pointerBindings(n, instance, *pp, stick);
      if (b.empty()) continue;
      XrInteractionProfileSuggestedBinding sb{XR_TYPE_INTERACTION_PROFILE_SUGGESTED_BINDING};
      sb.interactionProfile = path;
      sb.countSuggestedBindings = static_cast<uint32_t>(b.size());
      sb.suggestedBindings = b.data();
      r = n.suggestInteractionProfileBindings(instance, &sb);
      if (XR_SUCCEEDED(r)) {
        if (!stick) g_ptr.noStick.push_back(profile);
        break;
      }
    }
    if (XR_SUCCEEDED(r)) g_ptr.own.push_back(profile);
    logLine(std::string("pointer: VPX suggested nothing for ") + profile + (XR_SUCCEEDED(r) ? "; the layer suggested its own bindings for it" : "; the layer's own suggestion for it was refused (" + resultName(n, instance, r) + ")"));
  }
}

// After a sync of the app's that carried the layer's set: each hand's trigger against the panel (pointer.h), the menu
// button, the left stick against the open menu (D8.10.6), which of the app's inputs VPX must read as let go until the
// next sync, and the clicks and moves to send.
void pointerAfterSync(Session& s, XrResult synced) {
  const Control c = panelPipeControl();
  XrAction select = XR_NULL_HANDLE, menu = XR_NULL_HANDLE, stickX = XR_NULL_HANDLE, stickY = XR_NULL_HANDLE, stickClick = XR_NULL_HANDLE;
  XrPath hand[2] = {XR_NULL_PATH, XR_NULL_PATH};
  {
    std::lock_guard<std::mutex> lk(g_ptr.m);
    select = g_ptr.select, menu = g_ptr.menu, hand[0] = g_ptr.hand[0], hand[1] = g_ptr.hand[1];
    stickX = g_ptr.stickX, stickY = g_ptr.stickY, stickClick = g_ptr.stickClick;
    g_ptr.syncs++;
  }
  // Not focused: every action reads inactive (the runtime's menu is up); a press then is nobody's.
  const bool focused = synced != XR_SESSION_NOT_FOCUSED;
  const auto held = [&](XrAction a, XrPath sub) {
    XrActionStateGetInfo gi{XR_TYPE_ACTION_STATE_GET_INFO};
    gi.action = a;
    gi.subactionPath = sub;
    XrActionStateBoolean st{XR_TYPE_ACTION_STATE_BOOLEAN};
    return focused && XR_SUCCEEDED(s.next.getActionStateBoolean(s.handle, &gi, &st)) && st.isActive == XR_TRUE && st.currentState == XR_TRUE;
  };
  const auto axis = [&](XrAction a, XrPath sub) {
    XrActionStateGetInfo gi{XR_TYPE_ACTION_STATE_GET_INFO};
    gi.action = a;
    gi.subactionPath = sub;
    XrActionStateFloat st{XR_TYPE_ACTION_STATE_FLOAT};
    return focused && a != XR_NULL_HANDLE && XR_SUCCEEDED(s.next.getActionStateFloat(s.handle, &gi, &st)) && st.isActive == XR_TRUE ? st.currentState : 0.0f;
  };
  // D8.10.6: the left stick is the menu's while the companion says the menu is open (with the pointer on).
  const bool menuOpen = c.pointer && c.menu;
  uint32_t bits = 0;
  std::vector<std::string> out;
  {
    std::lock_guard<std::mutex> lk(s.pointerM);
    for (size_t e = 0; e < 2; e++) {
      const bool down = c.pointer && held(select, hand[e]);
      const PointerStepResult st = pointerStep(s.hands[e], c.pointer && s.ray[e].on, down);
      if (st.hold) bits |= e == 0 ? kHoldLeftTrigger : kHoldRightTrigger;
      if (st.click) {
        s.activeHand = static_cast<int>(e);
        out.push_back(pointerJson("click", s.ray[e].u, s.ray[e].v));
        logLine(std::string("pointer: click at ") + fixed(clamp01(s.ray[e].u), 3) + ", " + fixed(clamp01(s.ray[e].v), 3) + " of the panel (" + handName(e) + " hand)");
      }
    }
    const bool menuNow = c.pointer && held(menu, hand[0]);
    if (menuNow && !s.menuDown) {
      out.push_back("{\"kind\":\"menu\"}");
      logLine("pointer: the left menu button (the match menu)");
    }
    s.menuDown = menuNow;
    const bool clickNow = stickClick != XR_NULL_HANDLE && held(stickClick, hand[0]);
    const StickStepResult sr = stickStep(s.stick, menuOpen, menuOpen ? axis(stickX, hand[0]) : 0.0f, menuOpen ? axis(stickY, hand[0]) : 0.0f, clickNow, GetTickCount64());
    if (sr.key != StickKey::None) out.push_back(std::string("{\"kind\":\"nav\",\"key\":\"") + stickKeyName(sr.key) + "\"}");
    if (sr.choose) {
      out.push_back("{\"kind\":\"nav\",\"key\":\"choose\"}");
      logLine("pointer: the left thumbstick's click (choose in the menu)");
    }
    if (sr.key != StickKey::None) logOnce("pointer_stick_first", std::string("pointer: the first push of the left thumbstick in the menu (") + stickKeyName(sr.key) + ")");
  }
  if (c.pointer) bits |= kHoldLeftMenu;
  if (menuOpen) bits |= kHoldLeftStick;
  g_holdBits.store(bits);
  for (const std::string& m : out) pointerOutbox().push(m, false);
}

// Whether VPX must read `action` (of the app's) as let go now: it is bound to inputs the layer holds back, every one of
// them that `sub` (a hand, or none for both) covers is held now.
bool holdsBack(XrAction action, XrPath sub, uint32_t bits) {
  std::lock_guard<std::mutex> lk(g_ptr.m);
  const auto it = g_ptr.holds.find(action);
  if (it == g_ptr.holds.end()) return false;
  uint32_t m = it->second;
  if (sub == g_ptr.hand[0]) m &= kHoldLeftTrigger | kHoldLeftMenu | kHoldLeftStick;
  else if (sub == g_ptr.hand[1]) m &= kHoldRightTrigger;
  else if (sub != XR_NULL_PATH) return false;
  return m != 0 && (m & ~bits) == 0;
}

// The pointer's picture, premultiplied BGRA, 64 x 32: the dot in the left half (a white disc in an Arcaid-cyan ring,
// soft at its edge) and the beam in the right half (cyan, white along its middle, fading to nothing at its sides; the
// same all the way down, so the quad stretches it to any length).
void pointerPixels(std::vector<uint8_t>& px) {
  px.assign(static_cast<size_t>(64) * 32 * 4, 0);
  const float cyan[3] = {79.0f / 255.0f, 214.0f / 255.0f, 1.0f};  // --aw-cyan #4FD6FF
  const auto put = [&](int x, int y, float mixWhite, float a) {
    a = clamp01(a);
    float rgb[3];
    for (int k = 0; k < 3; k++) rgb[k] = cyan[k] + (1.0f - cyan[k]) * clamp01(mixWhite);
    uint8_t* p = px.data() + (static_cast<size_t>(y) * 64 + x) * 4;
    p[0] = static_cast<uint8_t>(std::lround(rgb[2] * a * 255.0f));
    p[1] = static_cast<uint8_t>(std::lround(rgb[1] * a * 255.0f));
    p[2] = static_cast<uint8_t>(std::lround(rgb[0] * a * 255.0f));
    p[3] = static_cast<uint8_t>(std::lround(a * 255.0f));
  };
  for (int y = 0; y < 32; y++) {
    for (int x = 0; x < 32; x++) {
      const float d = std::hypot(static_cast<float>(x) + 0.5f - 16.0f, static_cast<float>(y) + 0.5f - 16.0f);
      put(x, y, d < 8.0f ? 1.0f : 8.0f + 1.0f - d, 15.0f - d);
    }
    for (int x = 0; x < 32; x++) {
      const float across = std::fabs(static_cast<float>(x) + 0.5f - 16.0f) / 16.0f;
      put(32 + x, y, 1.0f - across * 2.5f, (1.0f - across) * (1.0f - across) * 0.9f);
    }
  }
}

// The pointer's turn in this xrEndFrame: each hand's aim ray cast onto the panel (drawn this frame at `pose` in VIEW
// space, `w` x `h` metres, when `panelUp`), the hover or leave to the companion. Returns the rays for the quads.
std::array<Session::HandRay, 2> pointerTick(Session& s, XrTime when, const Control& c, bool panelUp, const XrPosef& pose, float w, float h,
                                             std::unique_ptr<GlContextScope>& scope) {
  std::array<Session::HandRay, 2> rays{};
  if (c.pointer && panelUp && !s.pointerAttached)
    logOnce("pointer_not_attached", "pointer: the companion asks for the pointer, but the layer's action set is not in this session (VPX attached none, or the "
                                    "runtime refused it); no laser, and VPX's input is untouched");
  const uint64_t now = GetTickCount64();
  const uint64_t lastApp = s.lastAppSyncAt.load();
  // D8.10.3.2: the pointer is up in this session once the companion asks for it with the layer's set attached; 10 s
  // later one line says whether input is being synced (the rig's proof: VPX through OpenComposite syncs only in the
  // session's first 170 ms, and a runtime reads buttons only at a sync).
  if (c.pointer && s.pointerAttached && s.pointerUpAt == 0) {
    s.pointerUpAt = now;
    logLine("pointer: the pointer is up in this session (the companion asks for it; the layer's set is attached)");
  }
  if (s.pointerUpAt != 0 && !s.pointerDiagLogged && now - s.pointerUpAt >= 10000) {
    s.pointerDiagLogged = true;
    std::string left = "unknown";
    XrPath hand = XR_NULL_PATH;
    {
      std::lock_guard<std::mutex> lk(g_ptr.m);
      hand = g_ptr.hand[0];
    }
    XrInteractionProfileState ps{XR_TYPE_INTERACTION_PROFILE_STATE};
    if (s.next.getCurrentInteractionProfile && hand != XR_NULL_PATH) {
      const XrResult r = s.next.getCurrentInteractionProfile(s.handle, hand, &ps);
      left = XR_FAILED(r) ? "unknown (" + resultName(s.next, s.instance, r) + ")"
             : ps.interactionProfile == XR_NULL_PATH ? "none"
                                                    : pathText(s.next, s.instance, ps.interactionProfile);
    }
    logLine("pointer: 10 s after the pointer came up: VPX synced its input " + std::to_string(s.appSyncs.load()) + " time(s) in this session, the layer " +
            std::to_string(s.selfSyncs) + " time(s) of its own; VPX's last sync " +
            (lastApp == 0 ? std::string("never happened") : "was " + std::to_string(now > lastApp ? now - lastApp : 0) + " ms ago") +
            "; the runtime's profile for the left hand: " + left);
  }
  // D8.10.3.2: the layer's set rides on VPX's syncs, but a VPX that stops syncing (through OpenComposite: after its
  // first 170 ms) would leave the buttons frozen at that sync. So while the pointer is on, a VPX quiet for 250 ms (or
  // never synced 2 s after the attach) has the layer sync once a frame (pointerSelfSyncDue), with VPX's last active
  // sets beside its own: VPX's actions stay active (a sync of the layer's set alone would make them inactive). A VPX
  // that syncs again every frame is never quiet that long, and the layer steps aside by itself.
  const bool due = c.pointer && s.pointerAttached && pointerSelfSyncDue(now, s.attachedAt.load(), lastApp);
  constexpr uint32_t kMaxSelfSyncLogs = 20;
  const auto syncLog = [&](const std::string& line) {
    if (s.selfSyncLogs < kMaxSelfSyncLogs) {
      s.selfSyncLogs++;
      logLine(line);
    } else {
      logOnce("pointer_self_sync_log_limit", "pointer: VPX keeps stopping and starting its input syncs; further changes are not logged");
    }
  };
  if (due) {
    XrActionSet ours = XR_NULL_HANDLE;
    {
      std::lock_guard<std::mutex> lk(g_ptr.m);
      ours = g_ptr.set;
    }
    std::vector<XrActiveActionSet> sets;
    if (s.selfSyncWithAppSets) {
      std::lock_guard<std::mutex> lk(s.appSetsM);
      sets = s.appActiveSets;
    }
    sets.push_back({ours, XR_NULL_PATH});
    XrActionsSyncInfo si{XR_TYPE_ACTIONS_SYNC_INFO};
    si.countActiveActionSets = static_cast<uint32_t>(sets.size());
    si.activeActionSets = sets.data();
    XrResult r = s.next.syncActions(s.handle, &si);
    if (XR_FAILED(r) && sets.size() > 1) {
      // One of VPX's sets may be gone (OpenComposite's probe set, say): from now on the layer's set alone.
      s.selfSyncWithAppSets = false;
      logLine("pointer: the runtime refused the layer's sync with VPX's last active sets (" + resultName(s.next, s.instance, r) +
              "); the layer syncs its own set alone from now on");
      XrActiveActionSet alone{ours, XR_NULL_PATH};
      si.countActiveActionSets = 1;
      si.activeActionSets = &alone;
      r = s.next.syncActions(s.handle, &si);
    }
    if (!s.selfSyncing) {
      s.selfSyncing = true;
      const std::string quiet = lastApp == 0 ? "VPX has not synced its input since the layer's set was attached " + std::to_string(now - s.attachedAt.load()) + " ms ago"
                                             : "VPX has not synced its input for " + std::to_string(now - lastApp) + " ms";
      syncLog("pointer: " + quiet + "; the layer syncs input once a frame (VPX's last active sets with its own) until VPX syncs again (" +
              resultName(s.next, s.instance, r) + ")");
    }
    if (XR_SUCCEEDED(r)) {
      s.selfSyncs++;
      s.pointerSynced = true;
      pointerAfterSync(s, r);
    } else {
      g_holdBits.store(0);
      {
        std::lock_guard<std::mutex> lk(g_ptr.m);
        g_ptr.syncFailures++;
      }
      logOnce("pointer_self_sync_refused", "pointer: the runtime refused the layer's own sync (" + resultName(s.next, s.instance, r) + "); no click while that holds");
    }
  } else if (s.selfSyncing) {
    s.selfSyncing = false;
    if (c.pointer && s.pointerAttached) {
      syncLog("pointer: VPX syncs its input again (the layer made " + std::to_string(s.selfSyncs) + " sync(s) of its own so far); the layer's set rides on VPX's syncs");
    } else {
      // The pointer is off: nothing of VPX's is held back any more (VPX may not sync to hear it from pointerAfterSync).
      g_holdBits.store(0);
      syncLog("pointer: the pointer is off; the layer stops syncing input of its own");
    }
  }
  const bool live = c.pointer && panelUp && s.pointerAttached && s.pointerSynced;
  if (live) {
    if (!s.aimSpacesTried) {
      s.aimSpacesTried = true;
      XrAction aim = XR_NULL_HANDLE;
      XrPath hand[2] = {XR_NULL_PATH, XR_NULL_PATH};
      {
        std::lock_guard<std::mutex> lk(g_ptr.m);
        aim = g_ptr.aim, hand[0] = g_ptr.hand[0], hand[1] = g_ptr.hand[1];
      }
      for (size_t e = 0; e < 2; e++) {
        XrActionSpaceCreateInfo ci{XR_TYPE_ACTION_SPACE_CREATE_INFO};
        ci.action = aim;
        ci.subactionPath = hand[e];
        ci.poseInActionSpace.orientation.w = 1.0f;
        const XrResult r = s.next.createActionSpace(s.handle, &ci, &s.aimSpace[e]);
        if (XR_FAILED(r)) {
          s.aimSpace[e] = XR_NULL_HANDLE;
          logLine(std::string("pointer: xrCreateActionSpace for the ") + handName(e) + " hand failed (" + resultName(s.next, s.instance, r) + "); no laser from it");
        }
      }
    }
    if (!s.pointer.released) {
      std::vector<uint8_t> px;
      pointerPixels(px);
      upload(s, s.pointer, scope, px.data(), 64, 32);
    }
    const PlacePose quad{{pose.orientation.x, pose.orientation.y, pose.orientation.z, pose.orientation.w}, {pose.position.x, pose.position.y, pose.position.z}};
    for (size_t e = 0; e < 2 && !s.off; e++) {
      if (s.aimSpace[e] == XR_NULL_HANDLE) continue;
      XrSpaceLocation loc{XR_TYPE_SPACE_LOCATION};
      if (XR_FAILED(s.next.locateSpace(s.aimSpace[e], s.view, when, &loc))) continue;
      const XrSpaceLocationFlags need = XR_SPACE_LOCATION_ORIENTATION_VALID_BIT | XR_SPACE_LOCATION_POSITION_VALID_BIT;
      if ((loc.locationFlags & need) != need) continue;
      const PlaceVec o{loc.pose.position.x, loc.pose.position.y, loc.pose.position.z};
      const PlaceVec d = pointerForward({loc.pose.orientation.x, loc.pose.orientation.y, loc.pose.orientation.z, loc.pose.orientation.w});
      const PointerHit hit = pointerHitQuad(quad, w, h, o, d);
      if (!hit.facing) continue;
      rays[e] = {hit.nearby, hit.on, hit.u, hit.v, hit.distance, o, d, hit.at};
    }
  }
  std::string msg;
  bool hover = false;
  {
    std::lock_guard<std::mutex> lk(s.pointerM);
    s.ray = rays;
    int a = s.activeHand == 0 ? 0 : 1;
    if (!rays[a].on && rays[1 - a].on) a = 1 - a, s.activeHand = a;
    if (rays[a].on) {
      const float u = clamp01(rays[a].u), v = clamp01(rays[a].v);
      // At most 30 a second, and only when the ray moved more than a few of the page's pixels (a hand never holds still).
      if (!s.hovering || ((std::fabs(u - s.hoverU) > 0.003f || std::fabs(v - s.hoverV) > 0.003f) && now - s.hoverAt >= 33)) {
        s.hovering = true;
        s.hoverU = u, s.hoverV = v, s.hoverAt = now;
        msg = pointerJson("hover", u, v);
        hover = true;
      }
    } else if (s.hovering) {
      s.hovering = false;
      msg = "{\"kind\":\"leave\"}";
    }
  }
  if (!msg.empty()) pointerOutbox().push(msg, hover);
  const bool shown = rays[0].nearby || rays[1].nearby;
  if (shown != s.pointerShown) {
    s.pointerShown = shown;
    if (shown) logOnce("pointer_first", "pointer: the first laser on the panel in this process (the trigger there clicks, and VPX does not see it)");
  }
  return rays;
}

// The layers of this frame into s.layers. False: send the app's frame as it is.
bool compose(Session& s, const XrFrameEndInfo& info, const Control& c) {
  static const XrPosef lowPose = facingEye(kPanelLowOffset), centrePose = facingEye(kPanelCentreOffset);
  static const XrPosef backdropPose = ahead(kBackdropDistanceM), shadePose = ahead(kShadeDistanceM);
  std::unique_ptr<GlContextScope> scope;
  noteProjection(s, info);
  try {
    reportTick(s);
  } catch (...) {
    logOnce("report_fault", "session: a fault while building the session report; no report this time");
  }
  cameraTick(s, info, c, scope);
  uploadStream(s, s.panel, Stream::Panel, scope);
  uploadStream(s, s.scoreboard, Stream::Scoreboard, scope);  // D8.12: a frame only when its picture changed (and every 2 s)
  // D7.6.1: the calibration pattern takes the video's place while asked (the companion's frames are taken, not shown).
  const bool pattern = c.test == TestPattern::Pattern;
  if (pattern != s.patternOn) {
    s.patternOn = pattern;
    logLine(pattern ? "test: calibration pattern on: theater shows the layer's own stereo grid instead of the companion's picture"
                    : "test: calibration pattern off");
  }
  if (pattern) patternTick(s, scope);
  // Video frames only matter in theater; one that arrives meanwhile is still taken (newest wins), not uploaded.
  videoRingTick(s, c);  // D10.2
  if (c.mode == ViewMode::Theater && !pattern) uploadVideo(s, c, scope);
  else panelPipeTake(Stream::Video, s.pixels, s.pixelsW, s.pixelsH);
  if (s.off) return false;
  stepMode(s, wantedMode(s, c), info.displayTime);
  const int level = static_cast<int>(s.fade * kShadeLevels + 0.5);
  if (s.shown == ViewMode::Theater || level > 0) uploadShade(s, level, scope);
  if (s.off) return false;
  // D8.12: the scoreboard, while the control asks for it and its frames are live (a companion that went takes it away
  // within 5 s, as it does the panel), over the player's own table (hidden) and beside the theater screen; never with
  // the panel (which shows the scores itself) or the calibration pattern.
  const bool scoreUp = c.scoreboard && !pattern && s.shown != ViewMode::Panel && s.scoreboard.released && s.scoreboard.width > 0 && panelPipeLive(Stream::Scoreboard);
  // D8.12.3: in the room when the control says so. The place is captured the first time the scoreboard is shown that
  // way in this session, and again at each "place it again" (a request on the pipe, taken even while the panel hides
  // the scoreboard: the in-game menu that sends it is on the panel). Until a capture succeeds the quad is head-locked,
  // as it is for a control without the anchor.
  const uint32_t placeSerial = panelPipeScoreboardPlaceSerial();
  if (placeSerial != s.scorePlaceSerial) {
    s.scorePlaceSerial = placeSerial;
    s.scoreGazeAskedAt = GetTickCount64();
  }
  if (s.scoreGazeAskedAt != 0 && GetTickCount64() - s.scoreGazeAskedAt > kScoreboardGazeWaitMs) {
    s.scoreGazeAskedAt = 0;
    logLine("scoreboard: asked to be placed again, but the runtime gave no pose for the head in time; it stays where it was");
  }
  bool scoreRoom = false;
  if (c.scoreboard && c.scoreboardRoom) {
    // The other corner is asked after a "place it again": back to the corner rule, from the same capture.
    if (s.scoreAnchored && s.scoreAnchor.atGaze && s.scoreCornerLeft != c.scoreboardLeft) {
      s.scoreAnchor.atGaze = false;
      logLine(std::string("scoreboard: the corner changed: up and to the ") + (c.scoreboardLeft ? "left" : "right") + " of where the head faced when it was placed");
    }
    s.scoreCornerLeft = c.scoreboardLeft;
    const bool gaze = s.scoreGazeAskedAt != 0;
    if (gaze || (scoreUp && !s.scoreAnchored)) {
      if (!ensureSpaces(s)) return false;
      if (placeScoreboard(s, info.displayTime, gaze)) s.scoreGazeAskedAt = 0;
    }
    scoreRoom = s.scoreAnchored;
  } else {
    s.scoreGazeAskedAt = 0;  // a request without the room anchor on the control places nothing
  }
  // D8.12.3.2: while the board is shown in the room (and no "place it again" waits for a pose), watch whether the head
  // can still see it. Not shown, or on the head: nothing to watch, and a count that ran is forgotten.
  if (scoreUp && scoreRoom && s.scoreGazeAskedAt == 0) {
    watchScoreboard(s, info.displayTime, c);
  } else {
    s.scoreWatch = {};
    s.scoreWatchAt = 0;
  }
  const int scoreNow = scoreUp ? (c.scoreboardLeft ? 1 : 0) + (scoreRoom ? 2 : 0) : -1;
  if (scoreNow != s.scoreboardShown) {
    s.scoreboardShown = scoreNow;
    logLine(scoreUp ? std::string("scoreboard: shown ") + (scoreRoom ? "fixed in the room" : c.scoreboardLeft ? "top left" : "top right") + ", " +
                          std::to_string(s.scoreboard.width) + "x" + std::to_string(s.scoreboard.height) + " frame"
                    : std::string("scoreboard: not shown"));
  }
  // D8.10.3: the pointer, over the panel only (the quad's place and size as drawn below); with no panel on screen it
  // draws nothing and says "leave" once.
  const float panelW = c.panelCentre ? kPanelCentreWidthM : kPanelLowWidthM;
  const float panelH = s.panel.width > 0 ? panelW * static_cast<float>(s.panel.height) / static_cast<float>(s.panel.width) : 0.0f;
  const XrPosef& panelPose = c.panelCentre ? centrePose : lowPose;
  const auto rays = pointerTick(s, info.displayTime, c, s.shown == ViewMode::Panel && s.panel.released && panelH > 0.0f, panelPose, panelW, panelH, scope);
  if (s.off) return false;
  if (s.shown == ViewMode::Hidden && level == 0 && !scoreUp) return false;

  s.layers.clear();
  size_t used = 0;
  uint32_t dropped = 0;
  for (uint32_t i = 0; i < info.layerCount; i++) {
    const XrCompositionLayerBaseHeader* l = info.layers[i];
    // Theater: the app's own world goes (OpenComposite submits VPX's two eyes as one XrCompositionLayerProjection);
    // anything else it submits (a quad of its own UI) stays.
    if (s.shown == ViewMode::Theater && l && l->type == XR_TYPE_COMPOSITION_LAYER_PROJECTION) {
      dropped++;
      continue;
    }
    s.layers.push_back(l);
  }
  if (dropped) logOnce("theater_dropped", "theater: removed " + std::to_string(dropped) + " projection layer(s) of the app's " + std::to_string(info.layerCount) + " layer(s)");
  const auto add = [&](XrCompositionLayerQuad& q) { s.layers.push_back(reinterpret_cast<const XrCompositionLayerBaseHeader*>(&q)); };
  const auto w = [](const Surface& surf) { return static_cast<int32_t>(surf.width); };
  if (s.shown == ViewMode::Panel && s.panel.released) {
    add(quadAt(s, used++, s.view, s.panel, XR_EYE_VISIBILITY_BOTH, 0, w(s.panel), panelPose, {panelW, panelH}, true));
    // D8.10.3: each hand's laser while its ray is near the panel, then the dot where it lands on it (over the beams).
    if (s.pointer.released) {
      const PlacePose quad{{panelPose.orientation.x, panelPose.orientation.y, panelPose.orientation.z, panelPose.orientation.w},
                           {panelPose.position.x, panelPose.position.y, panelPose.position.z}};
      const auto pose = [](const PlacePose& p) {
        XrPosef x{};
        x.orientation = {p.orientation.x, p.orientation.y, p.orientation.z, p.orientation.w};
        x.position = {p.position.x, p.position.y, p.position.z};
        return x;
      };
      for (const auto& r : rays) {
        if (!r.nearby) continue;
        const PointerBeam b = pointerBeamPose(r.origin, r.dir, r.distance, {0.0f, 0.0f, 0.0f});
        if (b.ok) add(quadAt(s, used++, s.view, s.pointer, XR_EYE_VISIBILITY_BOTH, 32, 32, pose(b.pose), {kPointerBeamWidthM, b.length}, true));
      }
      for (const auto& r : rays)
        if (r.on) add(quadAt(s, used++, s.view, s.pointer, XR_EYE_VISIBILITY_BOTH, 0, 32, pose(pointerDotPose(quad, r.at)), {kPointerDotM, kPointerDotM}, true));
    }
  } else if (s.shown == ViewMode::Theater && s.shade.released) {
    add(quadAt(s, used++, s.view, s.shade, XR_EYE_VISIBILITY_BOTH, 0, w(s.shade), backdropPose, {kBackdropSizeM, kBackdropSizeM}, false));
    // D7.6.1: the pattern, while asked, is a side-by-side picture like a VR sender's.
    const bool patternUp = pattern && s.pattern.released;
    const bool videoUp = !patternUp && s.video.released && videoLive(s);
    const Surface& pic = patternUp ? s.pattern : videoUp ? s.video : s.panel;
    if (pic.released) {
      // Side by side (VPX's VR preview on "both eyes": left eye | right eye): one swapchain, each half to its eye as its
      // own quad, the stereo window (D7.4.5, above placeWindows; XrSwapchainSubImage::imageRect may be any rect inside
      // the image).
      const bool sbs = patternUp || (videoUp && c.sbs && pic.width >= 2);
      const int32_t half = w(pic) / 2;
      const float eyeW = static_cast<float>(sbs ? half : w(pic));
      const float eyeH = static_cast<float>(pic.height > 0 ? pic.height : 1);
      // D7.4.3: landscape (or square) eyes are width-led as before; portrait eyes height-led (see kScreenHeightM).
      const XrExtent2Df size = eyeW >= eyeH ? XrExtent2Df{kScreenWidthM, kScreenWidthM * eyeH / eyeW} : XrExtent2Df{kScreenHeightM * eyeW / eyeH, kScreenHeightM};
      if (sbs) {
        // D7.5.2: the sender's eyes place the video's window; the pattern is always this headset's own geometry.
        const EyeGeometry* sender = !patternUp && c.eyesKnown ? c.eyes : nullptr;
        const bool eyesDiffer = s.windowEyesKnown != (sender != nullptr) || (sender && (s.windowEyes[0] != sender[0] || s.windowEyes[1] != sender[1]));
        // D7.5.9 / D7.6.10: the tune re-places the window too (the pattern as well, so the sliders can be watched).
        const bool tuneDiffers = s.windowDepthM != c.tuneDepthM || s.windowDyDeg[0] != c.tuneDyDeg[0] || s.windowDyDeg[1] != c.tuneDyDeg[1];
        if (s.windowDirty || eyesDiffer || tuneDiffers || s.windowW != pic.width || s.windowH != pic.height || s.windowScale != c.theaterScale)
          placeWindows(s, pic.width, pic.height, c.theaterScale, sender, c.tuneDepthM, c.tuneDyDeg);
        // D7.5.11: a feathered video window blends over the black backdrop behind it (its edges fade to black); the
        // pattern, and a video with hard edges, stay opaque.
        const bool blend = videoUp && c.feather > 0.0f;
        add(quadAt(s, used++, s.local, pic, XR_EYE_VISIBILITY_LEFT, 0, half, s.windowPose[0], s.windowSize[0], blend));
        add(quadAt(s, used++, s.local, pic, XR_EYE_VISIBILITY_RIGHT, half, w(pic) - half, s.windowPose[1], s.windowSize[1], blend));
      } else {
        // The panel frame has transparent corners (Chromium's paint): blended over the black; the video is opaque.
        add(quadAt(s, used++, s.local, pic, XR_EYE_VISIBILITY_BOTH, 0, w(pic), s.screenPose, size, !videoUp));
      }
    }
  }
  // D8.12: over VPX's world or the theater, under the fade (a dip to black takes it along).
  if (scoreUp) {
    const float* at = c.scoreboardPlaced ? c.scoreboardOffset : kScoreboardOffset;
    const float offset[3] = {c.scoreboardLeft ? -at[0] : at[0], at[1], -at[2]};
    const float width = c.scoreboardWidthM > 0.0f ? c.scoreboardWidthM : kScoreboardWidthM;
    const XrExtent2Df size{width, width * static_cast<float>(s.scoreboard.height) / static_cast<float>(s.scoreboard.width)};
    if (scoreRoom) {
      // D8.12.3: fixed in the room: LOCAL space, the pose worked out from the capture (the control's "offset", when it
      // carries one, is then measured from where the head was, in the level frame of its yaw).
      const PlacePose p = scoreboardRoomPose(s.scoreAnchor, c.scoreboardLeft, c.scoreboardPlaced ? c.scoreboardOffset : kScoreboardRoomOffset);
      const XrPosef pose{{p.orientation.x, p.orientation.y, p.orientation.z, p.orientation.w}, {p.position.x, p.position.y, p.position.z}};
      add(quadAt(s, used++, s.local, s.scoreboard, XR_EYE_VISIBILITY_BOTH, 0, w(s.scoreboard), pose, size, true));
    } else {
      add(quadAt(s, used++, s.view, s.scoreboard, XR_EYE_VISIBILITY_BOTH, 0, w(s.scoreboard), facingEye(offset), size, true));
    }
  }
  if (level > 0 && s.shade.released) add(quadAt(s, used++, s.view, s.shade, XR_EYE_VISIBILITY_BOTH, 0, w(s.shade), shadePose, {kShadeSizeM, kShadeSizeM}, true));
  if (s.layers.size() > s.maxLayers) {
    logOnce("layer_limit", "xrEndFrame: the app's " + std::to_string(info.layerCount) + " layer(s) and ours exceed the runtime's " + std::to_string(s.maxLayers) +
                               "; the app's frame goes as it is while that holds");
    return false;
  }
  return true;
}

// ---- hooks ------------------------------------------------------------------------------------------------------------

std::shared_ptr<Instance> findInstance(XrInstance i) {
  std::lock_guard<std::mutex> lk(g_mutex);
  auto it = g_instances.find(i);
  return it == g_instances.end() ? nullptr : it->second;
}

std::shared_ptr<Session> findSession(XrSession s) {
  std::lock_guard<std::mutex> lk(g_mutex);
  auto it = g_sessions.find(s);
  return it == g_sessions.end() ? nullptr : it->second;
}

void onSessionCreated(const Instance& inst, const XrSessionCreateInfo* info, XrSession handle) {
  auto s = std::make_shared<Session>();
  s->handle = handle;
  s->instance = inst.handle;
  s->next = inst.next;
  s->panel.name = "panel";
  s->panel.order = Order::BGRA;
  s->video.name = "video";
  s->video.order = Order::RGBA;
  s->shade.name = "shade";
  s->scoreboard.name = "scoreboard";  // D8.12
  s->scoreboard.order = Order::BGRA;
  s->scorePlaceSerial = panelPipeScoreboardPlaceSerial();  // D8.12.3: a request from before this session is not this session's
  s->pointer.name = "pointer";  // D8.10.3
  s->pointer.order = Order::BGRA;
  s->pattern.name = "pattern";  // D7.6.1
  s->pattern.order = Order::RGBA;
  s->screenPose = ahead(kScreenDistanceM);  // until the first recentre (a quad's pose must be a unit quaternion)
  const auto* b = info ? reinterpret_cast<const XrBaseInStructure*>(info->next) : nullptr;
  std::string binding = "none";
  for (; b; b = b->next) {
    if (b->type == XR_TYPE_GRAPHICS_BINDING_D3D11_KHR) {
      s->api = Api::D3D11;
      s->device = reinterpret_cast<const XrGraphicsBindingD3D11KHR*>(b)->device;
      break;
    }
    if (b->type == XR_TYPE_GRAPHICS_BINDING_OPENGL_WIN32_KHR) {
      const auto* g = reinterpret_cast<const XrGraphicsBindingOpenGLWin32KHR*>(b);
      s->api = Api::OpenGL;
      s->dc = g->hDC;
      s->rc = g->hGLRC;
      break;
    }
    const char* n = bindingName(b->type);
    binding = n ? std::string(n) : "type " + std::to_string(static_cast<int>(b->type));
  }
  if (s->api == Api::D3D11 && !s->device) s->api = Api::None, binding = "D3D11 without a device";
  if (s->api == Api::OpenGL) {
    s->gl = loadGl();
    if (!s->gl.ok() || !s->dc || !s->rc) s->api = Api::None, binding = "OpenGL, but opengl32.dll's entry points or the context are missing";
  }
  XrSystemProperties props{XR_TYPE_SYSTEM_PROPERTIES};
  std::string system;
  if (info && XR_SUCCEEDED(s->next.getSystemProperties(inst.handle, info->systemId, &props))) {
    if (props.graphicsProperties.maxLayerCount) s->maxLayers = props.graphicsProperties.maxLayerCount;
    if (props.graphicsProperties.maxSwapchainImageWidth) s->maxWidth = props.graphicsProperties.maxSwapchainImageWidth;
    if (props.graphicsProperties.maxSwapchainImageHeight) s->maxHeight = props.graphicsProperties.maxSwapchainImageHeight;
    system = fromChars(props.systemName, sizeof props.systemName);
    // D7.6.2: the rest of the system for the session report.
    s->systemKnown = true;
    s->systemName = system;
    s->vendorId = props.vendorId;
    s->orientationTracking = props.trackingProperties.orientationTracking == XR_TRUE;
    s->positionTracking = props.trackingProperties.positionTracking == XR_TRUE;
  }
  const char* api = s->api == Api::D3D11 ? "D3D11" : s->api == Api::OpenGL ? "OpenGL (Win32)" : nullptr;
  // D7.6.2: what the session report needs and can only be asked now (or is cheapest now).
  s->systemId = info ? info->systemId : XR_NULL_SYSTEM_ID;
  s->instanceInfo = inst.info;
  s->binding = api ? std::string(api) : binding;
  if (s->next.getInstanceProperties) {
    XrInstanceProperties ip{XR_TYPE_INSTANCE_PROPERTIES};
    if (XR_SUCCEEDED(s->next.getInstanceProperties(inst.handle, &ip))) {
      s->runtimeKnown = true;
      s->runtimeName = fromChars(ip.runtimeName, sizeof ip.runtimeName);
      s->runtimeVersion = ip.runtimeVersion;
    }
  }
  if (!info) {
    s->configViewsWhy = "no session create info";
  } else if (!s->next.enumerateViewConfigurationViews) {
    s->configViewsWhy = "xrEnumerateViewConfigurationViews is not available below this layer";
  } else {
    uint32_t n = 0;
    XrResult r = s->next.enumerateViewConfigurationViews(inst.handle, info->systemId, XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO, 0, &n, nullptr);
    if (XR_SUCCEEDED(r) && n > 0 && n <= 8) {
      std::vector<XrViewConfigurationView> views(n, XrViewConfigurationView{XR_TYPE_VIEW_CONFIGURATION_VIEW});
      r = s->next.enumerateViewConfigurationViews(inst.handle, info->systemId, XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO, n, &n, views.data());
      if (XR_SUCCEEDED(r)) {
        views.resize(n);
        s->configViews = std::move(views);
      }
    }
    if (s->configViews.empty())
      s->configViewsWhy = "xrEnumerateViewConfigurationViews: " + (XR_FAILED(r) ? resultName(s->next, inst.handle, r) : std::to_string(n) + " view(s)");
  }
  readGlStrings(*s);  // usually current here: the spec has the app's context bound on its thread for xrCreateSession
  if (s->api == Api::D3D11 && s->device) s->d3dFeatureLevel = static_cast<uint32_t>(s->device->GetFeatureLevel());
  logLine("session created on '" + system + "' (max " + std::to_string(s->maxLayers) + " layers): graphics binding " + (api ? std::string(api) : binding) +
          (api ? "; the panel and theater are drawn in this session" : "; not supported, this session passes through"));
  std::lock_guard<std::mutex> lk(g_mutex);
  g_sessions[handle] = std::move(s);
}

XrResult XRAPI_CALL Hook_xrCreateSession(XrInstance instance, const XrSessionCreateInfo* createInfo, XrSession* session) {
  const auto inst = findInstance(instance);
  if (!inst) return XR_ERROR_HANDLE_INVALID;  // only handed out for instances we created
  const XrResult r = inst->next.createSession(instance, createInfo, session);
  if (XR_FAILED(r) || g_disabled.load() || !session) return r;
  try {
    onSessionCreated(*inst, createInfo, *session);
  } catch (...) {
    disable("a fault while recording the new session");
  }
  return r;
}

XrResult XRAPI_CALL Hook_xrDestroySession(XrSession session) {
  std::shared_ptr<Session> s;
  PFN_xrDestroySession next = nullptr;
  {
    std::lock_guard<std::mutex> lk(g_mutex);
    auto it = g_sessions.find(session);
    if (it != g_sessions.end()) {
      s = it->second;
      g_sessions.erase(it);
    }
    if (s) next = s->next.destroySession;
    else if (!g_instances.empty()) next = g_instances.begin()->second->next.destroySession;
  }
  if (!next) return XR_ERROR_HANDLE_INVALID;
  // D7.5: the camera's worker must let go of the session's memory before the session goes.
  if (s && s->camera) {
    try {
      s->camera->shutdown(s->dc, s->rc);
    } catch (...) {
      disable("a fault while stopping the camera at xrDestroySession");
    }
  }
  // Our space and swapchain are the session's children: destroying the session destroys them.
  return next(session);
}

// ---- D7.5: the app's swapchains ---------------------------------------------------------------------------------------
// The next layer's functions for a handle the layer did not record (another instance's): one runtime per process.
Next anyNext() {
  std::lock_guard<std::mutex> lk(g_mutex);
  return g_instances.empty() ? Next{} : g_instances.begin()->second->next;
}

XrResult XRAPI_CALL Hook_xrCreateSwapchain(XrSession session, const XrSwapchainCreateInfo* createInfo, XrSwapchain* swapchain) {
  const auto s = findSession(session);
  const Next next = s ? s->next : anyNext();
  if (!next.createSwapchain) return XR_ERROR_HANDLE_INVALID;
  const XrResult r = next.createSwapchain(session, createInfo, swapchain);
  if (XR_FAILED(r) || !swapchain || !createInfo || g_disabled.load()) return r;
  try {
    auto rec = std::make_shared<AppSwapchain>();
    rec->format = createInfo->format;
    rec->width = createInfo->width;
    rec->height = createInfo->height;
    rec->arraySize = createInfo->arraySize ? createInfo->arraySize : 1;
    rec->sampleCount = createInfo->sampleCount ? createInfo->sampleCount : 1;
    rec->usageFlags = createInfo->usageFlags;
    rec->faceCount = createInfo->faceCount ? createInfo->faceCount : 1;
    rec->mipCount = createInfo->mipCount ? createInfo->mipCount : 1;
    rec->session = reinterpret_cast<uintptr_t>(session);
    std::lock_guard<std::mutex> lk(g_mutex);
    g_appSwapchains[*swapchain] = std::move(rec);
  } catch (...) {
    disable("a fault while recording the app's swapchain");
  }
  return r;
}

XrResult XRAPI_CALL Hook_xrDestroySwapchain(XrSwapchain swapchain) {
  const Next next = anyNext();
  if (!next.destroySwapchain) return XR_ERROR_HANDLE_INVALID;
  {
    std::lock_guard<std::mutex> lk(g_mutex);
    g_appSwapchains.erase(swapchain);
  }
  return next.destroySwapchain(swapchain);
}

XrResult XRAPI_CALL Hook_xrEnumerateSwapchainImages(XrSwapchain swapchain, uint32_t capacity, uint32_t* countOutput, XrSwapchainImageBaseHeader* images) {
  const Next next = anyNext();
  if (!next.enumerateSwapchainImages) return XR_ERROR_HANDLE_INVALID;
  const XrResult r = next.enumerateSwapchainImages(swapchain, capacity, countOutput, images);
  if (XR_FAILED(r) || !images || capacity == 0 || !countOutput || g_disabled.load()) return r;
  try {
    const uint32_t n = *countOutput < capacity ? *countOutput : capacity;
    std::lock_guard<std::mutex> lk(g_mutex);
    auto it = g_appSwapchains.find(swapchain);
    if (it == g_appSwapchains.end()) return r;
    AppSwapchain& rec = *it->second;
    if (images->type == XR_TYPE_SWAPCHAIN_IMAGE_OPENGL_KHR) {
      const auto* gl = reinterpret_cast<const XrSwapchainImageOpenGLKHR*>(images);
      rec.glImages.assign(n, 0);
      for (uint32_t i = 0; i < n; i++) rec.glImages[i] = gl[i].image;
    } else if (images->type == XR_TYPE_SWAPCHAIN_IMAGE_D3D11_KHR) {
      const auto* d3d = reinterpret_cast<const XrSwapchainImageD3D11KHR*>(images);
      rec.d3dImages.assign(n, nullptr);
      for (uint32_t i = 0; i < n; i++) rec.d3dImages[i] = d3d[i].texture;
    }
  } catch (...) {
    disable("a fault while recording the app's swapchain images");
  }
  return r;
}

XrResult XRAPI_CALL Hook_xrAcquireSwapchainImage(XrSwapchain swapchain, const XrSwapchainImageAcquireInfo* acquireInfo, uint32_t* index) {
  const Next next = anyNext();
  if (!next.acquireSwapchainImage) return XR_ERROR_HANDLE_INVALID;
  const XrResult r = next.acquireSwapchainImage(swapchain, acquireInfo, index);
  if (XR_FAILED(r) || !index || g_disabled.load()) return r;
  try {
    std::lock_guard<std::mutex> lk(g_mutex);
    auto it = g_appSwapchains.find(swapchain);
    if (it != g_appSwapchains.end() && it->second->acquired.size() < 64) it->second->acquired.push_back(*index);
  } catch (...) {
    disable("a fault while recording an acquired swapchain image");
  }
  return r;
}

XrResult XRAPI_CALL Hook_xrReleaseSwapchainImage(XrSwapchain swapchain, const XrSwapchainImageReleaseInfo* releaseInfo) {
  const Next next = anyNext();
  if (!next.releaseSwapchainImage) return XR_ERROR_HANDLE_INVALID;
  const XrResult r = next.releaseSwapchainImage(swapchain, releaseInfo);
  if (XR_FAILED(r) || g_disabled.load()) return r;
  try {
    std::lock_guard<std::mutex> lk(g_mutex);
    auto it = g_appSwapchains.find(swapchain);
    if (it != g_appSwapchains.end() && !it->second->acquired.empty()) {
      it->second->lastReleased = static_cast<int32_t>(it->second->acquired.front());
      it->second->acquired.erase(it->second->acquired.begin());
    }
  } catch (...) {
    disable("a fault while recording a released swapchain image");
  }
  return r;
}

XrResult XRAPI_CALL Hook_xrEndFrame(XrSession session, const XrFrameEndInfo* frameEndInfo) {
  const auto s = findSession(session);
  if (!s) {
    std::shared_ptr<Instance> any;
    {
      std::lock_guard<std::mutex> lk(g_mutex);
      if (!g_instances.empty()) any = g_instances.begin()->second;
    }
    return any ? any->next.endFrame(session, frameEndInfo) : XR_ERROR_HANDLE_INVALID;
  }
  const PFN_xrEndFrame next = s->next.endFrame;
  if (g_disabled.load() || s->api == Api::None || s->off || !frameEndInfo) return next(session, frameEndInfo);
  // Only over the app's own picture: a frame without layers (not visible, loading) stays as the app sent it.
  if (frameEndInfo->layerCount == 0 || !frameEndInfo->layers) return next(session, frameEndInfo);
  bool mine = false;
  try {
    mine = compose(*s, *frameEndInfo, panelPipeControl());
  } catch (...) {
    disable("a fault while preparing the frame in xrEndFrame");
    mine = false;
  }
  if (!mine) return next(session, frameEndInfo);
  XrFrameEndInfo ours = *frameEndInfo;
  ours.layerCount = static_cast<uint32_t>(s->layers.size());
  ours.layers = s->layers.data();
  const XrResult r = next(session, &ours);
  if (r == XR_ERROR_LAYER_INVALID || r == XR_ERROR_LAYER_LIMIT_EXCEEDED || r == XR_ERROR_SWAPCHAIN_RECT_INVALID || r == XR_ERROR_POSE_INVALID ||
      r == XR_ERROR_VALIDATION_FAILURE) {
    // Validation errors come before the runtime ends the frame, so the app's own frame can still go: once, without us.
    s->off = true;
    logLine(std::string("xrEndFrame refused the frame with our layers in mode ") + modeName(s->shown) + " (" + resultName(s->next, s->instance, r) +
            "); the layer is off for this session");
    const XrResult again = next(session, frameEndInfo);
    return XR_SUCCEEDED(again) ? again : r;
  }
  return r;
}

XrResult XRAPI_CALL Hook_xrDestroyInstance(XrInstance instance) {
  std::shared_ptr<Instance> inst;
  std::vector<std::shared_ptr<Session>> gone;
  {
    std::lock_guard<std::mutex> lk(g_mutex);
    auto it = g_instances.find(instance);
    if (it != g_instances.end()) {
      inst = it->second;
      g_instances.erase(it);
    }
    for (auto s = g_sessions.begin(); s != g_sessions.end();) {
      if (s->second->instance != instance) {
        ++s;
        continue;
      }
      gone.push_back(s->second);
      s = g_sessions.erase(s);
    }
  }
  // D8.10.3: the pointer's action set goes with its instance (a new instance makes its own).
  {
    std::lock_guard<std::mutex> lk(g_ptr.m);
    if (g_ptr.instance == instance) g_ptr.reset();
  }
  g_holdBits.store(0);
  for (const auto& s : gone) {
    if (!s->camera) continue;
    try {
      s->camera->shutdown(s->dc, s->rc);
    } catch (...) {
      disable("a fault while stopping the camera at xrDestroyInstance");
    }
  }
  return inst ? inst->next.destroyInstance(instance) : XR_ERROR_HANDLE_INVALID;
}

// ---- D8.10.3: the pointer's input hooks -------------------------------------------------------------------------------
// Handed out only to VPX's instance with every function they need below the layer (Instance::pointer). Each one does
// the app's call as it was whenever anything of the layer's is refused, so the worst case is no pointer.

XrResult XRAPI_CALL Hook_xrSuggestInteractionProfileBindings(XrInstance instance, const XrInteractionProfileSuggestedBinding* sb) {
  const auto inst = findInstance(instance);
  if (!inst || !inst->next.suggestInteractionProfileBindings) return XR_ERROR_HANDLE_INVALID;
  const Next& n = inst->next;
  if (g_disabled.load() || !inst->pointer || !sb || (sb->countSuggestedBindings > 0 && !sb->suggestedBindings)) return n.suggestInteractionProfileBindings(instance, sb);
  std::vector<XrActionSuggestedBinding> merged, fallback;
  std::string profile;
  try {
    std::lock_guard<std::mutex> lk(g_ptr.m);
    profile = pathText(n, instance, sb->interactionProfile);
    g_ptr.appProfiles.push_back(profile.empty() ? "?" : profile);
    // Which of the app's actions are on a trigger or the left menu button (holdsBack reads it at every get).
    for (uint32_t i = 0; i < sb->countSuggestedBindings; i++) {
      const uint32_t bits = holdBitsFor(pathText(n, instance, sb->suggestedBindings[i].binding));
      if (bits) g_ptr.holds[sb->suggestedBindings[i].action] |= bits;
    }
    const PointerProfile* p = pointerProfile(profile);
    if (p && ensurePointerSet(n, instance)) {
      std::vector<XrActionSuggestedBinding> ours = pointerBindings(n, instance, *p, true);
      if (!ours.empty()) {
        merged.assign(sb->suggestedBindings, sb->suggestedBindings + sb->countSuggestedBindings);
        merged.insert(merged.end(), ours.begin(), ours.end());
      }
      // D8.10.6: the 0.9 bindings without the stick, for a runtime that refuses the stick's on this profile.
      if (p->stick) {
        ours = pointerBindings(n, instance, *p, false);
        if (!ours.empty()) {
          fallback.assign(sb->suggestedBindings, sb->suggestedBindings + sb->countSuggestedBindings);
          fallback.insert(fallback.end(), ours.begin(), ours.end());
        }
      }
    }
  } catch (...) {
    disable("a fault while adding the pointer's bindings to VPX's");
    merged.clear();
    fallback.clear();
  }
  if (!merged.empty()) {
    XrInteractionProfileSuggestedBinding ours = *sb;
    ours.countSuggestedBindings = static_cast<uint32_t>(merged.size());
    ours.suggestedBindings = merged.data();
    XrResult r = n.suggestInteractionProfileBindings(instance, &ours);
    bool stick = true;
    if (XR_FAILED(r) && !fallback.empty()) {
      logLine("pointer: the runtime refused the left thumbstick's bindings for " + profile + " (" + resultName(n, instance, r) + "); the pointer there without the stick");
      ours.countSuggestedBindings = static_cast<uint32_t>(fallback.size());
      ours.suggestedBindings = fallback.data();
      r = n.suggestInteractionProfileBindings(instance, &ours);
      stick = false;
      merged.swap(fallback);
    }
    if (XR_SUCCEEDED(r)) {
      std::lock_guard<std::mutex> lk(g_ptr.m);
      g_ptr.merged.push_back(profile);
      if (!stick) g_ptr.noStick.push_back(profile);
      logLine("pointer: VPX's bindings for " + profile + " carry the layer's (" + std::to_string(sb->countSuggestedBindings) + " of VPX's, " +
              std::to_string(merged.size() - sb->countSuggestedBindings) + " of the layer's)");
      return r;
    }
    {
      std::lock_guard<std::mutex> lk(g_ptr.m);
      g_ptr.refused.push_back(profile);
    }
    logLine("pointer: the runtime refused VPX's bindings for " + profile + " with the layer's in them (" + resultName(n, instance, r) +
            "); VPX's go alone, and that profile has no pointer");
  }
  return n.suggestInteractionProfileBindings(instance, sb);
}

XrResult XRAPI_CALL Hook_xrAttachSessionActionSets(XrSession session, const XrSessionActionSetsAttachInfo* info) {
  const auto s = findSession(session);
  const Next n = s ? s->next : anyNext();
  if (!n.attachSessionActionSets) return XR_ERROR_HANDLE_INVALID;
  if (!s || s->api == Api::None || g_disabled.load() || !info || (info->countActionSets > 0 && !info->actionSets) || !n.pointerFns())
    return n.attachSessionActionSets(session, info);
  XrActionSet ours = XR_NULL_HANDLE;
  try {
    std::lock_guard<std::mutex> lk(g_ptr.m);
    if (ensurePointerSet(n, s->instance)) {
      pointerOwnSuggestions(n, s->instance);
      ours = g_ptr.set;
    }
  } catch (...) {
    disable("a fault while adding the pointer's action set to VPX's");
    ours = XR_NULL_HANDLE;
  }
  if (ours == XR_NULL_HANDLE) return n.attachSessionActionSets(session, info);
  std::vector<XrActionSet> sets(info->actionSets, info->actionSets + info->countActionSets);
  sets.push_back(ours);
  XrSessionActionSetsAttachInfo mine = *info;
  mine.countActionSets = static_cast<uint32_t>(sets.size());
  mine.actionSets = sets.data();
  const XrResult r = n.attachSessionActionSets(session, &mine);
  if (XR_SUCCEEDED(r)) {
    s->pointerAttached = true;
    s->attachedAt = GetTickCount64();
    logLine("pointer: the layer's action set is attached to this session beside VPX's " + std::to_string(info->countActionSets));
    return r;
  }
  logLine("pointer: the runtime refused the layer's action set beside VPX's (" + resultName(n, s->instance, r) + "); VPX's are attached alone, no pointer in this session");
  return n.attachSessionActionSets(session, info);
}

XrResult XRAPI_CALL Hook_xrSyncActions(XrSession session, const XrActionsSyncInfo* info) {
  const auto s = findSession(session);
  const Next n = s ? s->next : anyNext();
  if (!n.syncActions) return XR_ERROR_HANDLE_INVALID;
  if (!s || !s->pointerAttached || g_disabled.load() || !info || (info->countActiveActionSets > 0 && !info->activeActionSets)) return n.syncActions(session, info);
  // D8.10.3.2: when VPX synced and what it made active, for the layer's own syncs while VPX is quiet (pointerTick).
  s->lastAppSyncAt = GetTickCount64();
  s->appSyncs++;
  {
    std::lock_guard<std::mutex> lk(s->appSetsM);
    s->appActiveSets.assign(info->activeActionSets, info->activeActionSets + info->countActiveActionSets);
  }
  XrActionSet ours = XR_NULL_HANDLE;
  {
    std::lock_guard<std::mutex> lk(g_ptr.m);
    ours = g_ptr.set;
  }
  std::vector<XrActiveActionSet> sets(info->activeActionSets, info->activeActionSets + info->countActiveActionSets);
  sets.push_back({ours, XR_NULL_PATH});
  XrActionsSyncInfo mine = *info;
  mine.countActiveActionSets = static_cast<uint32_t>(sets.size());
  mine.activeActionSets = sets.data();
  const XrResult r = n.syncActions(session, &mine);
  if (XR_FAILED(r)) {
    s->pointerSynced = false;
    g_holdBits.store(0);
    {
      std::lock_guard<std::mutex> lk(g_ptr.m);
      g_ptr.syncFailures++;
    }
    logOnce("pointer_sync_refused", "pointer: xrSyncActions with the layer's set refused (" + resultName(n, s->instance, r) + "); VPX's sync goes alone while that holds");
    return n.syncActions(session, info);
  }
  s->pointerSynced = true;
  try {
    pointerAfterSync(*s, r);
  } catch (...) {
    g_holdBits.store(0);
    disable("a fault while reading the pointer's input");
  }
  return r;
}

XrResult XRAPI_CALL Hook_xrGetActionStateBoolean(XrSession session, const XrActionStateGetInfo* getInfo, XrActionStateBoolean* state) {
  const auto s = findSession(session);
  const Next n = s ? s->next : anyNext();
  if (!n.getActionStateBoolean) return XR_ERROR_HANDLE_INVALID;
  const XrResult r = n.getActionStateBoolean(session, getInfo, state);
  const uint32_t bits = g_holdBits.load();
  if (bits == 0 || XR_FAILED(r) || !getInfo || !state || g_disabled.load()) return r;
  try {
    if (state->currentState == XR_TRUE && holdsBack(getInfo->action, getInfo->subactionPath, bits)) {
      state->currentState = XR_FALSE;
      state->changedSinceLastSync = XR_FALSE;
    }
  } catch (...) {
  }
  return r;
}

XrResult XRAPI_CALL Hook_xrGetActionStateFloat(XrSession session, const XrActionStateGetInfo* getInfo, XrActionStateFloat* state) {
  const auto s = findSession(session);
  const Next n = s ? s->next : anyNext();
  if (!n.getActionStateFloat) return XR_ERROR_HANDLE_INVALID;
  const XrResult r = n.getActionStateFloat(session, getInfo, state);
  const uint32_t bits = g_holdBits.load();
  if (bits == 0 || XR_FAILED(r) || !getInfo || !state || g_disabled.load()) return r;
  try {
    if (state->currentState != 0.0f && holdsBack(getInfo->action, getInfo->subactionPath, bits)) {
      state->currentState = 0.0f;
      state->changedSinceLastSync = XR_FALSE;
    }
  } catch (...) {
  }
  return r;
}

// D8.10.6: the app's vector actions (a whole thumbstick) read as at rest while the left stick is the open menu's.
XrResult XRAPI_CALL Hook_xrGetActionStateVector2f(XrSession session, const XrActionStateGetInfo* getInfo, XrActionStateVector2f* state) {
  const auto s = findSession(session);
  const Next n = s ? s->next : anyNext();
  if (!n.getActionStateVector2f) return XR_ERROR_HANDLE_INVALID;
  const XrResult r = n.getActionStateVector2f(session, getInfo, state);
  const uint32_t bits = g_holdBits.load();
  if ((bits & kHoldLeftStick) == 0 || XR_FAILED(r) || !getInfo || !state || g_disabled.load()) return r;
  try {
    if ((state->currentState.x != 0.0f || state->currentState.y != 0.0f) && holdsBack(getInfo->action, getInfo->subactionPath, bits)) {
      state->currentState = {0.0f, 0.0f};
      state->changedSinceLastSync = XR_FALSE;
    }
  } catch (...) {
  }
  return r;
}

XrResult XRAPI_CALL Hook_xrGetInstanceProcAddr(XrInstance instance, const char* name, PFN_xrVoidFunction* function) {
  if (!name || !function) return XR_ERROR_VALIDATION_FAILURE;
  if (std::strcmp(name, "xrGetInstanceProcAddr") == 0) {
    *function = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrGetInstanceProcAddr);
    return XR_SUCCESS;
  }
  PFN_xrGetInstanceProcAddr next = nullptr;
  bool hooked = false, pointer = false, vector2f = false;
  {
    std::lock_guard<std::mutex> lk(g_mutex);
    auto it = g_instances.find(instance);
    if (it != g_instances.end()) {
      next = it->second->next.getInstanceProcAddr;
      hooked = it->second->hooked;
      pointer = it->second->pointer;
      vector2f = it->second->next.getActionStateVector2f != nullptr;
    } else {
      next = g_lastNextGipa;
    }
  }
  if (hooked) {
    PFN_xrVoidFunction mine = nullptr;
    if (std::strcmp(name, "xrCreateSession") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrCreateSession);
    else if (std::strcmp(name, "xrDestroySession") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrDestroySession);
    else if (std::strcmp(name, "xrEndFrame") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrEndFrame);
    else if (std::strcmp(name, "xrDestroyInstance") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrDestroyInstance);
    else if (std::strcmp(name, "xrCreateSwapchain") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrCreateSwapchain);
    else if (std::strcmp(name, "xrDestroySwapchain") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrDestroySwapchain);
    else if (std::strcmp(name, "xrEnumerateSwapchainImages") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrEnumerateSwapchainImages);
    else if (std::strcmp(name, "xrAcquireSwapchainImage") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrAcquireSwapchainImage);
    else if (std::strcmp(name, "xrReleaseSwapchainImage") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrReleaseSwapchainImage);
    // D8.10.3: the pointer's input hooks.
    else if (pointer && std::strcmp(name, "xrSuggestInteractionProfileBindings") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrSuggestInteractionProfileBindings);
    else if (pointer && std::strcmp(name, "xrAttachSessionActionSets") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrAttachSessionActionSets);
    else if (pointer && std::strcmp(name, "xrSyncActions") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrSyncActions);
    else if (pointer && std::strcmp(name, "xrGetActionStateBoolean") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrGetActionStateBoolean);
    else if (pointer && std::strcmp(name, "xrGetActionStateFloat") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrGetActionStateFloat);
    // D8.10.6: the left stick held back from VPX while the menu is open.
    else if (pointer && vector2f && std::strcmp(name, "xrGetActionStateVector2f") == 0) mine = reinterpret_cast<PFN_xrVoidFunction>(&Hook_xrGetActionStateVector2f);
    if (mine) {
      *function = mine;
      return XR_SUCCESS;
    }
  }
  if (!next) {
    *function = nullptr;
    return XR_ERROR_FUNCTION_UNSUPPORTED;
  }
  return next(instance, name, function);
}

template <typename T>
bool nextFn(const Next& n, XrInstance i, const char* name, T& out) {
  PFN_xrVoidFunction f = nullptr;
  if (XR_FAILED(n.getInstanceProcAddr(i, name, &f)) || !f) return false;
  out = reinterpret_cast<T>(f);
  return true;
}

bool resolveNext(Instance& inst) {
  Next& n = inst.next;
  const XrInstance i = inst.handle;
  return nextFn(n, i, "xrDestroyInstance", n.destroyInstance) && nextFn(n, i, "xrResultToString", n.resultToString) &&
         nextFn(n, i, "xrGetSystemProperties", n.getSystemProperties) && nextFn(n, i, "xrCreateSession", n.createSession) &&
         nextFn(n, i, "xrDestroySession", n.destroySession) && nextFn(n, i, "xrEndFrame", n.endFrame) &&
         nextFn(n, i, "xrCreateReferenceSpace", n.createReferenceSpace) && nextFn(n, i, "xrLocateSpace", n.locateSpace) &&
         nextFn(n, i, "xrEnumerateSwapchainFormats", n.enumerateSwapchainFormats) &&
         nextFn(n, i, "xrCreateSwapchain", n.createSwapchain) && nextFn(n, i, "xrDestroySwapchain", n.destroySwapchain) &&
         nextFn(n, i, "xrEnumerateSwapchainImages", n.enumerateSwapchainImages) && nextFn(n, i, "xrAcquireSwapchainImage", n.acquireSwapchainImage) &&
         nextFn(n, i, "xrWaitSwapchainImage", n.waitSwapchainImage) && nextFn(n, i, "xrReleaseSwapchainImage", n.releaseSwapchainImage);
}

void onInstanceCreated(XrInstance handle, PFN_xrGetInstanceProcAddr nextGipa, const XrInstanceCreateInfo* createInfo) {
  auto inst = std::make_shared<Instance>();
  inst->handle = handle;
  inst->next.getInstanceProcAddr = nextGipa;
  if (createInfo) {
    // D7.6.2: what the app (OpenComposite, in VPX) asked for, for the session report.
    const XrApplicationInfo& a = createInfo->applicationInfo;
    inst->info.application = fromChars(a.applicationName, sizeof a.applicationName);
    inst->info.engine = fromChars(a.engineName, sizeof a.engineName);
    inst->info.applicationVersion = a.applicationVersion;
    inst->info.engineVersion = a.engineVersion;
    inst->info.apiVersion = a.apiVersion;
    for (uint32_t i = 0; i < createInfo->enabledExtensionCount && createInfo->enabledExtensionNames && i < 64; i++)
      if (createInfo->enabledExtensionNames[i]) inst->info.extensions.push_back(fromChars(createInfo->enabledExtensionNames[i], XR_MAX_EXTENSION_NAME_SIZE));
    for (uint32_t i = 0; i < createInfo->enabledApiLayerCount && createInfo->enabledApiLayerNames && i < 64; i++)
      if (createInfo->enabledApiLayerNames[i]) inst->info.apiLayers.push_back(fromChars(createInfo->enabledApiLayerNames[i], XR_MAX_API_LAYER_NAME_SIZE));
  }
  if (hostIsVpx() && !g_disabled.load()) {
    if (resolveNext(*inst)) {
      inst->hooked = true;
      // Core, so always there in practice; still optional: the stereo window has a fallback, the rest needs none of it.
      if (!nextFn(inst->next, handle, "xrLocateViews", inst->next.locateViews)) inst->next.locateViews = nullptr;
      // D7.6.2: the session report's runtime name and view configuration; core too, optional all the same.
      if (!nextFn(inst->next, handle, "xrGetInstanceProperties", inst->next.getInstanceProperties)) inst->next.getInstanceProperties = nullptr;
      if (!nextFn(inst->next, handle, "xrEnumerateViewConfigurationViews", inst->next.enumerateViewConfigurationViews))
        inst->next.enumerateViewConfigurationViews = nullptr;
      // D8.10.3: the pointer's functions, all core; any one missing → no pointer (and none of its hooks handed out).
      Next& n = inst->next;
      const bool all = nextFn(n, handle, "xrStringToPath", n.stringToPath) && nextFn(n, handle, "xrPathToString", n.pathToString) &&
                       nextFn(n, handle, "xrCreateActionSet", n.createActionSet) && nextFn(n, handle, "xrCreateAction", n.createAction) &&
                       nextFn(n, handle, "xrSuggestInteractionProfileBindings", n.suggestInteractionProfileBindings) &&
                       nextFn(n, handle, "xrAttachSessionActionSets", n.attachSessionActionSets) && nextFn(n, handle, "xrSyncActions", n.syncActions) &&
                       nextFn(n, handle, "xrGetActionStateBoolean", n.getActionStateBoolean) && nextFn(n, handle, "xrGetActionStateFloat", n.getActionStateFloat) &&
                       nextFn(n, handle, "xrCreateActionSpace", n.createActionSpace);
      inst->pointer = all && n.pointerFns();
      if (!inst->pointer) logLine("pointer: an OpenXR input function is missing below this layer; no controller pointer");
      if (!nextFn(n, handle, "xrGetCurrentInteractionProfile", n.getCurrentInteractionProfile)) n.getCurrentInteractionProfile = nullptr;
      // D8.10.6: optional; without it the app's vector actions on the left stick are not held back while the menu is open.
      if (!nextFn(n, handle, "xrGetActionStateVector2f", n.getActionStateVector2f)) n.getActionStateVector2f = nullptr;
      // D7.3.3: the build id names the exact dll (a release tag or a commit), so an older one kept by a running VPX shows.
      logLine(std::string(kLayerName) + " " CASTCADE_VR_LAYER_VERSION " build " CASTCADE_BUILD_ID " (OpenXR headers " CASTCADE_OPENXR_SDK_TAG ") loaded in " + exeName());
      panelPipeStart();
    } else {
      logLine("a core OpenXR function is missing below this layer; passing through");
    }
  }
  std::lock_guard<std::mutex> lk(g_mutex);
  g_lastNextGipa = nextGipa;
  g_instances[handle] = std::move(inst);
}

XrResult XRAPI_CALL Hook_xrCreateApiLayerInstance(const XrInstanceCreateInfo* info, const XrApiLayerCreateInfo* apiLayerInfo, XrInstance* instance) {
  // The checks the Khronos sample layers make before trusting the chain (OpenXR-SDK-Source src/api_layers/api_dump.cpp).
  if (!apiLayerInfo || apiLayerInfo->structType != XR_LOADER_INTERFACE_STRUCT_API_LAYER_CREATE_INFO ||
      apiLayerInfo->structVersion < XR_API_LAYER_CREATE_INFO_STRUCT_VERSION || apiLayerInfo->structSize < sizeof(XrApiLayerCreateInfo) ||
      !apiLayerInfo->nextInfo || apiLayerInfo->nextInfo->structType != XR_LOADER_INTERFACE_STRUCT_API_LAYER_NEXT_INFO ||
      apiLayerInfo->nextInfo->structVersion < XR_API_LAYER_NEXT_INFO_STRUCT_VERSION || apiLayerInfo->nextInfo->structSize < sizeof(XrApiLayerNextInfo) ||
      !apiLayerInfo->nextInfo->nextGetInstanceProcAddr || !apiLayerInfo->nextInfo->nextCreateApiLayerInstance) {
    if (hostIsVpx()) logLine("the loader handed this layer a malformed chain; xrCreateInstance fails");
    return XR_ERROR_INITIALIZATION_FAILED;
  }
  // The next layer (or the runtime) gets the chain one link further on.
  XrApiLayerCreateInfo nextInfo = *apiLayerInfo;
  nextInfo.nextInfo = apiLayerInfo->nextInfo->next;
  const PFN_xrGetInstanceProcAddr nextGipa = apiLayerInfo->nextInfo->nextGetInstanceProcAddr;
  const XrResult r = apiLayerInfo->nextInfo->nextCreateApiLayerInstance(info, &nextInfo, instance);
  if (XR_FAILED(r) || !instance) return r;
  try {
    onInstanceCreated(*instance, nextGipa, info);
  } catch (...) {
    disable("a fault while recording the new instance");
  }
  return r;
}

}  // namespace
}  // namespace castcade

// The one export the loader looks up (OpenXR loader spec, "API Layer Negotiation"). The API version check is lenient
// on purpose: OpenComposite carries its own copy of the loader, possibly older than these headers, and an implicit
// layer that refuses negotiation can fail the app's xrCreateInstance (the loader's LoadApiLayers keeps the error when
// no layer loaded), which would take VR away from VPX.
extern "C" __declspec(dllexport) XrResult XRAPI_CALL xrNegotiateLoaderApiLayerInterface(const XrNegotiateLoaderInfo* loaderInfo,
                                                                                          const char* /*layerName*/,
                                                                                          XrNegotiateApiLayerRequest* apiLayerRequest) {
  if (!loaderInfo || loaderInfo->structType != XR_LOADER_INTERFACE_STRUCT_LOADER_INFO || loaderInfo->structVersion != XR_LOADER_INFO_STRUCT_VERSION ||
      loaderInfo->structSize != sizeof(XrNegotiateLoaderInfo))
    return XR_ERROR_INITIALIZATION_FAILED;
  if (loaderInfo->minInterfaceVersion > XR_CURRENT_LOADER_API_LAYER_VERSION || loaderInfo->maxInterfaceVersion < XR_CURRENT_LOADER_API_LAYER_VERSION)
    return XR_ERROR_INITIALIZATION_FAILED;
  if (loaderInfo->maxApiVersion < XR_MAKE_VERSION(1, 0, 0) || loaderInfo->minApiVersion > XR_CURRENT_API_VERSION) return XR_ERROR_INITIALIZATION_FAILED;
  if (!apiLayerRequest || apiLayerRequest->structType != XR_LOADER_INTERFACE_STRUCT_API_LAYER_REQUEST ||
      apiLayerRequest->structVersion != XR_API_LAYER_INFO_STRUCT_VERSION || apiLayerRequest->structSize != sizeof(XrNegotiateApiLayerRequest))
    return XR_ERROR_INITIALIZATION_FAILED;
  apiLayerRequest->layerInterfaceVersion = XR_CURRENT_LOADER_API_LAYER_VERSION;
  apiLayerRequest->layerApiVersion = loaderInfo->maxApiVersion < XR_CURRENT_API_VERSION ? loaderInfo->maxApiVersion : XR_CURRENT_API_VERSION;
  apiLayerRequest->getInstanceProcAddr = castcade::Hook_xrGetInstanceProcAddr;
  apiLayerRequest->createApiLayerInstance = castcade::Hook_xrCreateApiLayerInstance;
  return XR_SUCCESS;
}
