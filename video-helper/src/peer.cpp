#include "peer.h"

#include <winsock2.h>
#include <windows.h>
#include <mmsystem.h>

#include <algorithm>
#include <map>

#include "api/audio/audio_device.h"
#include "api/audio/create_audio_device_module.h"
#include "api/audio_codecs/builtin_audio_decoder_factory.h"
#include "api/audio_codecs/builtin_audio_encoder_factory.h"
#include "api/candidate.h"
#include "api/create_modular_peer_connection_factory.h"
#include "api/enable_media.h"
#include "api/environment/environment_factory.h"
#include "api/field_trials_view.h"
#include "api/jsep.h"
#include "api/make_ref_counted.h"
#include "api/media_stream_interface.h"
#include "api/media_types.h"
#include "api/rtp_parameters.h"
#include "api/rtp_transceiver_interface.h"
#include "api/set_local_description_observer_interface.h"
#include "api/set_remote_description_observer_interface.h"
#include "api/stats/rtc_stats_collector_callback.h"
#include "api/stats/rtc_stats_report.h"
#include "api/stats/rtcstats_objects.h"
#include "api/units/time_delta.h"
#include "api/video/i420_buffer.h"
#include "api/video/video_frame.h"
#include "api/video/video_sink_interface.h"
#include "media/base/adapted_video_track_source.h"
#include "media/base/video_broadcaster.h"
#include "p2p/base/port.h"
#include "pc/video_track_source.h"
#include "rtc_base/logging.h"
#include "rtc_base/ssl_adapter.h"
#include "rtc_base/time_utils.h"

#include "network_filter.h"
#include "sdp.h"
#include "util.h"

namespace {

// "Key/Value/Key2/Value2/" as a FieldTrialsView (webrtc::FieldTrials itself is not in the LiveKit archive).
class FieldTrials final : public webrtc::FieldTrialsView {
 public:
  explicit FieldTrials(const std::string& s) {
    size_t pos = 0;
    while (pos < s.size()) {
      size_t a = s.find('/', pos);
      if (a == std::string::npos) break;
      size_t b = s.find('/', a + 1);
      if (b == std::string::npos) break;
      map_[s.substr(pos, a - pos)] = s.substr(a + 1, b - a - 1);
      pos = b + 1;
    }
  }
  std::string Lookup(absl::string_view key) const override {
    auto it = map_.find(std::string(key));
    return it == map_.end() ? std::string() : it->second;
  }
  std::unique_ptr<webrtc::FieldTrialsView> CreateCopy() const override { return std::make_unique<FieldTrials>(*this); }

 private:
  std::map<std::string, std::string> map_;
};

// libwebrtc's own log, warnings and errors only, through our stderr line (its LS_INFO stream ignores LogToDebug in
// this build; a sink is the way to filter it).
class StderrLogSink final : public webrtc::LogSink {
 public:
  void OnLogMessage(const std::string& message) override {
    // Known chatter that says nothing about this match: DSCP on Windows sockets, pings between address families
    // or adapters that cannot reach each other (every ICE run has some; FD_CONNECT_BIT 10051 / 10049 is the same
    // thing seen from the socket server), the dummy audio device.
    static const char* const kNoise[] = {"OPT_DSCP", "Failed to send STUN ping", "UDP send of", "Unable to set playout device",
                                         "aecdump", "Transmitting payload type without picture ID",
                                         "Discarding candidate because port is already done gathering", "FD_CONNECT_BIT"};
    for (const char* n : kNoise)
      if (message.find(n) != std::string::npos) return;
    std::string m = message;
    while (!m.empty() && (m.back() == '\n' || m.back() == '\r')) m.pop_back();
    LogLine("webrtc: %s", m.c_str());
  }
};
StderrLogSink* g_log_sink = nullptr;

// The frames the senders push: a VideoTrackSource fed from the source thread.
class PushSource : public webrtc::VideoTrackSource {
 public:
  PushSource() : webrtc::VideoTrackSource(/*remote=*/false) {}
  void Push(const webrtc::VideoFrame& f) { broadcaster_.OnFrame(f); }

 protected:
  webrtc::VideoSourceInterface<webrtc::VideoFrame>* source() override { return &broadcaster_; }

 private:
  webrtc::VideoBroadcaster broadcaster_;
};

// I11.5.2 / I11.5.2.5: the frames of an extra track (backglass, DMD). An adapted source, unlike the main one: an
// extra sender's degradation is `balanced`, and
// libwebrtc asks its source (through the sinks' wants) for a smaller picture or fewer frames when the link is short.
// The main track's source stays the plain broadcaster above (its degradation is DISABLED: the ladder is ours).
class ExtraPushSource : public webrtc::AdaptedVideoTrackSource {
 public:
  ExtraPushSource() : webrtc::AdaptedVideoTrackSource(/*required_alignment=*/2) {}
  void Push(const webrtc::scoped_refptr<webrtc::NV12Buffer>& nv12, int64_t time_us) {
    int out_w, out_h, crop_w, crop_h, crop_x, crop_y;
    if (!AdaptFrame(nv12->width(), nv12->height(), time_us, &out_w, &out_h, &crop_w, &crop_h, &crop_x, &crop_y)) return;
    webrtc::scoped_refptr<webrtc::NV12Buffer> buf = nv12;
    if (out_w != nv12->width() || out_h != nv12->height() || crop_x || crop_y) {
      buf = webrtc::NV12Buffer::Create(out_w, out_h);
      buf->CropAndScaleFrom(*nv12, crop_x, crop_y, crop_w, crop_h);
    }
    OnFrame(webrtc::VideoFrame::Builder().set_video_frame_buffer(buf).set_timestamp_us(time_us).build());
  }
  SourceState state() const override { return kLive; }
  bool remote() const override { return false; }
  bool is_screencast() const override { return false; }  // PuP packs are video: smoothness before detail
  std::optional<bool> needs_denoising() const override { return false; }
};

const char* IceName(webrtc::PeerConnectionInterface::IceConnectionState s) {
  using S = webrtc::PeerConnectionInterface;
  switch (s) {
    case S::kIceConnectionNew: return "new";
    case S::kIceConnectionChecking: return "checking";
    case S::kIceConnectionConnected: return "connected";
    case S::kIceConnectionCompleted: return "completed";
    case S::kIceConnectionFailed: return "failed";
    case S::kIceConnectionDisconnected: return "disconnected";
    case S::kIceConnectionClosed: return "closed";
    default: return "?";
  }
}

Json CandidateJson(const webrtc::Candidate& c) {
  Json j = Json::Object();
  j.Set("type", Json::String(std::string(webrtc::IceCandidateTypeToString(c.type()))));
  j.Set("protocol", Json::String(c.protocol()));
  if (!c.relay_protocol().empty()) j.Set("relay_protocol", Json::String(c.relay_protocol()));
  j.Set("address", Json::String(c.address().ToString()));
  return j;
}

// Observers: ref-counted by libwebrtc, each holding a weak Peer so a late callback after Close() does nothing.
class CreateSdpObserver : public webrtc::CreateSessionDescriptionObserver {
 public:
  CreateSdpObserver(std::weak_ptr<Peer> p, std::function<void(std::unique_ptr<webrtc::SessionDescriptionInterface>, std::string)> cb)
      : peer_(std::move(p)), cb_(std::move(cb)) {}
  void OnSuccess(webrtc::SessionDescriptionInterface* desc) override {
    std::unique_ptr<webrtc::SessionDescriptionInterface> d(desc);
    if (peer_.lock()) cb_(std::move(d), "");
  }
  void OnFailure(webrtc::RTCError error) override {
    if (peer_.lock()) cb_(nullptr, error.message());
  }

