// mix_test: the checks of the side-process mixer (D2.8.4, castcade-audio 0.3.0) that need no audio device. A console
// program built with the helper and run by its build (CMakeLists.txt: a failed check fails the build, in CI too);
// never shipped. It checks src/mix.h: a frame no side buffer adds to stays bit for bit what the VPX tap read, the
// jitter buffer primes, pads an underrun and caps its depth, and the limiter never lets the sum past 1.0.
// What it cannot show: that process loopback of PinUpPlayer.exe delivers its sound (that is a rig test).
#include <cmath>
#include <cstdio>
#include <cstring>
#include <limits>
#include <vector>

#include "mix.h"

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

constexpr size_t kFrame = 960;  // 10 ms of 48 kHz stereo, as main.cpp's kFrameSamples

std::vector<float> ramp(size_t n, float scale) {
  std::vector<float> v(n);
  for (size_t i = 0; i < n; i++) v[i] = scale * std::sin(static_cast<float>(i) * 0.01f);
  return v;
}

bool sameBits(const std::vector<float>& a, const std::vector<float>& b) {
  return a.size() == b.size() && std::memcmp(a.data(), b.data(), a.size() * sizeof(float)) == 0;
}

// No side process: the frame is untouched, bit for bit, whatever it holds (over 1.0, NaN, negative zero).
void untouchedWithoutSides() {
  std::vector<float> frame = ramp(kFrame, 1.7f);
  frame[3] = std::numeric_limits<float>::quiet_NaN();
  frame[4] = -0.0f;
  frame[5] = 3.5f;
  const std::vector<float> before = frame;
  std::vector<float> scratch;
  CHECK(!mixFrame(frame.data(), kFrame, {}, scratch));
  CHECK(sameBits(frame, before));
  // A side buffer still priming (less than 20 ms in it) adds nothing either: the frame stays as the tap read it.
  JitterBuffer side;
  const std::vector<float> some = ramp(kSidePrimeSamples - 2, 0.5f);
  side.push(some.data(), some.size());
  CHECK(!mixFrame(frame.data(), kFrame, {&side}, scratch));
  CHECK(sameBits(frame, before));
  CHECK(side.size() == kSidePrimeSamples - 2);
}

// Primed, the side adds its samples in order, 10 ms a frame, and the sum within the knee is the plain sum.
void addsInOrder() {
  JitterBuffer side;
  std::vector<float> src(kSidePrimeSamples + kFrame);
  for (size_t i = 0; i < src.size(); i++) src[i] = static_cast<float>(i % 97) / 1000.0f;
  side.push(src.data(), src.size());
  std::vector<float> scratch;
  std::vector<float> frame(kFrame, 0.25f);
  CHECK(mixFrame(frame.data(), kFrame, {&side}, scratch));
  bool exact = true;
  for (size_t i = 0; i < kFrame; i++) exact = exact && frame[i] == 0.25f + src[i];
  CHECK(exact);
  CHECK(!side.priming());
  frame.assign(kFrame, 0.0f);
  CHECK(mixFrame(frame.data(), kFrame, {&side}, scratch));
  exact = true;
  for (size_t i = 0; i < kFrame; i++) exact = exact && frame[i] == src[kFrame + i];
  CHECK(exact);
  CHECK(side.size() == kSidePrimeSamples + kFrame - 2 * kFrame);
}

// An underrun adds what is there, pads with silence and primes again.
void underrunPrimesAgain() {
  JitterBuffer side;
  std::vector<float> src(kSidePrimeSamples, 0.1f);
  side.push(src.data(), src.size());
  std::vector<float> scratch;
  std::vector<float> frame(kFrame, 0.0f);
  CHECK(mixFrame(frame.data(), kFrame, {&side}, scratch));  // 960 of 1920
  frame.assign(kFrame, 0.0f);
  CHECK(mixFrame(frame.data(), kFrame, {&side}, scratch));  // the other 960: exactly enough, no underrun
  CHECK(side.underruns() == 0);
  CHECK(side.size() == 0);
  // Nothing left: the next frame is an underrun of the whole frame; it still counts as added (silence), primes again.
  frame.assign(kFrame, 0.3f);
  CHECK(mixFrame(frame.data(), kFrame, {&side}, scratch));
  CHECK(frame[0] == 0.3f && frame[kFrame - 1] == 0.3f);
  CHECK(side.underruns() == 1);
  CHECK(side.priming());
  // Half a frame arrives: still priming, the frame is untouched.
  std::vector<float> half(kFrame / 2, 0.2f);
  side.push(half.data(), half.size());
  const std::vector<float> before(kFrame, 0.3f);
  frame = before;
  CHECK(!mixFrame(frame.data(), kFrame, {&side}, scratch));
  CHECK(sameBits(frame, before));
  // Partial underrun once primed: the first part is added, the rest is the frame alone.
  std::vector<float> more(kSidePrimeSamples, 0.2f);
  side.push(more.data(), more.size());  // 480 + 1920 = 2400 samples
  frame.assign(kFrame, 0.0f);
  CHECK(mixFrame(frame.data(), kFrame, {&side}, scratch));
  frame.assign(kFrame, 0.0f);
  CHECK(mixFrame(frame.data(), kFrame, {&side}, scratch));
  frame.assign(kFrame, 0.0f);
  CHECK(mixFrame(frame.data(), kFrame, {&side}, scratch));  // 480 left of 960: underrun
  CHECK(std::fabs(frame[0] - 0.2f) < 1e-6f && std::fabs(frame[kFrame / 2 - 1] - 0.2f) < 1e-6f);
  CHECK(frame[kFrame / 2] == 0.0f && frame[kFrame - 1] == 0.0f);
  CHECK(side.underruns() == 2);
  CHECK(side.priming());
}

