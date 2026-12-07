# XrApiLayer_castcade_panel: an implicit OpenXR API layer that draws the match panel in the headset inside VPinballX
# (D7.3, 2026-10-31; vr-layer/README.md). The SteamVR helper (vr-overlay/) cannot draw on rigs whose VPX reaches an
# OpenXR runtime (Virtual Desktop, Oculus) through OpenComposite; a layer loads inside VPX's process on any runtime.
#
#   cmake -B build -A x64                       (any Visual Studio generator; x64)
#   cmake --build build --config Release        → build/Release/XrApiLayer_castcade_panel.dll + .json + THIRD-PARTY.md
#
# Windows x64, MSVC. The only dependency is the OpenXR headers (Apache-2.0 OR MIT), which FetchContent takes from a
# pinned KhronosGroup/OpenXR-SDK release tag (URL + sha256). Headers only: the layer links neither the loader, D3D11
# nor OpenGL (it calls the app's D3D11 device through its interface and finds the GL entry points in the opengl32.dll
# the app already loaded, so a D3D or Vulkan app never gets opengl32 pulled in by us).
cmake_minimum_required(VERSION 3.20)
# 0.2.0: D7.4, pipe protocol 2 (modes, theater). 0.3.0: D7.4.5 (the stereo window) and D7.3.3 (the build id in the log).
# 0.4.0: D7.5, pipe protocol 3 (the layer as the camera: CVF1 JPEG eye frames, CVS1 status; third_party/stb).
# 0.5.0: D7.6, the test bench: the session report (CVS1 "session", control "report"), the calibration pattern (control "test").
# 0.5.1: D7.5.8, the camera crops each eye about its optical axis (eye_crop.h); D7.5.2, the control's "eyes" place the stereo
#        window from the sender's fov and crop.
# 0.5.2: the window's frame: D7.5.10, the camera sends each eye's whole render (control "camera": {"whole": true}); D7.5.9 /
#        D7.6.10, the control's "tune" places the frame at a depth and offsets each eye vertically; D7.5.11, "feather" fades
#        the video window's edges into the black behind them.
# 0.5.3: D8.1, one eye: control "camera": {"eye": "left" | "right"} copies, encodes and sends that eye only (the CVF1 header's
#        "eyes" one entry long; the "on" status says "eye"); absent = both eyes as before. Pipe protocol stays 3 (ADR 0009).
# 0.6.0: D10.2, the frame rings to the video helper (src/frame_ring, ../video-helper/include/castcade_frame_ring.h): control
#        "camera": {"ring": <token>} publishes the eye as BGRA into the send ring instead of CVF1 JPEG (the "on" status says
#        "ring", "ringState"); "video": {"ring": <token>} draws theater from the recv ring instead of CVO2. Pipe protocol
#        stays 3. tools/ring_feed.exe (not shipped) plays either side of a ring for tests without VPX.
# 0.7.0: D8.12, pipe protocol 4: the corner scoreboard. CVB1 frames (BGRA, the header of CVO1) and the control's
#        "scoreboard": {"corner": "top-right" | "top-left"} draw a small head-locked quad in a top corner of the view while
#        the mode on screen is hidden or theater. A protocol-3 companion sends neither and sees no difference.
# 0.8.0: D8.12.3, pipe protocol 5: the scoreboard fixed in the room. The control's "scoreboard": {…, "anchor": "room"}
#        draws it in LOCAL space at a place captured from the head's pose the first time it is shown so in a session
#        (src/scoreboard_place.h), and "place": true (a request) captures it again where the head points. No new message:
#        a protocol-4 companion sends neither key and gets the head-locked corner exactly as 0.7.0 drew it.
#        tools/scoreboard_place_test.exe (not shipped) checks the placement maths and the control's reading in every build.
# 0.8.1: D8.12.3.2, the board puts itself back in view: a scoreboard in the room that has been out of view for 8 s (more
#        than 90 degrees to the side of where the head faces, or twice as far away as it was placed) is placed again by
#        the corner rule from the head as it is then. The layer's own doing: no message, no key, pipe protocol stays 5.
# 0.9.0: D8.10.3, pipe protocol 6: the controller pointer. The layer adds its own action set to VPX's session (each
#        hand's aim pose and trigger, the left menu button; hooks on xrSuggestInteractionProfileBindings,
#        xrAttachSessionActionSets, xrSyncActions, xrGetActionStateBoolean / Float), and while the control says
#        "pointer": true it draws a laser and a dot where a hand points at the panel and sends CVP1 hover / click /
#        leave / menu; that hand's trigger is held back from VPX while its ray rests on the panel. A protocol-5
#        companion sends no "pointer" and gets the panel exactly as 0.8.1 drew it. tools/pointer_test.exe (not shipped)
#        checks src/pointer.h and the control's "pointer" in every build.
# 0.9.1: D8.10.3.2, the pointer's buttons on a VPX that stops syncing its input (through OpenComposite: after the
#        session's first 170 ms): while the pointer is on and VPX has been quiet for 250 ms, the layer syncs once a frame
#        itself, VPX's last active sets with its own, and steps aside when VPX syncs again. A 10 s diagnostic line in the
#        log; vpxSyncs / selfSyncs / lastVpxSyncMsAgo in the session report's pointer fact. Pipe protocol stays 6.
# 0.10.0: D8.10.6, pipe protocol 7: the left thumbstick in the menu. The layer's set also reads the left thumbstick (x, y,
#        click); while the control says "pointer": true and "menu": true, a push is CVP1 {"kind": "nav", "key": "up" |
#        "down" | "left" | "right"} (repeated while held) and its click "choose", and VPX's actions on the left stick read
#        as at rest (a new hook on xrGetActionStateVector2f too). A protocol-6 companion never says "menu": the stick
#        stays VPX's. pointer_test checks the stick's steps and the control's "menu".
project(castcade_vr_layer VERSION 0.10.0 LANGUAGES CXX)