 private:
  std::weak_ptr<Peer> peer_;
  std::function<void(std::unique_ptr<webrtc::SessionDescriptionInterface>, std::string)> cb_;
};

class SetLocalObserver : public webrtc::SetLocalDescriptionObserverInterface {
 public:
  SetLocalObserver(std::weak_ptr<Peer> p, std::function<void(std::string)> cb) : peer_(std::move(p)), cb_(std::move(cb)) {}
  void OnSetLocalDescriptionComplete(webrtc::RTCError error) override {
    if (peer_.lock()) cb_(error.ok() ? "" : error.message());
  }

 private:
  std::weak_ptr<Peer> peer_;
  std::function<void(std::string)> cb_;
};

class SetRemoteObserver : public webrtc::SetRemoteDescriptionObserverInterface {
 public:
  SetRemoteObserver(std::weak_ptr<Peer> p, std::function<void(std::string)> cb) : peer_(std::move(p)), cb_(std::move(cb)) {}
  void OnSetRemoteDescriptionComplete(webrtc::RTCError error) override {
    if (peer_.lock()) cb_(error.ok() ? "" : error.message());
  }

 private:
  std::weak_ptr<Peer> peer_;
  std::function<void(std::string)> cb_;
};

class StatsObserver : public webrtc::RTCStatsCollectorCallback {
 public:
  // mids: each extra m-line's mid ("" = none negotiated); their streams fill `s.extra[t]`, every other video stream
  // the main fields (before 0.3.0 the last video entry won: with several video m-lines that could have been any).
  StatsObserver(std::weak_ptr<Peer> p, std::vector<std::string> mids, std::function<void(const StatsSnapshot&)> cb)
      : peer_(std::move(p)), mids_(std::move(mids)), cb_(std::move(cb)) {}
  void OnStatsDelivered(const webrtc::scoped_refptr<const webrtc::RTCStatsReport>& report) override {
    if (!peer_.lock()) return;
    StatsSnapshot s;
    s.valid = true;
    // The extra track index of a stream's mid, or -1 (the main track).
    auto extra_of = [&](const std::optional<std::string>& mid) -> int {
      if (!mid) return -1;
      for (int t = 0; t < static_cast<int>(mids_.size()); t++)
        if (!mids_[t].empty() && *mid == mids_[t]) return t;
      return -1;
    };
    auto codec_of = [&](const std::optional<std::string>& codec_id) -> std::string {
      if (!codec_id) return "";
      const auto* c = report->GetAs<webrtc::RTCCodecStats>(*codec_id);
      if (!c || !c->mime_type) return "";
      const std::string& m = *c->mime_type;
      const size_t slash = m.find('/');
      return slash == std::string::npos ? m : m.substr(slash + 1);
    };
    std::string main_out_id;
    for (const auto* o : report->GetStatsOfType<webrtc::RTCOutboundRtpStreamStats>()) {
      if (o->kind.value_or("") != "video") continue;
      if (const int t = extra_of(o->mid); t >= 0) {
        StatsSnapshot::Extra& x = s.extra[t];
        x.out = true;
        x.bytes_sent = o->bytes_sent.value_or(0);
        x.header_bytes_sent = o->header_bytes_sent.value_or(0);
        x.frames_sent = o->frames_sent.value_or(0);
        x.frames_encoded = o->frames_encoded.value_or(0);
        x.total_encode_time_s = o->total_encode_time.value_or(0);
        x.out_width = o->frame_width.value_or(0);
        x.out_height = o->frame_height.value_or(0);
        x.out_codec = codec_of(o->codec_id);
        continue;
      }
      main_out_id = o->id();
      s.bytes_sent = o->bytes_sent.value_or(0);
      s.header_bytes_sent = o->header_bytes_sent.value_or(0);
      s.frames_sent = o->frames_sent.value_or(0);
      s.frames_encoded = o->frames_encoded.value_or(0);
      s.out_width = o->frame_width.value_or(0);
      s.out_height = o->frame_height.value_or(0);
      s.total_encode_time_s = o->total_encode_time.value_or(0);
      s.target_bitrate_bps = o->target_bitrate.value_or(0);
      s.encoder_implementation = o->encoder_implementation.value_or("");
      s.quality_limitation_reason = o->quality_limitation_reason.value_or("");
    }
    for (const auto* r : report->GetStatsOfType<webrtc::RTCRemoteInboundRtpStreamStats>()) {
      if (r->kind.value_or("") != "video") continue;
      if (!main_out_id.empty() && r->local_id && *r->local_id != main_out_id) continue;  // an extra stream's report
      s.rtt_s = r->round_trip_time;
      s.fraction_lost = r->fraction_lost;
    }
    uint64_t best = 0;
    bool have = false;
    for (const auto* p : report->GetStatsOfType<webrtc::RTCIceCandidatePairStats>()) {
      const bool nominated = p->nominated.value_or(false);
      const uint64_t b = p->bytes_sent.value_or(0) + p->bytes_received.value_or(0);
      if (!have || (nominated && b >= best)) {
        have = true;
        best = b;
        s.available_outgoing_bitrate_bps = p->available_outgoing_bitrate;
      }
    }
    for (const auto* i : report->GetStatsOfType<webrtc::RTCInboundRtpStreamStats>()) {
      if (i->kind.value_or("") != "video") continue;
      if (const int t = extra_of(i->mid); t >= 0) {
        StatsSnapshot::Extra& x = s.extra[t];
        x.in = true;
        x.bytes_received = i->bytes_received.value_or(0);
        x.header_bytes_received = i->header_bytes_received.value_or(0);
        x.frames_decoded = i->frames_decoded.value_or(0);
        x.total_decode_time_s = i->total_decode_time.value_or(0);
        x.in_width = i->frame_width.value_or(0);
        x.in_height = i->frame_height.value_or(0);
        x.in_codec = codec_of(i->codec_id);
        continue;
      }
      s.bytes_received = i->bytes_received.value_or(0);
      s.header_bytes_received = i->header_bytes_received.value_or(0);
      s.frames_decoded = i->frames_decoded.value_or(0);
      s.frames_received = i->frames_received.value_or(0);
      s.in_width = i->frame_width.value_or(0);
      s.in_height = i->frame_height.value_or(0);
      s.freeze_count = i->freeze_count.value_or(0);
      s.in_packets_lost = i->packets_lost.value_or(0);
      s.in_packets_received = i->packets_received.value_or(0);
      s.total_decode_time_s = i->total_decode_time.value_or(0);
      s.total_freezes_duration_s = i->total_freezes_duration.value_or(0);
      s.jitter_buffer_delay_s = i->jitter_buffer_delay.value_or(0);
      s.jitter_buffer_emitted_count = i->jitter_buffer_emitted_count.value_or(0);
      s.decoder_implementation = i->decoder_implementation.value_or("");
    }
    cb_(s);
  }