// A side that runs ahead never holds more than 100 ms: past it the oldest go, down to the prime level.
void capsDepth() {
  JitterBuffer side;
  std::vector<float> src(kSideMaxSamples, 0.0f);
  for (size_t i = 0; i < src.size(); i++) src[i] = static_cast<float>(i);
  side.push(src.data(), src.size());
  CHECK(side.size() == kSideMaxSamples);
  CHECK(side.dropped() == 0);
  const float next = 1.0f;
  side.push(&next, 1);
  CHECK(side.size() == kSidePrimeSamples);
  CHECK(side.dropped() == kSideMaxSamples + 1 - kSidePrimeSamples);
  // The newest samples are kept (read raw through addInto: the values are sample indices, far past the limiter).
  std::vector<float> acc(kSidePrimeSamples, 0.0f);
  CHECK(side.addInto(acc.data(), acc.size()));
  CHECK(acc[0] == static_cast<float>(kSideMaxSamples - kSidePrimeSamples + 1));
  CHECK(acc[kSidePrimeSamples - 1] == 1.0f);
}

// Two sides at once are summed; the limiter keeps every sum within 1.0 and leaves the knee and below alone.
void limits() {
  CHECK(softLimit(0.0f) == 0.0f);
  CHECK(softLimit(0.5f) == 0.5f);
  CHECK(softLimit(-0.9f) == -0.9f);
  CHECK(softLimit(0.95f) > 0.9f && softLimit(0.95f) < 0.95f);
  CHECK(softLimit(-0.95f) == -softLimit(0.95f));
  CHECK(softLimit(3.0f) <= 1.0f && softLimit(3.0f) > 0.99f);
  CHECK(softLimit(1.2f) < 1.0f);
  CHECK(softLimit(1e30f) <= 1.0f);
  CHECK(std::isnan(softLimit(std::numeric_limits<float>::quiet_NaN())));
  bool monotone = true;
  float last = -2.0f;
  for (int i = -4000; i <= 4000; i++) {
    const float y = softLimit(static_cast<float>(i) / 1000.0f);
    monotone = monotone && y >= last;
    last = y;
  }
  CHECK(monotone);

  JitterBuffer a;
  JitterBuffer b;
  std::vector<float> loud(kSidePrimeSamples, 0.8f);
  a.push(loud.data(), loud.size());
  b.push(loud.data(), loud.size());
  std::vector<float> scratch;
  std::vector<float> frame(kFrame, 0.8f);
  CHECK(mixFrame(frame.data(), kFrame, {&a, &b}, scratch));
  bool below = true;
  for (float v : frame) below = below && v <= 1.0f && v > 0.9f;
  CHECK(below);
  // One side primed, the other not: only the primed one adds.
  JitterBuffer c;
  std::vector<float> few(10, 0.5f);
  c.push(few.data(), few.size());
  frame.assign(kFrame, 0.1f);
  CHECK(mixFrame(frame.data(), kFrame, {&a, &c}, scratch));
  CHECK(std::fabs(frame[0] - 0.9f) < 1e-6f);
  CHECK(c.size() == 10);
}

}  // namespace

int main() {
  untouchedWithoutSides();
  addsInOrder();
  underrunPrimesAgain();
  capsDepth();
  limits();
  std::printf("mix_test: %d checks, %d failed\n", g_checked, g_failed);
  return g_failed == 0 ? 0 : 1;
}
