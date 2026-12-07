# castcade-audio: table sound for a Castcade match (D2.8): mutes this rig's VPX while another player is up, captures
# its sound (process loopback) while this rig is up and (D2.10) sets its volume under the voices (audio-helper/README.md).
#
#   cmake -B build -A x64                       (any Visual Studio generator; x64)
#   cmake --build build --config Release        → build/Release/castcade-audio.exe
#
# Windows x64, MSVC, no dependency but the Windows SDK (CoreAudio). Process loopback needs Windows 10 2004+ at run
# time only: ActivateAudioInterfaceAsync is looked up at run time, so the exe starts (and mutes) on older Windows.
cmake_minimum_required(VERSION 3.20)
#
# 0.3.0 (D2.8.4): the tap also captures the table's side processes (PinUpPlayer.exe, PinUpDisplay.exe,
# B2SBackglassServerEXE.exe), which COM starts outside VPX's tree, and mixes them into the same CAU1 stream
# (src/mix.h); the mute logs each session it mutes or skips by process. tools/mix_test.exe (not shipped) checks the
# mixer and runs after it links: a failed check fails the build, in CI too.
#
# 0.3.1 (D2.8.6): a mute or a volume left on a VPX that exited before it was taken back (Windows keeps both per program
# file) is taken back on the next process of that exe (src/leftover.h); tools/leftover_test.exe checks it, as mix_test.
project(castcade_audio VERSION 0.3.1 LANGUAGES CXX)

if(NOT WIN32 OR NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
  message(FATAL_ERROR "castcade-audio builds for Windows x64 only")
endif()

# Static CRT (/MT): the helper ships without the VC++ redistributable. Set before any target exists.
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

add_executable(castcade-audio src/main.cpp)
target_compile_features(castcade-audio PRIVATE cxx_std_17)
target_compile_definitions(castcade-audio PRIVATE
  WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE
  "CASTCADE_AUDIO_VERSION=\"${PROJECT_VERSION}\"")
if(MSVC)
  target_compile_options(castcade-audio PRIVATE /W4 /permissive- /utf-8 /EHsc "$<$<CONFIG:Release>:/O2;/GL>")
  target_link_options(castcade-audio PRIVATE "$<$<CONFIG:Release>:/LTCG;/OPT:REF;/OPT:ICF>")
endif()
target_link_libraries(castcade-audio PRIVATE ole32)

# D2.8.4: mix_test.exe, the checks of the side-process mixer (src/mix.h) that need no audio device. Run after it links;
# never shipped (fetch-audio-helper.mjs copies castcade-audio.exe alone).
add_executable(mix_test tools/mix_test.cpp)
target_include_directories(mix_test PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/src")
target_compile_features(mix_test PRIVATE cxx_std_17)
if(MSVC)
  target_compile_options(mix_test PRIVATE /W4 /permissive- /utf-8 /EHsc "$<$<CONFIG:Release>:/O2>")
endif()
add_custom_command(TARGET mix_test POST_BUILD COMMAND mix_test COMMENT "mix_test: the side-process mixer")

# D2.8.6: leftover_test.exe, the checks of src/leftover.h (a mute or volume left on an exited VPX). As mix_test.
add_executable(leftover_test tools/leftover_test.cpp)
target_include_directories(leftover_test PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/src")
target_compile_features(leftover_test PRIVATE cxx_std_17)
if(MSVC)
  target_compile_options(leftover_test PRIVATE /W4 /permissive- /utf-8 /EHsc "$<$<CONFIG:Release>:/O2>")
endif()
add_custom_command(TARGET leftover_test POST_BUILD COMMAND leftover_test COMMENT "leftover_test: mutes and volumes left on an exited VPX")