 private:
  std::weak_ptr<Peer> peer_;
  std::vector<std::string> mids_;
  std::function<void(const StatsSnapshot&)> cb_;
};

}  // namespace

// I11.5.2 / I11.5.2.5: an extra receiver track's decoded VP8 frames (libwebrtc's own decoder hands them back as I420)
// into the session's sink of that track. Called on that peer's decoding thread; the sink locks.
class ExtraReceiveSink final : public webrtc::VideoSinkInterface<webrtc::VideoFrame> {
 public:
  explicit ExtraReceiveSink(DecodedSink* sink) : sink_(sink) {}
  void OnFrame(const webrtc::VideoFrame& frame) override {
    if (!sink_) return;
    const webrtc::scoped_refptr<webrtc::I420BufferInterface> i420 = frame.video_frame_buffer()->ToI420();
    if (!i420) return;
    DecodedPicture p;
    p.width = i420->width();
    p.height = i420->height();
    p.nv12 = false;
    p.y = i420->DataY();
    p.uv = i420->DataU();
    p.v = i420->DataV();
    p.stride_y = i420->StrideY();
    p.stride_uv = i420->StrideU();
    p.stride_v = i420->StrideV();
    sink_->OnDecoded(p, 0);
  }

 private:
  DecodedSink* sink_;
};

// ---------------------------------------------------------------- PeerFactory

bool PeerFactory::Init(const CodecOptions& codecs, bool allow_loopback, std::string* error) {
  WSADATA wsa;
  WSAStartup(MAKEWORD(2, 2), &wsa);
  timeBeginPeriod(1);
  if (!g_log_sink) {
    webrtc::LogMessage::LogToDebug(webrtc::LS_NONE);
    webrtc::LogMessage::SetLogToStderr(false);
    g_log_sink = new StderrLogSink();
    webrtc::LogMessage::AddLogToStream(g_log_sink, webrtc::LS_WARNING);
  }
  webrtc::InitializeSSL();
  ssl_ = true;

  net_ = webrtc::Thread::CreateWithSocketServer();
  net_->SetName("video-net", nullptr);
  net_->Start();
  worker_ = webrtc::Thread::Create();
  worker_->SetName("video-worker", nullptr);
  worker_->Start();
  sig_ = webrtc::Thread::Create();
  sig_->SetName("video-signaling", nullptr);
  sig_->Start();

  // The receiver renders as soon as a frame is complete (no playout delay added by the jitter buffer's target).
  env_ = webrtc::CreateEnvironment(std::make_unique<FieldTrials>("WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:0/"));

  codecs_ = codecs;
  allow_loopback_ = allow_loopback;
  // Test runs on a developer's rig: the loopback adapter alone (network_filter.h LoopbackOnly). Never set by the
  // companion; a match without it gathers on the real adapters as before.
  char env[8] = {0};
  loopback_only_ = GetEnvironmentVariableA("CASTCADE_VIDEO_LOOPBACK_ONLY", env, sizeof env) > 0 && env[0] == '1';
  if (loopback_only_) LogLine("CASTCADE_VIDEO_LOOPBACK_ONLY=1: ICE gathers on the loopback adapter only (a test run)");
  factory_ = CreateFactory(nullptr, "", error);
  if (!factory_) return false;
  source_ = webrtc::make_ref_counted<PushSource>();
  static_cast<PushSource*>(source_.get())->SetState(webrtc::MediaSourceInterface::kLive);
  for (auto& x : extra_source_) x = webrtc::make_ref_counted<ExtraPushSource>();
  return true;
}

webrtc::scoped_refptr<webrtc::PeerConnectionFactoryInterface> PeerFactory::CreateFactory(std::shared_ptr<RungTarget> target, const std::string& peer_tag, std::string* error) {
  CodecOptions codecs = codecs_;
  codecs.target = std::move(target);
  webrtc::PeerConnectionFactoryDependencies deps;
  deps.network_thread = net_.get();
  deps.worker_thread = worker_.get();
  deps.signaling_thread = sig_.get();
  deps.socket_factory = net_->socketserver();
  deps.env = env_;
  // D10.3.5: the adapter filter (network_filter.h) in place of the default network manager; the factory's connection
  // context owns it and uses it on the network thread. The self tests keep the loopback adapter.
  if (!peer_tag.empty())
    deps.network_manager = std::make_unique<FilteredNetworkManager>(*env_, net_->socketserver(), peer_tag, allow_loopback_, loopback_only_);
  deps.adm = worker_->BlockingCall([&] {
    return webrtc::CreateAudioDeviceModule(*env_, webrtc::AudioDeviceModule::kDummyAudio, false);
  });
  deps.audio_encoder_factory = webrtc::CreateBuiltinAudioEncoderFactory();
  deps.audio_decoder_factory = webrtc::CreateBuiltinAudioDecoderFactory();
  deps.video_encoder_factory = CreateEncoderFactory(codecs);
  deps.video_decoder_factory = CreateDecoderFactory(codecs);
  webrtc::EnableMedia(deps);
  auto factory = webrtc::CreateModularPeerConnectionFactory(std::move(deps));
  if (!factory) {
    if (error) *error = "CreateModularPeerConnectionFactory returned null";
    return nullptr;
  }
  if (allow_loopback_ || loopback_only_) {
    webrtc::PeerConnectionFactoryInterface::Options opts;
    opts.network_ignore_mask = 0;
    factory->SetOptions(opts);
  }
  return factory;
}

webrtc::scoped_refptr<webrtc::VideoTrackSourceInterface> PeerFactory::source() { return source_; }

