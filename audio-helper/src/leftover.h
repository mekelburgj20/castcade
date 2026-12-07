// castcade-audio's leftovers (D2.8.6, 0.3.1): a mute or a volume this helper set on a process that exited before it was
// taken back. Pure C++17, no Windows: tools/leftover_test.cpp checks it in every build.
//
// Why. Windows keeps an app's mute and volume in its mixer per program file, and a new process of that file starts
// with what the last one ended with. Castcade mutes this rig's VPX while another player is up (and sets its volume
// while this rig is up); when that VPX exits before the unmute (a table reopened, VPX quit or crashed during another
// player's turn), every later start of the same exe begins muted, with Castcade or without it, and from 0.3.0 the
// helper took such a session for the player's own choice and left it (Krobs, 2026-12-06: the Castcade VPX build silent
// from then on, his other VPX fine). Taking it back on the dead session does not reach what Windows keeps.
//
// What. When a session the helper holds belongs to a process that has exited, its program file (lower case, as a key)
// becomes a leftover: `mute` and/or `level` (the volume it had before, and the one the helper gave it). The first
// living process of that file whose sessions the helper sees afterwards is bound to the leftover, and each of its
// sessions, once: a muted one is unmuted; one at exactly the volume the helper gave is put back to the one before
// (a volume the player moved meanwhile is theirs). Once the bound process has exited the leftover is gone. The helper
// keeps leftovers in its state file, so a later run (Castcade restarted) still repairs them.
#pragma once

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <map>
#include <set>
#include <string>
#include <vector>

namespace castcade_audio {

inline bool sameVolume(float a, float b) { return std::fabs(a - b) < 0.005f; }

class Leftovers {
 public:
  // A session as the helper sees it now. `exe`: the program file in lower case, "" when the process cannot be read
  // (gone, or not ours to open): such a session is never matched.
  struct Session {
    std::string id;
    uint32_t pid = 0;
    std::string exe;
    bool muted = false;
    float volume = 1.0f;
  };
  // What to do to one session: unmute it, and/or set its volume.
  struct Action {
    std::string id;
    uint32_t pid = 0;
    std::string exe;
    bool unmute = false;
    bool setVolume = false;
    float volume = 1.0f;
  };

  bool empty() const { return entries_.empty(); }
  size_t size() const { return entries_.size(); }

  void addMute(const std::string& exe) {
    if (exe.empty()) return;
    Entry& e = entries_[exe];
    e.mute = true;
    e.pid = 0;
    e.done.clear();
  }

  void addLevel(const std::string& exe, float previous, float set) {
    if (exe.empty()) return;
    Entry& e = entries_[exe];
    e.level = true;
    e.previous = previous;
    e.set = set;
    e.pid = 0;
    e.done.clear();
  }

  // The actions for the sessions seen now. `alive(pid, exe)`: whether a bound process still runs that exe (a bound one
  // that has exited ends its leftover). `changed` is set when a leftover was bound or ended (the state file should be saved).
  std::vector<Action> consider(const std::vector<Session>& sessions, const std::function<bool(uint32_t, const std::string&)>& alive, bool& changed) {
    std::vector<Action> out;
    changed = false;
    for (auto it = entries_.begin(); it != entries_.end();) {
      Entry& e = it->second;
      if (e.pid != 0 && !alive(e.pid, it->first)) {
        it = entries_.erase(it);
        changed = true;
        continue;
      }
      for (const Session& s : sessions) {
        if (s.exe != it->first || s.pid == 0) continue;
        if (e.pid == 0) {
          e.pid = s.pid;
          changed = true;
        }
        if (s.pid != e.pid || e.done.count(s.id)) continue;
        e.done.insert(s.id);
        Action a;
        a.id = s.id;
        a.pid = s.pid;
        a.exe = it->first;
        a.unmute = e.mute && s.muted;
        if (e.level && sameVolume(s.volume, e.set) && !sameVolume(e.previous, e.set)) {
          a.setVolume = true;
          a.volume = e.previous;
        }
        if (a.unmute || a.setVolume) out.push_back(a);
      }
      ++it;
    }
    return out;
  }

  // State file lines: `left-mute <exe>`, `left-level <previous> <set> <exe>` (the exe last: it may hold spaces). A
  // leftover already bound to a running process is not written: that process's sessions are as the player had them,
  // and Windows keeps that for the program when it exits.
  std::vector<std::string> lines() const {
    std::vector<std::string> out;
    for (const auto& kv : entries_) {
      if (kv.second.pid != 0) continue;
      if (kv.second.mute) out.push_back("left-mute " + kv.first);
      if (kv.second.level) {
        char buf[64];
        std::snprintf(buf, sizeof buf, "left-level %.4f %.4f ", static_cast<double>(kv.second.previous), static_cast<double>(kv.second.set));
        out.push_back(buf + kv.first);
      }
    }
    return out;
  }

  // One state file line; false when it is not a leftover line (the caller reads it as before).
  bool parse(const std::string& line) {
    if (line.rfind("left-mute ", 0) == 0) {
      addMute(line.substr(10));
      return true;
    }
    if (line.rfind("left-level ", 0) == 0) {
      const size_t a = 11;
      const size_t b = line.find(' ', a);
      if (b == std::string::npos) return true;
      const size_t c = line.find(' ', b + 1);
      if (c == std::string::npos) return true;
      const float previous = static_cast<float>(std::atof(line.substr(a, b - a).c_str()));
      const float set = static_cast<float>(std::atof(line.substr(b + 1, c - b - 1).c_str()));
      if (previous >= 0.0f && previous <= 1.0f && set >= 0.0f && set <= 1.0f) addLevel(line.substr(c + 1), previous, set);
      return true;
    }
    return false;
  }

 private:
  struct Entry {
    bool mute = false;
    bool level = false;
    float previous = 1.0f;
    float set = 1.0f;
    uint32_t pid = 0;  // the process bound to this leftover (0: none seen yet)
    std::set<std::string> done;  // its sessions already handled
  };
  std::map<std::string, Entry> entries_;
};

}  // namespace castcade_audio
