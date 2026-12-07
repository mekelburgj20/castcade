// The input of the layer (D7.3, 2026-10-31; protocol 2 since D7.4, 2026-10-31; protocol 3 since D7.5, 2026-11-02): a
// named pipe server, \\.\pipe\castcade-panel, that the companion connects to (companion/src/media/vr-layer.ts).
// vr-layer/README.md "The pipe" is the format; in short, little-endian throughout:
//   layer → companion, once per connection: "CVH1", u32 protocol version (kPipeProtocol);
//   layer → companion (protocol 3): "CVF1", u32 byteLength, a camera frame (camera.h: u16 jsonLength, the JSON header,
//     then the eyes' JPEG payloads back to back); "CVS1", u32 byteLength, UTF-8 JSON {"camera", "why", ...}: the
//     camera's state, or (D7.6.2) {"kind": "session", ...}: the session report (layer.cpp sessionFacts), sent at the
//     session's first frame, on every new connection and on request. Every layer → companion message after the hello
//     is magic + u32 byteLength + payload;
//   companion → layer, any order:
//     "CVO1", u32 width, u32 height, u32 byteLength = width * height * 4, then BGRA top-down: a panel frame (the panel
//       page's paint; the SteamVR helper's stdin format, so a protocol-1 companion still works);
//     "CVO2", same header, then RGBA top-down: a video frame (the opponent's feed, theater mode);
//     "CVC1", u32 byteLength (≤ kMaxMessageBytes), then UTF-8 JSON {"mode","stereo","panelPos"}, optionally the
//       number "theaterScale" (D7.4.5) and, protocol 3, "camera": {"width","height","fps","whole","eye"} | null (D7.5;
//       "whole": true since layer 0.5.2, D7.5.10: each eye's whole render, scaled into the box, no crop; "eye":
//       "left" | "right" since layer 0.5.3, D8.1: that one eye only, absent = both),
//       "report": true (D7.6.2: send the session report now; a request, never a state), "test": "pattern" (D7.6.1:
//       the calibration pattern in theater; a control without it = off), "eyes": [{fov, rect, render} x 2]
//       (D7.5.2, layer 0.5.1: the sender's eye geometry for the stereo window; absent = not known), and, layer 0.5.2,
//       "tune": {"depthM": <m> | null, "dyDeg": [left, right]} (D7.5.9 / D7.6.10: the distance the stereo window's
//       frame is placed at, null = infinity, and a vertical offset per eye in degrees; absent = none) and
//       "feather": <0..0.25> (D7.5.11: the fraction of one eye's half width over which the video window's edges fade
//       to the black behind them; absent or 0 = hard edges), and, layer 0.6.0 (D10.2), "camera": {…, "ring": "<token>"}
//       (the eye goes into the send ring Local\castcade-video-send-<token> as BGRA instead of CVF1 JPEG; absent = JPEG)
//       and "video": {"ring": "<token>"} (theater takes its picture from the recv ring Local\castcade-video-recv-<token>
//       instead of CVO2; absent or null = CVO2): the control;
//     "CVB1" (protocol 4, layer 0.7.0, D8.12), the header of CVO1, then BGRA top-down: a scoreboard frame (the small
//       always-on scoreboard's paint); drawn only while the control carries "scoreboard": {"corner": "top-right" |
//       "top-left"} (absent or null = no scoreboard) and the mode on screen is hidden or theater, never over the panel.
//       Optional in that object, for tuning the placement without a new layer: "offset": [right, up, ahead] (metres from
//       the head; `right` is mirrored for the left corner) and "widthM"; absent = the layer's own (layer.cpp);
//       A protocol-3 layer would take CVB1 for a message of `width` bytes and lose its place in the stream, so the
//       companion sends it only after a hello of 4 or more. Protocol 5 (layer 0.8.0, D8.12.3), two more optional keys
//       in that object: "anchor": "room" (the quad stands at a fixed place in the room, captured from the head's pose
//       the first time it is shown so in a session, instead of in the corner of the view; absent or anything else =
//       head-locked, as protocol 4) and "place": true (a request, never a state, like "report": capture the place
//       again now, where the head points). With the anchor, "offset" is measured from where the head was at the
//       capture, in the level frame of its yaw. A protocol-4 layer leaves both keys unread and keeps the corner;
//     any other magic: u32 byteLength + payload, skipped (every message after protocol 2 is shaped so).
//   Protocol 6 (layer 0.9.0, D8.10.3): the control's "pointer": true turns the controller pointer on (pointer.h; absent
//     or anything else = off, so a protocol-5 companion gets no laser and VPX keeps every trigger press), and the layer
//     says what the controller did as "CVP1", u32 byteLength, UTF-8 JSON {"kind": "hover", "u": <0..1>, "v": <0..1>}
//     (the ray on the panel, moved; v from the top), {"kind": "click", "u", "v"} (the trigger pressed there), {"kind":
//     "leave"} (no ray on the panel any more) or {"kind": "menu"} (the left controller's menu button), sent only while
//     the control asks for the pointer.
//   Protocol 7 (layer 0.10.0, D8.10.6): the control's "menu": true says the in-game menu is open on the panel (absent or
//     anything else = closed; it means something only with "pointer": true): the left thumbstick is then the menu's and
//     is held back from VPX, and the layer sends CVP1 {"kind": "nav", "key": "up" | "down" | "left" | "right" |
//     "choose"} (a push of the stick, repeated while it is held; its click is "choose"). A protocol-6 companion never
//     says "menu", so the layer never sends "nav" to it and the stick stays VPX's.
#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace castcade {