void PeerFactory::PushFrame(const webrtc::scoped_refptr<webrtc::NV12Buffer>& nv12) {
  if (!source_) return;
  webrtc::VideoFrame frame = webrtc::VideoFrame::Builder().set_video_frame_buffer(nv12).set_timestamp_us(webrtc::TimeMicros()).build();
  static_cast<PushSource*>(source_.get())->Push(frame);
}

webrtc::scoped_refptr<webrtc::VideoTrackSourceInterface> PeerFactory::extra_source(int t) { return extra_source_[t]; }

void PeerFactory::PushExtraFrame(int t, const webrtc::scoped_refptr<webrtc::NV12Buffer>& nv12) {
  if (!extra_source_[t]) return;
  static_cast<ExtraPushSource*>(extra_source_[t].get())->Push(nv12, webrtc::TimeMicros());
}

void PeerFactory::Shutdown() {
  source_ = nullptr;
  for (auto& x : extra_source_) x = nullptr;
  factory_ = nullptr;
  sig_.reset();
  worker_.reset();
  net_.reset();
  if (ssl_) {
    webrtc::CleanupSSL();
    ssl_ = false;
    timeEndPeriod(1);
  }
}

// ---------------------------------------------------------------- Peer

Peer::Peer(PeerFactory& pf, std::string id, bool initiator, std::vector<IceServerSpec> servers, PeerLimits limits, PeerEvents events)
    : pf_(pf), id_(std::move(id)), initiator_(initiator), servers_(std::move(servers)), limits_(limits), ev_(std::move(events)),
      target_(std::make_shared<RungTarget>()) {}

Peer::~Peer() { Close(); }

bool Peer::Start(std::string* error) {
  pcf_ = pf_.CreateFactory(target_, id_, error);
  if (!pcf_) return false;
  webrtc::PeerConnectionInterface::RTCConfiguration config;
  config.sdp_semantics = webrtc::SdpSemantics::kUnifiedPlan;
  config.bundle_policy = webrtc::PeerConnectionInterface::kBundlePolicyMaxBundle;
  config.rtcp_mux_policy = webrtc::PeerConnectionInterface::kRtcpMuxPolicyRequire;
  // D10.3.5: candidates keep coming after an ICE restart and when an adapter changes (the receiving timeout and the
  // backup-pair ping interval stay libwebrtc's own: failure detection is not shortened).
  config.continual_gathering_policy = webrtc::PeerConnectionInterface::GATHER_CONTINUALLY;
  for (const auto& s : servers_) {
    webrtc::PeerConnectionInterface::IceServer is;
    is.urls = s.urls;
    is.username = s.username;
    is.password = s.credential;
    config.servers.push_back(is);
  }
  webrtc::PeerConnectionDependencies pc_deps(this);
  auto result = pcf_->CreatePeerConnectionOrError(config, std::move(pc_deps));
  if (!result.ok()) {
    *error = std::string("CreatePeerConnection: ") + result.error().message();
    return false;
  }
  pc_ = result.MoveValue();

  auto track = pcf_->CreateVideoTrack(pf_.source(), "castcade-video-" + id_);
  webrtc::RtpEncodingParameters enc;
  enc.max_bitrate_bps = limits_.max_kbps * 1000;
  enc.min_bitrate_bps = limits_.min_kbps * 1000;
  enc.max_framerate = limits_.max_fps;
  enc.active = false;  // `send on` activates it
  webrtc::scoped_refptr<webrtc::RtpTransceiverInterface> transceiver;
  if (initiator_) {
    webrtc::RtpTransceiverInit init;
    init.direction = webrtc::RtpTransceiverDirection::kSendRecv;
    init.stream_ids = {"castcade"};
    init.send_encodings.push_back(enc);
    auto r = pc_->AddTransceiver(track, init);
    if (!r.ok()) {
      *error = std::string("AddTransceiver: ") + r.error().message();
      return false;
    }
    transceiver = r.value();
    sender_ = transceiver->sender();
  } else {
    // D10.3.9: the answerer adds its track with AddTrack. Applying the initiator's offer pairs its video m-section
    // only with a transceiver made by AddTrack (JSEP 5.10); one made by AddTransceiver stays unpaired, and since the
    // answerer never offers, its sender was never negotiated: the host got no picture from any client.
    auto r = pc_->AddTrack(track, {"castcade"}, {enc});
    if (!r.ok()) {
      *error = std::string("AddTrack: ") + r.error().message();
      return false;
    }
    sender_ = r.value();
    for (const auto& t : pc_->GetTransceivers())
      if (t->sender() == sender_) transceiver = t;
    if (!transceiver) {
      *error = "AddTrack: no transceiver for the sender";
      return false;
    }
  }
  // H264 only (plus RTX for retransmission); the factories offer nothing else anyway.
  auto caps = pcf_->GetRtpSenderCapabilities(webrtc::MediaType::VIDEO);
  std::vector<webrtc::RtpCodecCapability> prefs;
  for (const auto& c : caps.codecs)
    if (c.name == "H264" || c.name == "rtx") prefs.push_back(c);
  if (!prefs.empty()) {
    auto e = transceiver->SetCodecPreferences(prefs);
    if (!e.ok()) LogLine("peer %s: SetCodecPreferences: %s", id_.c_str(), e.message());
  }
  webrtc::RtpParameters params = sender_->GetParameters();
  params.degradation_preference = webrtc::DegradationPreference::DISABLED;  // the ladder is ours (D10.5)
  auto e = sender_->SetParameters(params);
  if (!e.ok()) LogLine("peer %s: SetParameters: %s", id_.c_str(), e.message());

  // I11.5.2 / I11.5.2.5: the backglass track, then the DMD track, after the main one (the initiator's first offer
  // carries the three m-lines; the answerer's AddTrack transceivers pair with the offer's video m-lines in the order
  // they were made). A failure here costs the extra pictures only, never the main video; after one, no later extra is
  // added (an answerer's later track would pair with the failed one's m-line).
  for (int t = 0; t < kExtraTracks; t++) {
    std::string xerr;
    if (!AddExtraTrack(t, &xerr)) {
      LogLine("peer %s: no %s track%s: %s", id_.c_str(), kExtraSpec[t].label, t + 1 < kExtraTracks ? " (nor the later ones)" : "", xerr.c_str());
      break;
    }
  }

  // D10.5: the feedback channel, made by the initiator (the other side gets OnDataChannel); unordered and without
  // retransmission: a stale report is worth nothing.
  if (initiator_) {
    webrtc::DataChannelInit init;
    init.ordered = false;
    init.maxRetransmits = 0;
    auto dc = pc_->CreateDataChannelOrError("castcade-feedback", &init);
    if (dc.ok()) AdoptChannel(dc.MoveValue());
    else LogLine("peer %s: CreateDataChannel: %s", id_.c_str(), dc.error().message());
  }

  LogLine("peer %s: created (%s, %zu ice servers)", id_.c_str(), initiator_ ? "initiator" : "answerer", servers_.size());
  // The first offer is explicit (AddTransceiver and CreateDataChannel above already asked for negotiation, before
  // the codec preferences and parameters were set); from here on OnRenegotiationNeeded drives the initiator.
  std::weak_ptr<Peer> weak = weak_from_this();
  pf_.signaling_thread()->PostTask([weak] {
    if (auto self = weak.lock()) self->started_ = true;
  });
  if (initiator_) CreateLocal(true);
  ScheduleWatch();
  return true;
}

