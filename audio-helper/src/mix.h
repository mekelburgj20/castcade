// castcade-audio's mixer (D2.8.4, 0.3.0): the table's side processes (PinUP Player, the B2S backglass server) mixed
// into the VPX tap's stream. Pure C++17, no Windows: tools/mix_test.cpp checks it in every build.
//
// The approach. The VPX tap is the clock: it alone decides when a 10 ms frame goes to stdout, exactly as before 0.3.0.
// Each side process has a capture of its own (its own thread, its own packet clock) that only appends what it reads
// to a small jitter buffer of its own. When the VPX tap has a 10 ms frame ready, mixFrame takes 10 ms from every side
// buffer that is primed, adds it to the frame and runs the sum through a soft limiter. A side buffer:
//
// - primes first: it adds nothing until it holds kSidePrimeSamples (20 ms), so the two packet clocks (each process
//   loopback client wakes on its own 10 ms period, at its own phase) never starve it frame by frame;
// - on an underrun gives what it has, pads the rest with silence and primes again (a process that stops sending, or a
//   stalled capture thread, costs a gap in its own sound and nothing in the table's);
// - never holds more than kSideMaxSamples (100 ms): past it, the oldest samples go and it keeps kSidePrimeSamples, so
//   the side sound can never drift behind the table by more than that. Every process-loopback client is fed by the same
//   audio engine clock, so this is a guard, not a steady state.
//
// A frame no side buffer added to is left exactly as the VPX tap read it (no limiter, not a bit changed), so with no
// PinUP or B2S running the output is byte for byte what 0.2.0 sent. When one did add, the limiter leaves every sample
// within the knee (|x| <= 0.9) as the plain sum and bends the rest smoothly toward 1.0, never past it, so the
// mix never clips hard however loud the sources are together.
#pragma once

#include <cmath>
#include <cstddef>
#include <deque>
#include <vector>

namespace castcade_audio {

// 48 kHz stereo interleaved: 960 frames, 20 ms.
constexpr size_t kSidePrimeSamples = 48000 / 50 * 2;
// 100 ms.
constexpr size_t kSideMaxSamples = 48000 / 10 * 2;
constexpr float kLimiterKnee = 0.9f;

// Soft limiter: identity for |x| <= knee; above it, knee + (1 - knee) * tanh((|x| - knee) / (1 - knee)), with the sign
// kept. Continuous with slope 1 at the knee, never past 1.0 (it reaches 1.0 only by float rounding, far past the
// knee). NaN passes through unchanged.
inline float softLimit(float x) {
  const float a = std::fabs(x);
  if (!(a > kLimiterKnee)) return x;
  const float span = 1.0f - kLimiterKnee;
  const float y = kLimiterKnee + span * std::tanh((a - kLimiterKnee) / span);
  return x < 0.0f ? -y : y;
}

// One side source's jitter buffer (not thread-safe: the caller locks).
class JitterBuffer {
 public:
  explicit JitterBuffer(size_t prime = kSidePrimeSamples, size_t max = kSideMaxSamples) : prime_(prime), max_(max < prime ? prime : max) {}

  // Appends samples read by the side capture. Over the cap, drops the oldest down to the prime level.
  void push(const float* samples, size_t count) {
    buf_.insert(buf_.end(), samples, samples + count);
    if (buf_.size() > max_) {
      const size_t drop = buf_.size() - prime_;
      buf_.erase(buf_.begin(), buf_.begin() + static_cast<std::ptrdiff_t>(drop));
      dropped_ += drop;
    }
  }

  // Adds `n` samples into `acc` if primed; true when it added anything (padding included). An underrun adds what is
  // there and primes again.
  bool addInto(float* acc, size_t n) {
    if (priming_) {
      if (buf_.size() < prime_) return false;
      priming_ = false;
    }
    const size_t take = buf_.size() < n ? buf_.size() : n;
    for (size_t i = 0; i < take; i++) acc[i] += buf_[i];
    buf_.erase(buf_.begin(), buf_.begin() + static_cast<std::ptrdiff_t>(take));
    if (take < n) {
      priming_ = true;
      underruns_++;
    }
    return true;
  }

  size_t size() const { return buf_.size(); }
  bool priming() const { return priming_; }
  size_t dropped() const { return dropped_; }
  size_t underruns() const { return underruns_; }

 private:
  size_t prime_;
  size_t max_;
  std::deque<float> buf_;
  bool priming_ = true;
  size_t dropped_ = 0;
  size_t underruns_ = 0;
};

// Mixes one frame of the VPX tap (`frame`, `n` interleaved samples, changed in place) with every side buffer. Returns
// false, and leaves `frame` untouched, when no buffer added anything; `scratch` is reused between calls.
inline bool mixFrame(float* frame, size_t n, const std::vector<JitterBuffer*>& sides, std::vector<float>& scratch) {
  if (sides.empty()) return false;
  scratch.assign(n, 0.0f);
  bool added = false;
  for (JitterBuffer* side : sides)
    if (side && side->addInto(scratch.data(), n)) added = true;
  if (!added) return false;
  for (size_t i = 0; i < n; i++) frame[i] = softLimit(frame[i] + scratch[i]);
  return true;
}

}  // namespace castcade_audio
