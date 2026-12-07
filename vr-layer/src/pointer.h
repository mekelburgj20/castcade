// pointer.h: pointing at the match panel with a headset controller (D8.10.3, 2026-12-04, layer 0.9.0, pipe protocol 6).
//
// The owner after the lobby night of 2026-12-03 with Krobs: "when in VR, I want to easily start the match. Can we use
// the Quest controllers to click start match and other menu items?" So the layer adds its own action set to VPX's
// session (layer.cpp "the pointer"): each hand's aim pose, its trigger, and the left controller's menu button. Each
// frame it casts each hand's aim ray onto the panel quad; a hand whose ray is on the panel draws a thin laser to it and
// a dot where it lands, and the trigger pressed there is a click at that point of the panel, sent to the companion.
//
// This file is the part that needs no OpenXR and no Windows, so tools/pointer_test.cpp can prove it at build time:
//   - pointerHitQuad: where a ray meets a quad, in the quad's own u, v (0..1, v from the top, as the panel page's
//     pixels run), and whether that is on it;
//   - pointerBeamPose: the pose of the laser, a thin quad from the hand to the hit, turned about its own length to face
//     the eye;
//   - pointerStep: one hand's trigger against the panel: which press is a click, and when VPX must not see the trigger
//     (the "hold"). The owner plays the flippers with the Quest controllers, so the trigger also reaches VPX; a press
//     that began on the panel is the panel's until it is let go, and while the ray rests on the panel the trigger is
//     held back from VPX, unless a press that began off the panel (a flipper held up) is still down: that one stays
//     VPX's until it is let go, so a flipper never drops because the ray crossed the panel;
//   - stickStep (D8.10.6, layer 0.10.0): the left thumbstick while the menu is open: which push moves the menu's
//     cursor, when a held push repeats, and which click chooses.
//
// Conventions (OpenXR's, as scoreboard_place.h): +X right, +Y up, -Z ahead; a quad's front is its +Z, its width along X
// and its height along Y. Everything here is in one space (the layer uses VIEW space: the panel is head-locked there).
#pragma once

#include <cmath>
#include <cstdint>

#include "scoreboard_place.h"