// ---- D10.3.5: renegotiation (the initiator offers again) and the ICE restart watchdog, all on the signaling thread

void Peer::OnRenegotiationNeeded() {
  if (!initiator_ || !started_ || closed_) return;
  // Not re-entrantly: this fires from inside RestartIce() / the description setters.
  std::weak_ptr<Peer> weak = weak_from_this();
  pf_.signaling_thread()->PostTask([weak] {
    if (auto self = weak.lock()) self->OfferWhenStable();
  });
}

void Peer::OnSignalingChange(webrtc::PeerConnectionInterface::SignalingState state) {
  if (state != webrtc::PeerConnectionInterface::kStable || !offer_pending_ || closed_) return;
  std::weak_ptr<Peer> weak = weak_from_this();
  pf_.signaling_thread()->PostTask([weak] {
    if (auto self = weak.lock()) self->OfferWhenStable();
  });
}

void Peer::OfferWhenStable() {
  if (!initiator_ || closed_ || !pc_) return;
  if (making_offer_ || pc_->signaling_state() != webrtc::PeerConnectionInterface::kStable) {
    if (!offer_pending_) LogLine("peer %s: renegotiation queued (signaling not stable)", id_.c_str());
    offer_pending_ = true;
    return;
  }
  offer_pending_ = false;
  offer_due_ = false;
  LogLine("peer %s: renegotiation: offering", id_.c_str());
  CreateLocal(true);
}

void Peer::ScheduleWatch() {
  std::weak_ptr<Peer> weak = weak_from_this();
  pf_.signaling_thread()->PostDelayedTask(
      [weak] {
        if (auto self = weak.lock()) self->WatchTick();
      },
      webrtc::TimeDelta::Millis(kIceWatchTickMs));
}

void Peer::WatchTick() {
  if (closed_ || !pc_) return;
  using S = webrtc::PeerConnectionInterface;
  const S::IceConnectionState st = pc_->standardized_ice_connection_state();
  const int64_t now = NowUs();
  if (st == S::kIceConnectionConnected || st == S::kIceConnectionCompleted) {
    // The state change handler logged and reset the spell; nothing to do until it is stuck again.
    watch_ = IceWatch{};
    restarts_ = 0;
  } else if (st != S::kIceConnectionClosed) {
    bool remote_set;
    {
      std::lock_guard<std::mutex> l(mu_);
      remote_set = remote_set_;
    }
    // Stuck: checking / disconnected / failed, or still `new` once both descriptions are in (no candidate pair could
    // be formed: nothing of the other side reached us).
    const bool stuck = st == S::kIceConnectionChecking || st == S::kIceConnectionDisconnected || st == S::kIceConnectionFailed ||
                       (st == S::kIceConnectionNew && remote_set && pc_->signaling_state() == S::kStable);
    if (stuck) {
      if (!watch_.since_us) watch_.since_us = now;
      const int stuck_s = static_cast<int>((now - watch_.since_us) / 1000000);
      const int64_t elapsed_ms = (now - std::max(watch_.since_us, watch_.last_restart_us)) / 1000;
      if (!watch_.gave_up && initiator_) {
        if (watch_.restarts < kIceRestartMax) {
          // A connection libwebrtc already gave up on (failed) restarts at once the first time; the backoff holds after.
          const int delay = (st == S::kIceConnectionFailed && watch_.restarts == 0) ? 0 : kIceRestartBackoffMs[watch_.restarts];
          if (elapsed_ms >= delay) {
            watch_.restarts++;
            restarts_ = watch_.restarts;
            watch_.last_restart_us = now;
            LogLine("peer %s: ICE restart %d of %d (%s for %d s)", id_.c_str(), watch_.restarts, kIceRestartMax, IceName(st), stuck_s);
            offer_due_ = true;
            pc_->RestartIce();
            // libwebrtc asks for negotiation from inside RestartIce() (OnRenegotiationNeeded, posted above). Should
            // no offer follow within a tick, the next tick offers anyway: CreateOffer after RestartIce() carries the
            // new credentials.
          } else if (offer_due_ && !making_offer_ && !offer_pending_) {
            LogLine("peer %s: no offer followed the ICE restart: offering", id_.c_str());
            OfferWhenStable();
          }
        } else if (elapsed_ms >= kIceRestartBackoffMs[kIceRestartMax - 1]) {
          watch_.gave_up = true;
          LogLine("peer %s: no path after %d ICE restarts (%s for %d s): restarts exhausted", id_.c_str(), watch_.restarts, IceName(st), stuck_s);
          EmitIce("failed", pair(), watch_.restarts, true);
        }
      } else if (!watch_.gave_up && !initiator_ && now - watch_.since_us >= static_cast<int64_t>(kIceAnswererGiveUpMs) * 1000) {
        watch_.gave_up = true;
        LogLine("peer %s: no path after %d s (%s; the initiator's restarts are over): restarts exhausted", id_.c_str(), stuck_s, IceName(st));
        EmitIce("failed", pair(), watch_.restarts, true);
      }
    }
  }
  ScheduleWatch();
}

void Peer::EmitIce(const std::string& state, const Json& pair, int restarts, bool exhausted) {
  Json extra;
  if (restarts > 0 || exhausted) {
    extra = Json::Object();
    if (restarts > 0) extra.Set("restarts", Json::Int(restarts));
    if (exhausted) extra.Set("restarts_exhausted", Json::Bool(true));
  }
  ev_.on_ice(id_, state, pair, extra);
}

int Peer::restarts() { return restarts_; }

void Peer::AdoptChannel(webrtc::scoped_refptr<webrtc::DataChannelInterface> channel) {
  if (dc_) dc_->UnregisterObserver();
  dc_ = std::move(channel);
  dc_->RegisterObserver(this);
  OnStateChange();
}

void Peer::OnDataChannel(webrtc::scoped_refptr<webrtc::DataChannelInterface> channel) {
  if (channel->label() != "castcade-feedback") {
    LogLine("peer %s: ignoring data channel %s", id_.c_str(), channel->label().c_str());
    return;
  }
  AdoptChannel(std::move(channel));
}

