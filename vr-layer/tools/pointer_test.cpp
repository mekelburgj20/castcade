// pointer_test: the proof of the controller pointer that can be had without a headset (D8.10.3, 2026-12-04, layer
// 0.9.0). A console program, built with the layer and run by its build (CMakeLists.txt: a failed check fails the
// build, in CI too); never shipped. It checks src/pointer.h (where a ray lands on the panel, the laser's pose, which
// trigger press is a click and when VPX must not see the trigger, since 0.9.1 when the layer syncs input itself, and since
// 0.10.0 (D8.10.6) the left thumbstick in the open menu) and the control's "pointer" and "menu" keys (src/panel_pipe.cpp).
// What it cannot show: that the runtime takes the layer's action set beside VPX's (OpenComposite attaches its own
// once per session; layer.cpp merges into that call), and how the laser looks.
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <string>

#include "panel_pipe.h"
#include "pointer.h"
#include "scoreboard_place.h"

using namespace castcade;

namespace {

int g_failed = 0;
int g_checked = 0;

void check(bool ok, const char* what, int line) {
  g_checked++;
  if (ok) return;
  g_failed++;
  std::printf("FAILED line %d: %s\n", line, what);
}
#define CHECK(x) check((x), #x, __LINE__)

bool almost(float a, float b, float tol) { return std::fabs(a - b) <= tol; }
PlaceVec unit(PlaceVec v) {
  const float l = pointerLength(v);
  return {v.x / l, v.y / l, v.z / l};
}

// The panel as layer.cpp draws it in panel mode: "low", 0.40 m wide, 960x640 (so 0.2667 m tall), facing the eye.
constexpr float kLow[3] = {0.0f, -0.42f, -0.9f};
constexpr float kW = 0.40f, kH = 0.40f * 640.0f / 960.0f;

void hits() {
  const PlacePose panel = placeFacingOrigin(kLow);
  const PlaceVec centre = panel.position;
  // A hand at the chin pointing at the panel's centre lands on its centre.
  const PlaceVec hand{0.1f, -0.25f, -0.3f};
  PointerHit h = pointerHitQuad(panel, kW, kH, hand, unit(pointerSub(centre, hand)));
  CHECK(h.facing && h.on && h.nearby);
  CHECK(almost(h.u, 0.5f, 1e-3f) && almost(h.v, 0.5f, 1e-3f));
  CHECK(almost(h.distance, pointerLength(pointerSub(centre, hand)), 1e-3f));
  // The panel's top-left corner (u 0, v 0) and bottom-right (u 1, v 1): v runs down, as the page's pixels do.
  const PlaceVec right = placeRotate(panel.orientation, {1.0f, 0.0f, 0.0f});
  const PlaceVec up = placeRotate(panel.orientation, {0.0f, 1.0f, 0.0f});
  const PlaceVec topLeft = pointerAdd(pointerAdd(centre, right, -kW * 0.4f), up, kH * 0.4f);  // u 0.1, v 0.1
  h = pointerHitQuad(panel, kW, kH, hand, unit(pointerSub(topLeft, hand)));
  CHECK(h.on && almost(h.u, 0.1f, 1e-3f) && almost(h.v, 0.1f, 1e-3f));
  const PlaceVec bottomRight = pointerAdd(pointerAdd(centre, right, kW * 0.45f), up, -kH * 0.45f);  // u 0.95, v 0.95
  h = pointerHitQuad(panel, kW, kH, hand, unit(pointerSub(bottomRight, hand)));
  CHECK(h.on && almost(h.u, 0.95f, 1e-3f) && almost(h.v, 0.95f, 1e-3f));
  // Just off the right edge: not on, still near (the laser shows as it comes onto the panel).
  const PlaceVec off = pointerAdd(centre, right, kW * 0.6f);  // u 1.1
  h = pointerHitQuad(panel, kW, kH, hand, unit(pointerSub(off, hand)));
  CHECK(h.facing && !h.on && h.nearby && almost(h.u, 1.1f, 1e-3f));
  // Far off (u 2): neither.
  const PlaceVec far = pointerAdd(centre, right, kW * 1.5f);
  h = pointerHitQuad(panel, kW, kH, hand, unit(pointerSub(far, hand)));
  CHECK(h.facing && !h.on && !h.nearby);
  // Pointing away from the panel (straight ahead, level, from a hand at the waist: over the table): no hit at all.
  h = pointerHitQuad(panel, kW, kH, {0.15f, -0.55f, -0.25f}, {0.0f, 0.0f, -1.0f});
  CHECK(!h.on);
  // Pointing away from it altogether (backwards): not facing.
  h = pointerHitQuad(panel, kW, kH, hand, unit(pointerSub(hand, centre)));
  CHECK(!h.facing && !h.on && !h.nearby);
  // From behind the panel (a hand past it, pointing back at the eye): its back never counts.
  const PlaceVec behind = pointerAdd(centre, placeRotate(panel.orientation, {0.0f, 0.0f, 1.0f}), -0.2f);
  h = pointerHitQuad(panel, kW, kH, behind, unit(pointerSub(PlaceVec{0, 0, 0}, behind)));
  CHECK(!h.facing && !h.on);
  // Along the panel's plane: not facing.
  h = pointerHitQuad(panel, kW, kH, pointerAdd(centre, right, -1.0f), right);
  CHECK(!h.facing);
  // Too far: a ray that would meet the plane 5 m away does not count.
  h = pointerHitQuad(panel, kW, kH, pointerAdd(centre, placeRotate(panel.orientation, {0.0f, 0.0f, 1.0f}), 5.0f),
                     unit(pointerSub(centre, pointerAdd(centre, placeRotate(panel.orientation, {0.0f, 0.0f, 1.0f}), 5.0f))));
  CHECK(!h.facing);
  // A degenerate quad or a ray that is not a number: no hit, never a crash.
  CHECK(!pointerHitQuad(panel, 0.0f, kH, hand, {0, 0, -1}).facing);
  CHECK(!pointerHitQuad(panel, kW, kH, hand, {std::nanf(""), 0, 0}).facing);
  // The aim pose's forward is its -Z.
  const PlaceVec f = pointerForward({0.0f, 0.0f, 0.0f, 1.0f});
  CHECK(almost(f.x, 0.0f, 1e-6f) && almost(f.y, 0.0f, 1e-6f) && almost(f.z, -1.0f, 1e-6f));
}

void beam() {
  const PlacePose panel = placeFacingOrigin(kLow);
  const PlaceVec hand{0.1f, -0.25f, -0.3f};
  const PlaceVec d = unit(pointerSub(panel.position, hand));
  const float len = pointerLength(pointerSub(panel.position, hand));
  const PointerBeam b = pointerBeamPose(hand, d, len, {0.0f, 0.0f, 0.0f});
  CHECK(b.ok);
  CHECK(almost(b.length, len - kPointerBeamStartM, 1e-4f));
  const PlaceQuat& q = b.pose.orientation;
  CHECK(almost(std::sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w), 1.0f, 1e-4f));
  // Its Y runs along the beam, its front faces the eye (across the beam), and it spans the hand's tip to the hit.
  const PlaceVec y = placeRotate(q, {0.0f, 1.0f, 0.0f});
  CHECK(almost(pointerDot(y, d), 1.0f, 1e-4f));
  const PlaceVec front = placeRotate(q, {0.0f, 0.0f, 1.0f});
  CHECK(almost(pointerDot(front, d), 0.0f, 1e-4f));
  CHECK(pointerDot(front, pointerSub(PlaceVec{0, 0, 0}, b.pose.position)) > 0.0f);
  const PlaceVec tip = pointerAdd(b.pose.position, y, -b.length * 0.5f), end = pointerAdd(b.pose.position, y, b.length * 0.5f);
  CHECK(almost(pointerLength(pointerSub(tip, pointerAdd(hand, d, kPointerBeamStartM))), 0.0f, 1e-4f));
  CHECK(almost(pointerLength(pointerSub(end, panel.position)), 0.0f, 1e-4f));
  // A beam aimed straight at the eye, or shorter than its start: not drawn.
  CHECK(!pointerBeamPose({0, 0, -1}, {0, 0, 1}, 0.5f, {0, 0, 0}).ok);
  CHECK(!pointerBeamPose(hand, d, 0.01f, {0, 0, 0}).ok);
  // The dot: on the plane, lifted towards the front, turned as the panel.
  const PlacePose dot = pointerDotPose(panel, panel.position);
  const PlaceVec n = placeRotate(panel.orientation, {0.0f, 0.0f, 1.0f});
  CHECK(almost(pointerDot(pointerSub(dot.position, panel.position), n), kPointerDotLiftM, 1e-5f));
}