namespace castcade {

// A ray this long or longer never reaches the panel (the panel is under a metre from the eye; a hand is closer still).
constexpr float kPointerMaxM = 4.0f;
// How far past the panel's edges (a fraction of its size) the laser is still drawn: the player sees it come onto the
// panel while aiming, and never sees it anywhere else (not over the table while playing).
constexpr float kPointerNearMargin = 0.25f;
// The laser's thickness and the dot's size, in metres (at the panel's distance: 2.5 mm is about a sixth of a degree,
// a hair; 14 mm is about one menu line's height on the 0.40 m panel, so the dot never hides a whole line).
constexpr float kPointerBeamWidthM = 0.0025f;
constexpr float kPointerDotM = 0.014f;
// The dot sits this far in front of the panel (no z-fighting with it).
constexpr float kPointerDotLiftM = 0.002f;
// The beam starts this far ahead of the controller's aim origin (the controller's tip, not inside it).
constexpr float kPointerBeamStartM = 0.02f;

struct PointerHit {
  bool facing = false;  // the ray meets the quad's plane from the front, ahead of the hand, within kPointerMaxM
  bool on = false;      // ... inside the quad
  bool nearby = false;    // ... inside the quad grown by kPointerNearMargin on every side
  float u = 0.0f, v = 0.0f;  // where on the quad: 0..1 left to right, 0..1 top to bottom (unclamped)
  float distance = 0.0f;     // along the ray, metres
  PlaceVec at;               // the point on the plane
};

inline float pointerDot(const PlaceVec& a, const PlaceVec& b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
inline PlaceVec pointerSub(const PlaceVec& a, const PlaceVec& b) { return {a.x - b.x, a.y - b.y, a.z - b.z}; }
inline PlaceVec pointerAdd(const PlaceVec& a, const PlaceVec& b, float s) { return {a.x + b.x * s, a.y + b.y * s, a.z + b.z * s}; }
inline PlaceVec pointerCross(const PlaceVec& a, const PlaceVec& b) { return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x}; }
inline float pointerLength(const PlaceVec& a) { return std::sqrt(pointerDot(a, a)); }
inline PlaceQuat pointerConjugate(const PlaceQuat& q) { return {-q.x, -q.y, -q.z, q.w}; }

// The forward of an aim pose: OpenXR's aim pose points along its -Z.
inline PlaceVec pointerForward(const PlaceQuat& aim) { return placeRotate(aim, {0.0f, 0.0f, -1.0f}); }

// The ray (origin `o`, unit direction `d`) against the quad of `width` x `height` metres at `quad` (centre and
// orientation). Only the quad's front counts: a ray that comes at it from behind, runs along it, or meets its plane
// behind the hand or further than kPointerMaxM is not facing it.
inline PointerHit pointerHitQuad(const PlacePose& quad, float width, float height, const PlaceVec& o, const PlaceVec& d) {
  PointerHit h;
  if (!(width > 0.0f) || !(height > 0.0f)) return h;
  const PlaceVec n = placeRotate(quad.orientation, {0.0f, 0.0f, 1.0f});
  const float denom = pointerDot(d, n);
  if (!(denom < -1e-4f)) return h;  // from behind, or along the plane (or not a number)
  const float t = pointerDot(pointerSub(quad.position, o), n) / denom;
  if (!(t > 0.0f) || t > kPointerMaxM) return h;
  h.facing = true;
  h.distance = t;
  h.at = pointerAdd(o, d, t);
  const PlaceVec local = placeRotate(pointerConjugate(quad.orientation), pointerSub(h.at, quad.position));
  h.u = local.x / width + 0.5f;
  h.v = 0.5f - local.y / height;
  h.on = h.u >= 0.0f && h.u <= 1.0f && h.v >= 0.0f && h.v <= 1.0f;
  h.nearby = h.u >= -kPointerNearMargin && h.u <= 1.0f + kPointerNearMargin && h.v >= -kPointerNearMargin && h.v <= 1.0f + kPointerNearMargin;
  return h;
}

// A rotation whose columns are `right`, `up`, `front` (an orthonormal right-handed basis) as a unit quaternion
// (Shepperd, as placeFacingOrigin).
inline PlaceQuat pointerBasis(const PlaceVec& r, const PlaceVec& u, const PlaceVec& f) {
  const float m00 = r.x, m01 = u.x, m02 = f.x, m10 = r.y, m11 = u.y, m12 = f.y, m20 = r.z, m21 = u.z, m22 = f.z;
  const float tr = m00 + m11 + m22;
  PlaceQuat q;
  if (tr > 0.0f) {
    const float s = std::sqrt(tr + 1.0f) * 2.0f;
    q.w = 0.25f * s, q.x = (m21 - m12) / s, q.y = (m02 - m20) / s, q.z = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const float s = std::sqrt(1.0f + m00 - m11 - m22) * 2.0f;
    q.w = (m21 - m12) / s, q.x = 0.25f * s, q.y = (m01 + m10) / s, q.z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const float s = std::sqrt(1.0f + m11 - m00 - m22) * 2.0f;
    q.w = (m02 - m20) / s, q.x = (m01 + m10) / s, q.y = 0.25f * s, q.z = (m12 + m21) / s;
  } else {
    const float s = std::sqrt(1.0f + m22 - m00 - m11) * 2.0f;
    q.w = (m10 - m01) / s, q.x = (m02 + m20) / s, q.y = (m12 + m21) / s, q.z = 0.25f * s;
  }
  const float l = std::sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
  return {q.x / l, q.y / l, q.z / l, q.w / l};
}

struct PointerBeam {
  bool ok = false;
  PlacePose pose;
  float length = 0.0f;  // the quad's height (its Y runs along the beam); its width is kPointerBeamWidthM
};

// The laser from `o` along the unit `d` for `length` metres (to the hit), seen from `eye`: a quad whose Y runs along
// the beam, turned about that line so its front faces the eye as nearly as a line can. A beam pointing straight at the
// eye (nothing to see of it) is not drawn.
inline PointerBeam pointerBeamPose(const PlaceVec& o, const PlaceVec& d, float length, const PlaceVec& eye) {
  PointerBeam b;
  const float from = kPointerBeamStartM;
  if (!(length > from + 0.005f)) return b;
  const float len = length - from;
  const PlaceVec mid = pointerAdd(o, d, from + len * 0.5f);
  PlaceVec toEye = pointerSub(eye, mid);
  // The part of the way to the eye that is across the beam: the quad's front.
  toEye = pointerAdd(toEye, d, -pointerDot(toEye, d));
  const float l = pointerLength(toEye);
  if (!(l > 1e-4f)) return b;
  const PlaceVec front{toEye.x / l, toEye.y / l, toEye.z / l};
  const PlaceVec right = pointerCross(d, front);  // up x front, with up = d
  b.pose.position = mid;
  b.pose.orientation = pointerBasis(right, d, front);
  b.length = len;
  b.ok = true;
  return b;
}

// The dot where the ray lands: on the quad's plane, lifted kPointerDotLiftM towards its front, turned as the quad is.
inline PlacePose pointerDotPose(const PlacePose& quad, const PlaceVec& at) {
  const PlaceVec n = placeRotate(quad.orientation, {0.0f, 0.0f, 1.0f});
  return {quad.orientation, pointerAdd(at, n, kPointerDotLiftM)};
}

// One hand's trigger against the panel, stepped at every input sync (layer.cpp, after VPX's xrSyncActions).
struct PointerHand {
  bool down = false;          // the trigger was held at the last step
  bool pressOnPanel = false;  // the press being held began with the ray on the panel: it is the panel's
  bool pressOffPanel = false; // the press being held began off the panel: it is VPX's
};

struct PointerStepResult {
  bool click = false;  // the trigger went down with the ray on the panel: a click there
  bool hold = false;   // VPX must see this hand's trigger let go now
};

// `on`: the ray is on the panel now (the panel is shown, and the pointer is on); `down`: the trigger is held now.
inline PointerStepResult pointerStep(PointerHand& h, bool on, bool down) {
  PointerStepResult r;
  if (down && !h.down) {
    if (on) {
      h.pressOnPanel = true;
      r.click = true;
    } else {
      h.pressOffPanel = true;
    }
  }
  if (!down) h.pressOnPanel = h.pressOffPanel = false;
  h.down = down;
  r.hold = h.pressOnPanel || (on && !h.pressOffPanel);
  return r;
}

// D8.10.3.2 (layer 0.9.1): when the layer syncs input itself. A runtime reads the controllers' buttons only at
// xrSyncActions (Virtual Desktop's copies them into its cache there; poses are read live at xrLocateSpace), and the
// layer's set rides on the app's syncs. But VPX through OpenComposite syncs only while OpenComposite waits for both
// hands' interaction profile (about the first 170 ms of the session), then never again: the laser moved and no trigger
// or menu button ever did. So, while the pointer is on, the layer syncs once a frame whenever the app has been quiet
// for more than kPointerAppQuietMs, or has never synced kPointerNeverSyncedMs after the attach. An app that syncs
// every frame (11 ms at 90 Hz) never lets that happen, so the layer steps aside by itself when the app syncs again.
constexpr uint64_t kPointerAppQuietMs = 250;
constexpr uint64_t kPointerNeverSyncedMs = 2000;

// `now`, `attachedAt` (the layer's set attached) and `lastAppSync` (the app's last sync; 0 = never) in ms of one clock.
// A time later than `now` (the app's sync landed after `now` was read) counts as just now.
inline bool pointerSelfSyncDue(uint64_t now, uint64_t attachedAt, uint64_t lastAppSync) {
  if (lastAppSync == 0) return now > attachedAt && now - attachedAt > kPointerNeverSyncedMs;
  return now > lastAppSync && now - lastAppSync > kPointerAppQuietMs;
}

// D8.10.6 (2026-12-06, layer 0.10.0, pipe protocol 7): the left thumbstick in the menu. The owner after the match night
// of 2026-12-06: "use the Quest controller's left joystick to move the items in the pop up menu scroll up or down -
// rather than pointing". While the control says the menu is open ("menu": true), the left stick pushed up or down
// moves the menu's cursor a line, and again while it is held (after kStickRepeatFirstMs, then every kStickRepeatMs);
// pushed left or right it is the menu's Left / Right (a volume line's − and +); pressed in (its click) it chooses the
// line. All of it is held back from VPX while the menu is open, and VPX's as ever when it is closed.
//   - A push counts from kStickOnAt of full deflection and lasts until it falls under kStickOffAt (hysteresis: a stick
//     resting near the line does not chatter). The larger of the two axes decides the direction; up wins a tie.
//   - When the menu opens, the stick is not the menu's until it has been near the centre once: a stick held over for a
//     nudge when the menu came up moves nothing. A click held down then is no press either (only a new one counts).
constexpr float kStickOnAt = 0.6f;
constexpr float kStickOffAt = 0.35f;
constexpr uint64_t kStickRepeatFirstMs = 450;
constexpr uint64_t kStickRepeatMs = 160;

enum class StickKey { None = 0, Up, Down, Left, Right };

struct PointerStick {
  bool open = false;      // the menu was open at the last step
  bool armed = false;     // the stick has been near the centre since the menu opened
  StickKey dir = StickKey::None;  // the push being held
  uint64_t repeatAt = 0;  // when the held push moves again
  bool clickDown = false; // the stick's click was down at the last step
};

struct StickStepResult {
  StickKey key = StickKey::None;  // a move to send now (a push, or its repeat)
  bool choose = false;            // the click went down: choose the line
};

inline const char* stickKeyName(StickKey k) {
  switch (k) {
    case StickKey::Up: return "up";
    case StickKey::Down: return "down";
    case StickKey::Left: return "left";
    case StickKey::Right: return "right";
    default: return "";
  }
}

// How far the stick is pushed towards `k` (negative: the other way). OpenXR's thumbstick: +y up (forward), +x right.
inline float stickAlong(StickKey k, float x, float y) {
  switch (k) {
    case StickKey::Up: return y;
    case StickKey::Down: return -y;
    case StickKey::Left: return -x;
    case StickKey::Right: return x;
    default: return 0.0f;
  }
}

// One step of the left stick (at every input sync): `menuOpen` (the control's "menu", with the pointer on), the stick's
// `x`, `y` (-1..1) and its `click`, at `now` (ms).
inline StickStepResult stickStep(PointerStick& s, bool menuOpen, float x, float y, bool click, uint64_t now) {
  StickStepResult r;
  if (!(x == x)) x = 0.0f;  // not a number: at rest
  if (!(y == y)) y = 0.0f;
  if (!menuOpen) {
    s.open = s.armed = false;
    s.dir = StickKey::None;
    s.clickDown = click;
    return r;
  }
  if (!s.open) {
    s.open = true;
    s.armed = false;
    s.dir = StickKey::None;
  }
  r.choose = click && !s.clickDown;
  s.clickDown = click;
  const float ax = std::fabs(x), ay = std::fabs(y);
  if (!s.armed) {
    if (ax < kStickOffAt && ay < kStickOffAt) s.armed = true;
    return r;
  }
  if (s.dir != StickKey::None && stickAlong(s.dir, x, y) < kStickOffAt) s.dir = StickKey::None;
  if (s.dir != StickKey::None) {
    if (now >= s.repeatAt) {
      r.key = s.dir;
      s.repeatAt = now + kStickRepeatMs;
    }
    return r;
  }
  StickKey k = StickKey::None;
  if (ay >= kStickOnAt && ay >= ax) k = y > 0.0f ? StickKey::Up : StickKey::Down;
  else if (ax >= kStickOnAt) k = x > 0.0f ? StickKey::Right : StickKey::Left;
  if (k != StickKey::None) {
    s.dir = k;
    s.repeatAt = now + kStickRepeatFirstMs;
    r.key = k;
  }
  return r;
}

}  // namespace castcade