void Peer::OnStateChange() {
  if (!dc_) return;
  const bool open = dc_->state() == webrtc::DataChannelInterface::kOpen;
  bool changed;
  {
    std::lock_guard<std::mutex> l(mu_);
    changed = open != dc_open_;
    dc_open_ = open;
  }
  if (changed) LogLine("peer %s: feedback channel %s", id_.c_str(), open ? "open" : "closed");
}

void Peer::OnMessage(const webrtc::DataBuffer& buffer) {
  if (buffer.binary) return;
  std::string err;
  const Json j = Json::Parse(std::string(buffer.data.data<char>(), buffer.data.size()), &err);
  if (!j.is_object()) return;
  std::lock_guard<std::mutex> l(mu_);
  feedback_.at_us = NowUs();
  const Json* d = j.Get("decode_fps");
  feedback_.decode_fps = d && d->is_number() ? std::optional<double>(d->as_number()) : std::nullopt;
  const Json* f = j.Get("freeze_ms");
  feedback_.freeze_ms = f && f->is_number() ? std::optional<double>(f->as_number()) : std::nullopt;
  const Json* pr = j.Get("presented_fps");
  feedback_.presented_fps = pr && pr->is_number() ? std::optional<double>(pr->as_number()) : std::nullopt;
}

PeerFeedback Peer::feedback() {
  std::lock_guard<std::mutex> l(mu_);
  return feedback_;
}

bool Peer::feedback_open() {
  std::lock_guard<std::mutex> l(mu_);
  return dc_open_;
}

void Peer::SendFeedback(double decode_fps, double freeze_ms, std::optional<double> presented_fps) {
  if (closed_ || !dc_ || !feedback_open()) return;
  Json j = Json::Object();
  j.Set("decode_fps", Json::Number(decode_fps)).Set("freeze_ms", Json::Number(freeze_ms));
  if (presented_fps) j.Set("presented_fps", Json::Number(*presented_fps));
  dc_->SendAsync(webrtc::DataBuffer(j.Dump()), [](webrtc::RTCError) {});
}

bool Peer::connected() {
  std::lock_guard<std::mutex> l(mu_);
  return ice_state_ == "connected" || ice_state_ == "completed";
}

std::string Peer::RemoteSdpWithLimits(const std::string& sdp) const {
  return AddFmtpExtras(sdp, "H264",
                       {{"x-google-start-bitrate", std::to_string(limits_.start_kbps)},
                        {"x-google-min-bitrate", std::to_string(limits_.min_kbps)},
                        {"x-google-max-bitrate", std::to_string(limits_.sdp_max_kbps)}});
}

void Peer::CreateLocal(bool offer) {
  std::weak_ptr<Peer> weak = weak_from_this();
  const std::string kind = offer ? "offer" : "answer";
  if (offer) making_offer_ = true;
  auto obs = webrtc::make_ref_counted<CreateSdpObserver>(weak, [weak, kind, offer](std::unique_ptr<webrtc::SessionDescriptionInterface> desc, std::string err) {
    auto self = weak.lock();
    if (!self) return;
    if (!desc) {
      if (offer) self->making_offer_ = false;
      self->ev_.on_error(self->id_, "negotiation_failed", "Create" + kind + ": " + err);
      return;
    }
    self->SetLocal(std::move(desc), kind);
  });
  webrtc::PeerConnectionInterface::RTCOfferAnswerOptions options;
  if (offer) pc_->CreateOffer(obs.get(), options);
  else pc_->CreateAnswer(obs.get(), options);
}

void Peer::SetLocal(std::unique_ptr<webrtc::SessionDescriptionInterface> desc, const std::string& kind) {
  std::string sdp;
  desc->ToString(&sdp);
  std::weak_ptr<Peer> weak = weak_from_this();
  auto obs = webrtc::make_ref_counted<SetLocalObserver>(weak, [weak, kind, sdp](std::string err) {
    auto self = weak.lock();
    if (!self) return;
    if (kind == "offer") self->making_offer_ = false;
    if (!err.empty()) {
      self->ev_.on_error(self->id_, "negotiation_failed", "SetLocalDescription(" + kind + "): " + err);
      return;
    }
    self->CacheMids();
    self->ev_.on_sdp(self->id_, kind, sdp);
  });
  pc_->SetLocalDescription(std::move(desc), obs);
}

void Peer::OnRemoteSdp(const std::string& kind, const std::string& sdp) {
  if (!pc_ || closed_) return;
  const bool offer = kind == "offer";
  if (offer && initiator_) {
    // Glare cannot happen in our protocol (only the initiator offers); should one arrive anyway, the initiator's own
    // offer stands and this one is dropped.
    LogLine("peer %s: ignoring an offer (the initiator does not answer)", id_.c_str());
    return;
  }
  if (!offer && !initiator_) {
    ev_.on_error(id_, "bad_signal", "an answer for the answerer");
    return;
  }
  if (offer) {
    std::lock_guard<std::mutex> l(mu_);
    if (remote_set_) LogLine("peer %s: new offer on an established connection (renegotiation): answering", id_.c_str());
  }
  webrtc::SdpParseError parse;
  auto desc = webrtc::CreateSessionDescription(offer ? webrtc::SdpType::kOffer : webrtc::SdpType::kAnswer, RemoteSdpWithLimits(sdp), &parse);
  if (!desc) {
    ev_.on_error(id_, "bad_signal", "SDP parse error at '" + parse.line + "': " + parse.description);
    return;
  }
  std::weak_ptr<Peer> weak = weak_from_this();
  auto obs = webrtc::make_ref_counted<SetRemoteObserver>(weak, [weak, offer](std::string err) {
    auto self = weak.lock();
    if (!self) return;
    if (!err.empty()) {
      self->ev_.on_error(self->id_, "negotiation_failed", std::string("SetRemoteDescription(") + (offer ? "offer" : "answer") + "): " + err);
      return;
    }
    {
      std::lock_guard<std::mutex> l(self->mu_);
      self->remote_set_ = true;
    }
    self->CacheMids();
    self->DrainCandidates();
    if (offer) self->CreateLocal(false);
  });
  pc_->SetRemoteDescription(std::move(desc), obs);
}

void Peer::OnRemoteCandidate(const std::string& candidate, const std::string& mid, int mline) {
  if (!pc_ || closed_) return;
  bool drain;
  {
    std::lock_guard<std::mutex> l(mu_);
    queued_.push_back({candidate, mid, mline});
    drain = remote_set_;
  }
  if (drain) DrainCandidates();
}