void steps() {
  // A click on the panel: the press is the panel's (held from VPX) until let go, wherever the ray goes meanwhile.
  PointerHand h;
  PointerStepResult r = pointerStep(h, true, false);
  CHECK(!r.click && r.hold);  // resting on the panel: held back from VPX
  r = pointerStep(h, true, true);
  CHECK(r.click && r.hold);
  r = pointerStep(h, true, true);
  CHECK(!r.click && r.hold);  // held: one click only
  r = pointerStep(h, false, true);
  CHECK(!r.click && r.hold);  // the ray left the panel with the trigger still down: still the panel's
  r = pointerStep(h, false, false);
  CHECK(!r.click && !r.hold);  // let go off the panel: VPX's again
  // A flipper held up while the ray crosses the panel: never a click, never dropped.
  h = {};
  r = pointerStep(h, false, true);
  CHECK(!r.click && !r.hold);
  r = pointerStep(h, true, true);
  CHECK(!r.click && !r.hold);
  r = pointerStep(h, true, false);
  CHECK(!r.click && r.hold);  // let go on the panel: from now on the panel's
  r = pointerStep(h, true, true);
  CHECK(r.click && r.hold);
  // Off the panel altogether: every press is VPX's.
  h = {};
  for (int i = 0; i < 4; i++) {
    r = pointerStep(h, false, i % 2 == 1);
    CHECK(!r.click && !r.hold);
  }
}