# D7.3.3: which build this is, on the layer's "loaded in" log line (CI passes the tag on tag pushes, else the short sha),
# so a VPX that kept an older dll is visible in castcade-vr-layer.log. A local build says "dev".
set(CASTCADE_BUILD_ID "dev" CACHE STRING "Build id on the layer's loaded-in log line (a release tag or a short commit sha)")

if(NOT WIN32 OR NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
  message(FATAL_ERROR "XrApiLayer_castcade_panel builds for Windows x64 only (VPinballX_GL64 and the OpenXR runtimes it reaches are x64)")
endif()

# Static CRT (/MT): the layer loads into VPX's process and must not depend on a Visual C++ redistributable being there.
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

# OpenXR-SDK, headers only (THIRD-PARTY.md). To move the pin: pick a tag (git ls-remote --tags
# https://github.com/KhronosGroup/OpenXR-SDK), download its tag archive once (~1 MB), put its sha256 here.
set(OPENXR_SDK_TAG release-1.1.65)
if(POLICY CMP0135)
  cmake_policy(SET CMP0135 NEW) # extracted files get the extraction time
endif()
include(FetchContent)
FetchContent_Declare(openxr_sdk
  URL https://github.com/KhronosGroup/OpenXR-SDK/archive/refs/tags/${OPENXR_SDK_TAG}.tar.gz
  URL_HASH SHA256=27aa797baf680c5f836b6138e78e59e2f72d6becfef6d4587ed9a57756d6d3b3
)
# Populate only: the SDK's own CMakeLists builds the loader, which a layer must not carry.
FetchContent_GetProperties(openxr_sdk)
if(NOT openxr_sdk_POPULATED)
  if(POLICY CMP0169)
    cmake_policy(SET CMP0169 OLD) # one-argument FetchContent_Populate (no add_subdirectory); deprecated in 3.30, still supported
  endif()
  FetchContent_Populate(openxr_sdk)
endif()

add_library(XrApiLayer_castcade_panel SHARED src/layer.cpp src/panel_pipe.cpp src/layer_log.cpp src/camera.cpp src/jpeg_encode.cpp src/frame_ring.cpp)
# third_party/stb: the vendored JPEG encoder (D7.5; THIRD-PARTY.md), compiled in jpeg_encode.cpp only.
# ../video-helper/include: the frame ring contract shared with the video helper (D10.2; a header, no code is shared).
set(CASTCADE_RING_INCLUDE "${CMAKE_CURRENT_SOURCE_DIR}/../video-helper/include")
target_include_directories(XrApiLayer_castcade_panel PRIVATE "${openxr_sdk_SOURCE_DIR}/include" "${CMAKE_CURRENT_SOURCE_DIR}/third_party/stb" "${CASTCADE_RING_INCLUDE}")
target_compile_features(XrApiLayer_castcade_panel PRIVATE cxx_std_17)
target_compile_definitions(XrApiLayer_castcade_panel PRIVATE
  WIN32_LEAN_AND_MEAN NOMINMAX
  "CASTCADE_VR_LAYER_VERSION=\"${PROJECT_VERSION}\"" "CASTCADE_OPENXR_SDK_TAG=\"${OPENXR_SDK_TAG}\""
  "CASTCADE_BUILD_ID=\"${CASTCADE_BUILD_ID}\"")
# /EHa: catch (...) also catches a structured exception (an access violation inside a driver call), so a fault in the
# layer turns the panel off for the process instead of taking VPX down mid-game (D7.3: never throw across the API).
target_compile_options(XrApiLayer_castcade_panel PRIVATE /W4 /permissive- /utf-8 /EHa "$<$<CONFIG:Release>:/O2;/GL>")
target_link_options(XrApiLayer_castcade_panel PRIVATE "$<$<CONFIG:Release>:/LTCG;/OPT:REF;/OPT:ICF>")

# D10.2: ring_feed.exe, a console tool that plays either side of a frame ring (a producer with a moving test pattern, a
# consumer that reports what it takes) for testing the helper and the layer without VPX. Built here, never shipped: CI
# and the fetch script take the three files above by name.
add_executable(ring_feed tools/ring_feed.cpp src/frame_ring.cpp)
target_include_directories(ring_feed PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/src" "${CASTCADE_RING_INCLUDE}")
target_compile_features(ring_feed PRIVATE cxx_std_17)
target_compile_definitions(ring_feed PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(ring_feed PRIVATE /W4 /permissive- /utf-8 /EHsc "$<$<CONFIG:Release>:/O2>")
target_link_libraries(ring_feed PRIVATE winmm)

# D8.12.3: scoreboard_place_test.exe, the checks of the scoreboard's place in the room that need no headset: the pose
# maths (src/scoreboard_place.h, which layer.cpp also places the panel with) and the reading of the control's
# "scoreboard" object (src/panel_pipe.cpp). Built here and run after it links, so a failed check fails the build (the
# CI build of record included); never shipped. It opens no pipe and writes no log.
add_executable(scoreboard_place_test tools/scoreboard_place_test.cpp src/panel_pipe.cpp src/layer_log.cpp)
target_include_directories(scoreboard_place_test PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/src")
target_compile_features(scoreboard_place_test PRIVATE cxx_std_17)
target_compile_definitions(scoreboard_place_test PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(scoreboard_place_test PRIVATE /W4 /permissive- /utf-8 /EHsc "$<$<CONFIG:Release>:/O2>")
add_custom_command(TARGET scoreboard_place_test POST_BUILD COMMAND scoreboard_place_test COMMENT "scoreboard_place_test: the scoreboard's place in the room")

# D8.10.3: pointer_test.exe, the checks of the controller pointer that need no headset: the ray against the panel, the
# laser's pose, which press is a click and when VPX must not see the trigger (src/pointer.h), and the control's
# "pointer" (src/panel_pipe.cpp). Run after it links, like scoreboard_place_test; never shipped.
add_executable(pointer_test tools/pointer_test.cpp src/panel_pipe.cpp src/layer_log.cpp)
target_include_directories(pointer_test PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/src")
target_compile_features(pointer_test PRIVATE cxx_std_17)
target_compile_definitions(pointer_test PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(pointer_test PRIVATE /W4 /permissive- /utf-8 /EHsc "$<$<CONFIG:Release>:/O2>")
add_custom_command(TARGET pointer_test POST_BUILD COMMAND pointer_test COMMENT "pointer_test: the controller pointer")

# The manifest and THIRD-PARTY.md beside the dll, so build/Release/ is the shippable set as-is (CI zips it; the
# companion's dev fallback registers the json from there).
add_custom_command(TARGET XrApiLayer_castcade_panel POST_BUILD
  COMMAND ${CMAKE_COMMAND} -E copy_if_different "${CMAKE_CURRENT_SOURCE_DIR}/XrApiLayer_castcade_panel.json" "$<TARGET_FILE_DIR:XrApiLayer_castcade_panel>"
  COMMAND ${CMAKE_COMMAND} -E copy_if_different "${CMAKE_CURRENT_SOURCE_DIR}/THIRD-PARTY.md" "$<TARGET_FILE_DIR:XrApiLayer_castcade_panel>"
)