// The pipe name; companion/src/media/vr-layer.ts connects to the same one.
constexpr const wchar_t* kPanelPipeName = L"\\\\.\\pipe\\castcade-panel";

// The version this layer announces in its hello (companion: VR_LAYER_PROTOCOL). A protocol-1 layer (0.2.26) sends no
// hello and drops the client on any magic but CVO1, so the companion sends CVC1 / CVO2 only after a hello of 2 or more;
// a protocol-3 layer (D7.5) also sends CVF1 / CVS1, which a protocol-2 companion never reads (they sit in its socket).
// Protocol 4 (D8.12, layer 0.7.0): the layer takes CVB1 scoreboard frames and the control's "scoreboard"; a protocol-3
// companion sends neither, and gets exactly what a protocol-3 layer gave it. Protocol 5 (D8.12.3, layer 0.8.0): no new
// message, two keys in the control's "scoreboard" ("anchor", "place"); the number tells the companion that the layer
// in VPX reads them (it offers "place it again" only then). A protocol-4 companion sends neither and gets the
// head-locked corner exactly as a protocol-4 layer drew it.
// Protocol 6 (D8.10.3, layer 0.9.0): the control's "pointer" and the layer's CVP1; a protocol-5 companion sends no
// "pointer", so the layer draws no laser, holds no trigger back from VPX and sends no CVP1.
// Protocol 7 (D8.10.6, layer 0.10.0): the control's "menu" and CVP1 "nav"; a protocol-6 companion sends no "menu", so the
// left thumbstick is never taken from VPX and no "nav" is sent.
constexpr uint32_t kPipeProtocol = 7;

// No frame of a stream for this long → that stream is not live (the companion re-sends its last frame every 2 s while
// the picture is still, so a gap this long means it stopped feeding; the SteamVR helper hides on the same rule). With
// neither stream live the layer passes VPX's frame through untouched, whatever the mode: a crashed companion never
// leaves a player blind (D7.4).
constexpr int kPanelHideAfterMs = 5000;

enum class Stream { Panel = 0, Video = 1, Scoreboard = 2 };
constexpr int kStreamCount = 3;

// What the companion asks for (CVC1). The defaults hold until the first control and again after a disconnect, so a
// protocol-1 companion gets the panel as before (placed low since D7.4).
enum class ViewMode { Hidden, Panel, Theater };
constexpr float kTheaterScale = 1.0f;  // D7.4.5: life size (layer.cpp, "the stereo window")

// D7.5: the camera the companion asks for: each eye of VPX's frame, cropped to the box's aspect about the eye's axis
// and scaled into it (never up), at most `fps` frames a second, as JPEG over the pipe (camera.h). `on` false = no
// camera (the default, and "camera": null). `whole` (D7.5.10, layer 0.5.2): no crop at all, the eye's whole render
// scaled into the box (never up, even sides), so the receiver's window shows everything the sender's eye saw and the
// window's frame leaves the part of the view both eyes share. `eye` (D8.1, layer 0.5.3; ADR 0009, spectating is 2D):
// -1 = both eyes, as before; 0 = the left eye only, 1 = the right eye only: one eye copied, encoded and sent, the
// frame's `eyes` array one entry long. `ring` (D10.2, layer 0.6.0): the token of the send ring (frame_ring.h) the eye
// goes into as BGRA instead of being JPEG-encoded into CVF1 frames; empty = JPEG over the pipe, as before. A new token
// or a new box restarts the camera and so re-creates the ring.
struct CameraRequest {
  bool on = false;
  uint32_t width = 0, height = 0;  // the box, per eye
  uint32_t fps = 0;
  bool whole = false;
  int eye = -1;
  std::string ring;
  bool operator==(const CameraRequest& o) const {
    return on == o.on && width == o.width && height == o.height && fps == o.fps && whole == o.whole && eye == o.eye && ring == o.ring;
  }
  bool operator!=(const CameraRequest& o) const { return !(*this == o); }
};
constexpr uint32_t kCameraMaxSide = 4096;
constexpr uint32_t kCameraMaxFps = 60;