void Peer::DrainCandidates() {
  for (;;) {
    Cand c;
    {
      std::lock_guard<std::mutex> l(mu_);
      if (queued_.empty()) return;
      c = queued_.front();
      queued_.pop_front();
    }
    webrtc::SdpParseError err;
    std::unique_ptr<webrtc::IceCandidate> ice(webrtc::CreateIceCandidate(c.mid, c.mline, c.candidate, &err));
    if (!ice) {
      ev_.on_error(id_, "bad_signal", "ICE candidate parse error: " + err.description);
      continue;
    }
    std::string id = id_;
    PeerEvents ev = ev_;
    pc_->AddIceCandidate(std::move(ice), [id, ev](webrtc::RTCError e) {
      if (!e.ok()) ev.on_error(id, "bad_signal", std::string("AddIceCandidate: ") + e.message());
    });
  }
}

void Peer::SetSendActive(bool on) {
  if (!sender_ || closed_) return;
  webrtc::RtpParameters p = sender_->GetParameters();
  if (p.encodings.empty()) return;
  if (p.encodings[0].active == on) return;
  p.encodings[0].active = on;
  auto e = sender_->SetParameters(p);
  if (!e.ok()) LogLine("peer %s: SetParameters(active=%d): %s", id_.c_str(), on ? 1 : 0, e.message());
  else LogLine("peer %s: send %s", id_.c_str(), on ? "on" : "off");
}

void Peer::SetMaxKbps(int max_kbps) {
  limits_.max_kbps = max_kbps;
  if (!sender_ || closed_) return;
  webrtc::RtpParameters p = sender_->GetParameters();
  if (p.encodings.empty()) return;
  p.encodings[0].max_bitrate_bps = max_kbps * 1000;
  auto e = sender_->SetParameters(p);
  if (!e.ok()) LogLine("peer %s: SetParameters(max %d kbps): %s", id_.c_str(), max_kbps, e.message());
}

// ---- I11.5.2 / I11.5.2.5: the extra tracks (backglass, DMD)

bool Peer::AddExtraTrack(int t, std::string* error) {
  const ExtraSpec& spec = kExtraSpec[t];
  ExtraState& x = extra_[t];
  // VP8 (and its RTX) only: an extra m-line must never carry H.264, whose decoder writes the main sink. Checked before
  // anything is added, so a factory without VP8 leaves the connection exactly as 0.2.1 made it.
  auto caps = pcf_->GetRtpSenderCapabilities(webrtc::MediaType::VIDEO);
  std::vector<webrtc::RtpCodecCapability> prefs;
  bool vp8 = false;
  for (const auto& c : caps.codecs) {
    if (c.name == "VP8") vp8 = true;
    if (c.name == "VP8" || c.name == "rtx") prefs.push_back(c);
  }
  if (!vp8) {
    *error = "no VP8 in the sender capabilities";
    return false;
  }
  const std::string stream = std::string("castcade-") + spec.key;
  auto track = pcf_->CreateVideoTrack(pf_.extra_source(t), stream + "-" + id_);
  webrtc::RtpEncodingParameters enc;
  enc.max_bitrate_bps = spec.max_kbps * 1000;
  enc.max_framerate = spec.max_fps;
  enc.bitrate_priority = spec.bitrate_priority;
  enc.active = false;  // SetExtraActive: `send on` and a live source of this track
  webrtc::scoped_refptr<webrtc::RtpSenderInterface> sender;
  webrtc::scoped_refptr<webrtc::RtpTransceiverInterface> transceiver;
  if (initiator_) {
    webrtc::RtpTransceiverInit init;
    init.direction = webrtc::RtpTransceiverDirection::kSendRecv;
    init.stream_ids = {stream};
    init.send_encodings.push_back(enc);
    auto r = pc_->AddTransceiver(track, init);
    if (!r.ok()) {
      *error = std::string("AddTransceiver: ") + r.error().message();
      return false;
    }
    transceiver = r.value();
    sender = transceiver->sender();
  } else {
    // As the main track (D10.3.9): only an AddTrack transceiver pairs with the offer's m-line. Made after the main one
    // and the earlier extras, it takes the video m-line of its position; an older initiator's offer has only the main
    // one, and this transceiver stays unused.
    auto r = pc_->AddTrack(track, {stream}, {enc});
    if (!r.ok()) {
      *error = std::string("AddTrack: ") + r.error().message();
      return false;
    }
    sender = r.value();
    for (const auto& tr : pc_->GetTransceivers())
      if (tr->sender() == sender) transceiver = tr;
    if (!transceiver) {
      *error = "AddTrack: no transceiver for the sender";
      return false;
    }
  }
  auto e = transceiver->SetCodecPreferences(prefs);
  if (!e.ok()) {
    // Without the preference the m-line would offer every codec, H.264 among them: stop the transceiver instead
    // (its m-line goes out rejected) and carry on without this picture.
    *error = std::string("SetCodecPreferences(VP8): ") + e.message();
    transceiver->StopStandard();
    return false;
  }
  webrtc::RtpParameters params = sender->GetParameters();
  params.degradation_preference = webrtc::DegradationPreference::BALANCED;  // libwebrtc's own adaptation, this track only
  e = sender->SetParameters(params);
  if (!e.ok()) LogLine("peer %s: %s SetParameters: %s", id_.c_str(), spec.label, e.message());
  x.transceiver = transceiver;
  {
    std::lock_guard<std::mutex> l(extra_mu_);
    x.sender = sender;
  }
  // The receiver's track exists from the transceiver's creation; frames reach it once the m-line is negotiated.
  auto rx = transceiver->receiver()->track();
  if (rx && rx->kind() == webrtc::MediaStreamTrackInterface::kVideoKind) {
    x.rx_track = webrtc::scoped_refptr<webrtc::VideoTrackInterface>(static_cast<webrtc::VideoTrackInterface*>(rx.get()));
    x.rx = std::make_unique<ExtraReceiveSink>(pf_.extra_sink(t));
    x.rx_track->AddOrUpdateSink(x.rx.get(), webrtc::VideoSinkWants());
  }
  x.ready = true;
  return true;
}

void Peer::SetExtraActive(int t, bool on) {
  // The session calls this from the stdin thread and from the track's source thread; before AddExtraTrack is done the
  // session's own call after Start() carries the state, and CacheMids applies it again after each description.
  if (t < 0 || t >= kExtraTracks) return;
  extra_[t].want = on;
  ApplyExtraActive(t);
}

void Peer::ApplyExtraActive(int t) {
  if (t < 0 || t >= kExtraTracks || !extra_[t].ready || closed_) return;
  const bool on = extra_[t].want.load();
  webrtc::scoped_refptr<webrtc::RtpSenderInterface> sender;
  {
    std::lock_guard<std::mutex> l(extra_mu_);
    sender = extra_[t].sender;
  }
  if (!sender) return;
  const ExtraSpec& spec = kExtraSpec[t];
  webrtc::RtpParameters p = sender->GetParameters();
  if (p.encodings.empty()) return;
  if (p.encodings[0].active == on) return;
  p.encodings[0].active = on;
  auto e = sender->SetParameters(p);
  if (!e.ok()) LogLine("peer %s: %s SetParameters(active=%d): %s", id_.c_str(), spec.label, on ? 1 : 0, e.message());
  else
    LogLine("peer %s: %s send %s%s", id_.c_str(), spec.key, on ? "on" : "off",
            on && extra_mid(t).empty() ? (std::string(" (no ") + spec.label + " m-line negotiated: an older helper)").c_str() : "");
}