void selfSync() {
  // D8.10.3.2: the layer syncs input itself while the app is quiet. Never synced: only 2 s after the attach.
  CHECK(!pointerSelfSyncDue(1000, 1000, 0));
  CHECK(!pointerSelfSyncDue(3000, 1000, 0));
  CHECK(pointerSelfSyncDue(3001, 1000, 0));
  // Synced once at the start (OpenComposite's probe, ~170 ms) and then quiet: due 250 ms after that sync.
  CHECK(!pointerSelfSyncDue(1420, 1000, 1170));
  CHECK(pointerSelfSyncDue(1421, 1000, 1170));
  CHECK(pointerSelfSyncDue(60000, 1000, 1170));
  // An app that syncs every frame (11 ms at 90 Hz): never due, so the layer steps aside by itself.
  for (uint64_t t = 5000; t < 6000; t += 11) CHECK(!pointerSelfSyncDue(t + 11, 1000, t));
  // The app's sync landed after `now` was read: just now, not 584 million years ago.
  CHECK(!pointerSelfSyncDue(5000, 1000, 5003));
  CHECK(!pointerSelfSyncDue(500, 1000, 0));
}

void stick() {
  // D8.10.6: the left thumbstick in the open menu.
  PointerStick s;
  // The menu closed: nothing, whatever the stick does (it is VPX's).
  CHECK(stickStep(s, false, 0.0f, 1.0f, false, 0).key == StickKey::None);
  CHECK(!stickStep(s, false, 0.0f, 0.0f, true, 10).choose);
  // The menu opens with the click still held from before and the stick pushed (a nudge): neither counts.
  StickStepResult r = stickStep(s, true, 0.9f, 0.0f, true, 20);
  CHECK(r.key == StickKey::None && !r.choose);
  CHECK(stickStep(s, true, 0.9f, 0.0f, false, 40).key == StickKey::None);
  // Back near the centre: armed. Then up: one move at once.
  CHECK(stickStep(s, true, 0.1f, 0.2f, false, 60).key == StickKey::None);
  CHECK(stickStep(s, true, 0.0f, 0.5f, false, 70).key == StickKey::None);  // under kStickOnAt
  CHECK(stickStep(s, true, 0.0f, 0.7f, false, 80).key == StickKey::Up);
  // Held: nothing more until kStickRepeatFirstMs, then every kStickRepeatMs.
  CHECK(stickStep(s, true, 0.0f, 0.9f, false, 80 + kStickRepeatFirstMs - 1).key == StickKey::None);
  CHECK(stickStep(s, true, 0.0f, 0.9f, false, 80 + kStickRepeatFirstMs).key == StickKey::Up);
  CHECK(stickStep(s, true, 0.0f, 0.9f, false, 80 + kStickRepeatFirstMs + kStickRepeatMs - 1).key == StickKey::None);
  CHECK(stickStep(s, true, 0.0f, 0.9f, false, 80 + kStickRepeatFirstMs + kStickRepeatMs).key == StickKey::Up);
  // Easing off to 0.4 keeps the push held (hysteresis), with no new move before the repeat.
  CHECK(stickStep(s, true, 0.0f, 0.4f, false, 80 + kStickRepeatFirstMs + kStickRepeatMs + 10).key == StickKey::None);
  // Let go under kStickOffAt: released; down then moves at once.
  CHECK(stickStep(s, true, 0.0f, 0.2f, false, 1000).key == StickKey::None);
  CHECK(stickStep(s, true, 0.0f, -0.8f, false, 1010).key == StickKey::Down);
  // Swept from down to the right in one go: down is let go, right is pushed.
  CHECK(stickStep(s, true, 0.8f, -0.1f, false, 1020).key == StickKey::Right);
  CHECK(stickStep(s, true, 0.0f, 0.0f, false, 1030).key == StickKey::None);
  CHECK(stickStep(s, true, -0.7f, 0.0f, false, 1040).key == StickKey::Left);
  CHECK(stickStep(s, true, 0.0f, 0.0f, false, 1050).key == StickKey::None);
  // A diagonal: the larger axis decides; up wins a tie.
  CHECK(stickStep(s, true, 0.65f, -0.8f, false, 1060).key == StickKey::Down);
  CHECK(stickStep(s, true, 0.0f, 0.0f, false, 1070).key == StickKey::None);
  CHECK(stickStep(s, true, 0.7f, 0.7f, false, 1080).key == StickKey::Up);
  CHECK(stickStep(s, true, 0.0f, 0.0f, false, 1090).key == StickKey::None);
  // The click: a new press chooses once; held, nothing more; let go and pressed again, again.
  CHECK(stickStep(s, true, 0.0f, 0.0f, true, 1100).choose);
  CHECK(!stickStep(s, true, 0.0f, 0.0f, true, 1110).choose);
  CHECK(!stickStep(s, true, 0.0f, 0.0f, false, 1120).choose);
  CHECK(stickStep(s, true, 0.0f, 0.0f, true, 1130).choose);
  // Not a number reads as at rest.
  CHECK(stickStep(s, true, std::nanf(""), std::nanf(""), true, 1140).key == StickKey::None);
  // The menu closes with the stick held, and opens again: not the menu's until the stick has been near the centre.
  CHECK(stickStep(s, false, 0.0f, 0.9f, false, 1200).key == StickKey::None);
  CHECK(stickStep(s, true, 0.0f, 0.9f, false, 1210).key == StickKey::None);
  CHECK(stickStep(s, true, 0.0f, 0.9f, false, 2000).key == StickKey::None);
  CHECK(stickStep(s, true, 0.0f, 0.0f, false, 2010).key == StickKey::None);
  CHECK(stickStep(s, true, 0.0f, 0.9f, false, 2020).key == StickKey::Up);
  CHECK(std::string(stickKeyName(StickKey::Up)) == "up" && std::string(stickKeyName(StickKey::Down)) == "down" &&
        std::string(stickKeyName(StickKey::Left)) == "left" && std::string(stickKeyName(StickKey::Right)) == "right");
}