// D7.6.1: what theater shows instead of the companion's feed. Pattern = the layer's own stereo calibration image
// (layer.cpp drawPatternEye), shown in theater whatever the mode while asked; a control without "test" = None.
enum class TestPattern { None, Pattern };

// D7.5.2 (2026-11-03, layer 0.5.1): the sender's eye geometry for a side-by-side picture, from the control's "eyes"
// (two objects, left then right: "fov" [left, right, up, down] in radians with OpenXR's signs, "rect" [x, y, w, h] the
// crop taken inside the render with y from the top, "render" [w, h]): theater places each eye's window from the crop
// the sender took, in the sender's fov (layer.cpp eyeCrop), instead of assuming the sender's eyes are this headset's
// and the crop VPX's preview takes. Absent, null or malformed: not known, and the centre-crop rule places the window.
struct EyeGeometry {
  float fov[4] = {0, 0, 0, 0};
  int32_t rect[4] = {0, 0, 0, 0};
  int32_t render[2] = {0, 0};
  bool operator==(const EyeGeometry& o) const {
    for (int i = 0; i < 4; i++)
      if (fov[i] != o.fov[i] || rect[i] != o.rect[i]) return false;
    return render[0] == o.render[0] && render[1] == o.render[1];
  }
  bool operator!=(const EyeGeometry& o) const { return !(*this == o); }
};

struct Control {
  ViewMode mode = ViewMode::Panel;
  bool sbs = false;          // the video frame is left eye | right eye side by side
  bool panelCentre = false;  // panelPos "center": the D7.3 placement; else "low"
  // D7.4.5: the side-by-side theater picture's size against life size (1 = every pixel in the direction the sender's
  // eye rendered it). Optional in CVC1, clamped to [kTheaterScaleMin, kTheaterScaleMax].
  float theaterScale = kTheaterScale;
  CameraRequest camera;  // D7.5
  TestPattern test = TestPattern::None;  // D7.6.1
  bool eyesKnown = false;                // D7.5.2: `eyes` holds the sender's two eyes
  EyeGeometry eyes[2];
  // D7.5.9 / D7.6.10 (layer 0.5.2), the control's "tune": the distance in metres the stereo window's FRAME is placed
  // at (0 = infinity, the placement until 0.5.1: each eye's quad centred on the same tangent, so the frame doubles
  // against a table the eyes converge on a metre away; layer.cpp "the stereo window"), and a vertical offset per eye
  // (left, right) in degrees that moves that eye's quad up (positive) or down. Absent in the control = all zero.
  float tuneDepthM = 0.0f;
  float tuneDyDeg[2] = {0.0f, 0.0f};
  // D7.5.11 (layer 0.5.2), the control's "feather": the fraction of one eye's half width over which the side-by-side
  // video window's alpha ramps from 0 at each of its four edges to 1 (the frame fades into the black behind it instead
  // of ending on a hard line). 0 = hard edges (the default); the pattern, the mono screen and the panel are never feathered.
  float feather = 0.0f;
  // D10.2 (layer 0.6.0), the control's "video": {"ring": "<token>"}: theater takes its picture from the recv ring of that
  // token (frame_ring.h RingConsumer, filled by the video helper) instead of CVO2 frames. Empty (absent or null) = CVO2.
  std::string videoRing;
  // D8.12 (layer 0.7.0, protocol 4), the control's "scoreboard": {"corner": "top-right" | "top-left"}: the small
  // head-locked scoreboard (CVB1 frames) is drawn in that corner of the view while the mode on screen is hidden or
  // theater. Absent, null or not an object = no scoreboard (the default); any corner but "top-left" is top-right.
  bool scoreboard = false;
  bool scoreboardLeft = false;
  // Optional "offset": [right, up, ahead] in metres from the head (clamped to kScoreboardOffsetMin / Max; `right` is
  // mirrored for the left corner) and "widthM" (clamped to [kScoreboardWidthMinM, kScoreboardWidthMaxM]): where the
  // quad's centre is and how wide it is. Absent (scoreboardPlaced false, width 0) = the layer's defaults (layer.cpp).
  bool scoreboardPlaced = false;
  float scoreboardOffset[3] = {0.0f, 0.0f, 0.0f};
  float scoreboardWidthM = 0.0f;
  // D8.12.3 (layer 0.8.0, protocol 5), the scoreboard object's "anchor": "room": the quad stands in the room (LOCAL
  // space) at a place captured from the head (layer.cpp placeScoreboard) instead of in the corner of the view. Absent
  // or anything else (a protocol-4 companion; "follows my head") = false: head-locked, exactly as 0.7.0.
  bool scoreboardRoom = false;
  // D8.10.3 (layer 0.9.0, protocol 6), the control's "pointer": true: the controller pointer is on (layer.cpp "the
  // pointer"): a laser and a dot where a hand's aim ray meets the panel, the trigger there a click (CVP1), and that
  // hand's trigger held back from VPX while the ray rests on the panel. Absent or anything else = off (the default).
  bool pointer = false;
  // D8.10.6 (layer 0.10.0, protocol 7), the control's "menu": true: the in-game menu is open on the panel, so (with the
  // pointer on) the left thumbstick moves through it (CVP1 "nav") and is held back from VPX. Absent or anything else =
  // closed (the default): the stick is VPX's.
  bool menu = false;
};
constexpr float kScoreboardOffsetMin[3] = {0.0f, -1.0f, 0.3f};
constexpr float kScoreboardOffsetMax[3] = {2.0f, 2.0f, 5.0f};
constexpr float kScoreboardWidthMinM = 0.05f;
constexpr float kScoreboardWidthMaxM = 2.0f;
constexpr float kTheaterScaleMin = 0.25f;
constexpr float kTheaterScaleMax = 4.0f;
constexpr float kTuneDepthMinM = 0.3f;
constexpr float kTuneDepthMaxM = 100.0f;
constexpr float kTuneDyMaxDeg = 10.0f;
constexpr float kFeatherMax = 0.25f;