std::string Peer::extra_mid(int t) {
  std::lock_guard<std::mutex> l(mu_);
  return extra_[t].mid;
}

void Peer::CacheMids() {
  if (closed_) return;
  for (int t = 0; t < kExtraTracks; t++) {
    ExtraState& x = extra_[t];
    if (!x.transceiver) continue;
    // A rejected or stopped m-line (an older answerer that has no VP8) counts as none.
    const std::optional<std::string> mid = x.transceiver->mid();
    const bool usable = mid && !x.transceiver->stopped() && x.transceiver->current_direction() != webrtc::RtpTransceiverDirection::kStopped &&
                        x.transceiver->current_direction() != webrtc::RtpTransceiverDirection::kInactive;
    const std::string now = usable ? *mid : std::string();
    bool changed;
    {
      std::lock_guard<std::mutex> l(mu_);
      changed = now != x.mid;
      x.mid = now;
    }
    if (changed)
      LogLine("peer %s: %s m-line %s", id_.c_str(), kExtraSpec[t].label,
              now.empty() ? (std::string("none (the other side has no ") + kExtraSpec[t].label + " track)").c_str() : ("mid " + now).c_str());
  }
  for (int t = 0; t < kExtraTracks; t++) ApplyExtraActive(t);
}

void Peer::GetStats(std::function<void(const StatsSnapshot&)> cb) {
  if (!pc_ || closed_) return;
  std::vector<std::string> mids;
  for (int t = 0; t < kExtraTracks; t++) mids.push_back(extra_mid(t));
  auto obs = webrtc::make_ref_counted<StatsObserver>(weak_from_this(), std::move(mids), std::move(cb));
  pc_->GetStats(obs.get());
}

void Peer::Close() {
  if (closed_) return;
  closed_ = true;
  if (dc_) {
    dc_->UnregisterObserver();
    dc_ = nullptr;
  }
  for (ExtraState& x : extra_) {
    if (x.rx_track && x.rx) x.rx_track->RemoveSink(x.rx.get());  // no extra frame reaches its sink after this
    x.rx_track = nullptr;
  }
  if (pc_) pc_->Close();
  sender_ = nullptr;
  {
    std::lock_guard<std::mutex> l(extra_mu_);
    for (ExtraState& x : extra_) x.sender = nullptr;
  }
  for (ExtraState& x : extra_) x.transceiver = nullptr;
  pc_ = nullptr;
  pcf_ = nullptr;
}

std::string Peer::ice_state() {
  std::lock_guard<std::mutex> l(mu_);
  return ice_state_;
}

Json Peer::pair() {
  std::lock_guard<std::mutex> l(mu_);
  return pair_;
}

void Peer::OnIceCandidate(const webrtc::IceCandidate* candidate) {
  std::string sdp;
  candidate->ToString(&sdp);
  ev_.on_candidate(id_, sdp, candidate->sdp_mid(), candidate->sdp_mline_index());
}

void Peer::OnIceCandidateError(const std::string& address, int port, const std::string& url, int error_code, const std::string& error_text) {
  LogLine("peer %s: ICE candidate error %d from %s (%s:%d): %s", id_.c_str(), error_code, url.c_str(), address.c_str(), port, error_text.c_str());
}

void Peer::OnStandardizedIceConnectionChange(webrtc::PeerConnectionInterface::IceConnectionState state) {
  using S = webrtc::PeerConnectionInterface;
  Json pair;
  {
    std::lock_guard<std::mutex> l(mu_);
    ice_state_ = IceName(state);
    pair = pair_;
  }
  const bool up = state == S::kIceConnectionConnected || state == S::kIceConnectionCompleted;
  const int restarts = watch_.restarts;
  if (up && watch_.since_us) {
    if (restarts > 0)
      LogLine("peer %s: ice %s after %d ICE restart(s), %d s stuck", id_.c_str(), IceName(state), restarts, static_cast<int>((NowUs() - watch_.since_us) / 1000000));
    else
      LogLine("peer %s: ice %s", id_.c_str(), IceName(state));
    watch_ = IceWatch{};
    restarts_ = 0;
  } else {
    LogLine("peer %s: ice %s", id_.c_str(), IceName(state));
  }
  // A `connected` after restarts carries their count; a `failed` from libwebrtc alone (no `restarts_exhausted`) is
  // one generation's verdict: the watchdog keeps restarting.
  EmitIce(IceName(state), pair, up ? restarts : watch_.restarts, false);
}

void Peer::OnConnectionChange(webrtc::PeerConnectionInterface::PeerConnectionState state) {
  using S = webrtc::PeerConnectionInterface::PeerConnectionState;
  if (state == S::kFailed) LogLine("peer %s: connection failed", id_.c_str());
}

void Peer::OnIceSelectedCandidatePairChanged(const webrtc::CandidatePairChangeEvent& event) {
  Json pair = Json::Object();
  pair.Set("local", CandidateJson(event.selected_candidate_pair.local_candidate()));
  pair.Set("remote", CandidateJson(event.selected_candidate_pair.remote_candidate()));
  std::string state;
  {
    std::lock_guard<std::mutex> l(mu_);
    pair_ = pair;
    state = ice_state_;
  }
  LogLine("peer %s: pair %s %s -> %s %s (%s)", id_.c_str(),
          std::string(webrtc::IceCandidateTypeToString(event.selected_candidate_pair.local_candidate().type())).c_str(),
          event.selected_candidate_pair.local_candidate().address().ToString().c_str(),
          std::string(webrtc::IceCandidateTypeToString(event.selected_candidate_pair.remote_candidate().type())).c_str(),
          event.selected_candidate_pair.remote_candidate().address().ToString().c_str(), event.reason.c_str());
  EmitIce(state, pair, watch_.restarts, false);
}

void Peer::OnTrack(webrtc::scoped_refptr<webrtc::RtpTransceiverInterface> transceiver) {
  auto track = transceiver->receiver()->track();
  std::string which;
  for (int t = 0; t < kExtraTracks; t++)
    if (extra_[t].transceiver && transceiver->mid() && extra_[t].transceiver->mid() == transceiver->mid()) which = std::string(" (") + kExtraSpec[t].label + ")";
  if (track) LogLine("peer %s: remote %s track %s%s", id_.c_str(), track->kind().c_str(), track->id().c_str(), which.c_str());
}