void control() {
  // The control's "pointer" (protocol 6): true turns it on; absent, false or anything else is off (a protocol-5
  // companion never sends it, so the layer then adds nothing to the picture and holds nothing back).
  CHECK(panelPipeReadPointer("{\"mode\":\"panel\",\"pointer\":true}"));
  CHECK(!panelPipeReadPointer("{\"mode\":\"panel\"}"));
  CHECK(!panelPipeReadPointer("{\"mode\":\"panel\",\"pointer\":false}"));
  CHECK(!panelPipeReadPointer("{\"mode\":\"panel\",\"pointer\":\"yes\"}"));
  CHECK(panelPipeReadPointer("{\"mode\":\"panel\", \"pointer\" : true, \"stereo\":\"mono\"}"));
  // D8.10.6, protocol 7: "menu": true says the menu is open; anything else (a protocol-6 companion sends none) is closed.
  CHECK(panelPipeReadMenu("{\"mode\":\"panel\",\"pointer\":true,\"menu\":true}"));
  CHECK(!panelPipeReadMenu("{\"mode\":\"panel\",\"pointer\":true}"));
  CHECK(!panelPipeReadMenu("{\"mode\":\"panel\",\"menu\":false}"));
  CHECK(!panelPipeReadMenu("{\"mode\":\"panel\",\"menu\":1}"));
  CHECK(kPipeProtocol == 7);
}

}  // namespace

int main() {
  hits();
  beam();
  steps();
  selfSync();
  stick();
  control();
  std::printf("pointer_test: %d checks, %d failed\n", g_checked, g_failed);
  return g_failed == 0 ? 0 : 1;
}