// Starts the server thread once per process (later calls do nothing) and pins this dll in memory, so the thread can
// never outlive the code it runs when the loader unloads the layer at xrDestroyInstance.
void panelPipeStart();

// The newest frame of `stream` not yet taken: swapped into `pixels` (top-down, BGRA for Panel and Scoreboard, RGBA for Video) with
// its size; false when none arrived since the last call. Older unread frames are dropped (newest wins).
bool panelPipeTake(Stream stream, std::vector<uint8_t>& pixels, uint32_t& width, uint32_t& height);

// A frame of `stream` arrived within kPanelHideAfterMs.
bool panelPipeLive(Stream stream);

// The control now.
Control panelPipeControl();

// D7.5: one whole message (magic, length and payload already laid out by the caller) to the connected companion, from
// any thread; blocks while the companion is slow to read; false when no companion is connected or the write failed
// (the connection is then dropped). Writes never interleave: one message at a time.
bool panelPipeSend(const uint8_t* data, size_t length);

// D7.6.2: goes up by one on every new connection (after the hello) and every control with "report": true; the render
// thread sends the session report whenever it differs from the value at its last report.
uint32_t panelPipeReportSerial();

// D8.12.3: goes up by one on every control whose "scoreboard" carries "place": true ("place it again"); the render
// thread captures the scoreboard's place from the head whenever it differs from the value at its last look.
uint32_t panelPipeScoreboardPlaceSerial();

// D8.12.3: the control's "scoreboard" read into `c` (its scoreboard fields only; nothing is stored or logged): what
// applyControl does with that key. True when the object carries "place": true. Here for tools/scoreboard_place_test.cpp.
bool panelPipeReadScoreboard(const std::string& body, Control& c);

// D8.10.3: the control's "pointer" read from a control's text (true only for "pointer": true): what applyControl does
// with that key. Here for tools/pointer_test.cpp.
bool panelPipeReadPointer(const std::string& body);

// D8.10.6: the control's "menu" read from a control's text (true only for "menu": true). Here for tools/pointer_test.cpp.
bool panelPipeReadMenu(const std::string& body);

// D7.6.2: a companion is connected now (a write may succeed).
bool panelPipeConnected();

// D7.6.2: one message, `magic` (4 characters) + u32 byteLength + `payload`, to the companion. Blocks like panelPipeSend.
bool panelPipeSendMessage(const char* magic, const std::string& payload);

// D7.5: a JSON status message ("CVS1") to the companion: the camera's state, `{"camera": "<state>", "why": "<why>", ...}`.
// `extra` is appended inside the object as is (already JSON, e.g. `,"source":[3072,3264]`), or empty.
bool panelPipeSendStatus(const char* camera, const std::string& why, const std::string& extra);

}  // namespace castcade
