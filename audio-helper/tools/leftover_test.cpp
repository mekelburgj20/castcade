// leftover_test: the checks of src/leftover.h (D2.8.6, castcade-audio 0.3.1) that need no audio device. Built with the
// helper and run by its build (a failed check fails the build, in CI too); never shipped. It checks that a mute left
// on an exited VPX is taken back on every session of the next process of that exe and on no other, that a volume the
// player moved is left alone, that a leftover ends with its bound process, and the state file lines.
// What it cannot show: that Windows' mixer keeps a mute per program file (that is a rig observation, Krobs 2026-12-06).
#include <cstdio>
#include <set>
#include <string>
#include <vector>

#include "leftover.h"

using namespace castcade_audio;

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

const std::string kVpx = "g:\\vpinball\\visualpinball\\vpinballx_gl64_castcade.exe";
const std::string kOther = "g:\\vpinball\\visualpinball\\vpinballx_gl64.exe";

Leftovers::Session session(const std::string& id, uint32_t pid, const std::string& exe, bool muted, float volume = 1.0f) {
  Leftovers::Session s;
  s.id = id;
  s.pid = pid;
  s.exe = exe;
  s.muted = muted;
  s.volume = volume;
  return s;
}

void muteLeftOnTheNextProcess() {
  Leftovers l;
  std::set<uint32_t> living{10460};
  const auto alive = [&](uint32_t pid, const std::string&) { return living.count(pid) > 0; };
  l.addMute(kVpx);
  bool changed = false;
  // The other VPX exe and a session that cannot be read are never touched.
  auto acts = l.consider({session("o1", 500, kOther, true), session("x", 600, "", true)}, alive, changed);
  CHECK(acts.empty());
  CHECK(!changed);
  // The next process of the exe: both of its sessions muted by Windows, unmuted once each.
  acts = l.consider({session("a", 10460, kVpx, true), session("b", 10460, kVpx, true)}, alive, changed);
  CHECK(acts.size() == 2);
  CHECK(changed);
  CHECK(acts[0].unmute && acts[1].unmute && !acts[0].setVolume);
  // Bound to a running process: no longer written to the state file.
  CHECK(l.lines().empty());
  CHECK(!l.empty());
  // Seen again (now muted by Castcade for another player's turn): not touched a second time.
  acts = l.consider({session("a", 10460, kVpx, true), session("b", 10460, kVpx, true)}, alive, changed);
  CHECK(acts.empty());
  // A session that comes later in the same process is handled too.
  acts = l.consider({session("c", 10460, kVpx, true)}, alive, changed);
  CHECK(acts.size() == 1 && acts[0].id == "c");
  // A second process of the same exe is not the bound one.
  living.insert(777);
  acts = l.consider({session("d", 777, kVpx, true)}, alive, changed);
  CHECK(acts.empty());
  // The bound process exits: the leftover ends.
  living.erase(10460);
  acts = l.consider({}, alive, changed);
  CHECK(changed);
  CHECK(l.empty());
}

void unmutedSessionEndsWithoutAction() {
  Leftovers l;
  const auto alive = [](uint32_t, const std::string&) { return true; };
  l.addMute(kVpx);
  bool changed = false;
  // Windows did not keep the mute: nothing to do, and the leftover is bound, so a later mute of this process by the
  // player is never undone.
  auto acts = l.consider({session("a", 42, kVpx, false)}, alive, changed);
  CHECK(acts.empty());
  CHECK(changed);
  acts = l.consider({session("a", 42, kVpx, true)}, alive, changed);
  CHECK(acts.empty());
}

void levelPutBack() {
  Leftovers l;
  const auto alive = [](uint32_t, const std::string&) { return true; };
  l.addLevel(kVpx, 1.0f, 0.1f);
  bool changed = false;
  auto acts = l.consider({session("a", 1, kVpx, false, 0.1f)}, alive, changed);
  CHECK(acts.size() == 1);
  CHECK(acts[0].setVolume && !acts[0].unmute);
  CHECK(sameVolume(acts[0].volume, 1.0f));
  // The player moved it: theirs.
  Leftovers m;
  m.addLevel(kVpx, 1.0f, 0.1f);
  acts = m.consider({session("a", 1, kVpx, false, 0.6f)}, alive, changed);
  CHECK(acts.empty());
  // Both left: one action carries both.
  Leftovers n;
  n.addMute(kVpx);
  n.addLevel(kVpx, 0.8f, 0.3f);
  acts = n.consider({session("a", 1, kVpx, true, 0.3f)}, alive, changed);
  CHECK(acts.size() == 1 && acts[0].unmute && acts[0].setVolume && sameVolume(acts[0].volume, 0.8f));
}

void stateLines() {
  Leftovers l;
  l.addMute("c:\\a b\\vpx.exe");
  l.addLevel("c:\\a b\\vpx.exe", 0.75f, 0.1f);
  l.addMute("");  // ignored
  const std::vector<std::string> lines = l.lines();
  CHECK(lines.size() == 2);
  Leftovers r;
  for (const std::string& line : lines) CHECK(r.parse(line));
  CHECK(r.lines() == lines);
  // A 0.3.0 line (a session id) and a bad level are not leftovers / are dropped.
  CHECK(!r.parse("{0.0.0.00000000}.{abc}|#%b{def}"));
  CHECK(!r.parse("level 0.5000 {id}"));
  Leftovers bad;
  CHECK(bad.parse("left-level 3 0.1 c:\\x.exe"));
  CHECK(bad.empty());
  CHECK(bad.parse("left-level 0.5"));
  CHECK(bad.empty());
}

}  // namespace

int main() {
  muteLeftOnTheNextProcess();
  unmutedSessionEndsWithoutAction();
  levelPutBack();
  stateLines();
  std::printf("leftover_test: %d checks, %d failed\n", g_checked, g_failed);
  return g_failed == 0 ? 0 : 1;
}
