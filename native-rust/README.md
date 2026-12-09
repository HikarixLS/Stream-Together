# Stream Together Native (Windows)

This is a Windows-native Rust app, separate from the existing React website. It can test H.265 encoding, capture the primary display with FFmpeg's `ddagrab`, and join Firebase-signaled native rooms. Native peers negotiate an H.265 WebRTC video track; the streamer explicitly chooses **Join and share screen**, which captures the primary display and encodes with `hevc_nvenc` only. There is no CPU encoder fallback.

The viewer reassembles HEVC RTP, decodes through FFmpeg with hardware-decoder auto-selection, and renders a 720p preview. System audio is still only a separate, user-triggered WASAPI loopback test; it is not included in room streams. The short capture and audio tests do not save or send captured content. Native rooms are not compatible with website rooms.

## Requirements

- Windows 10/11 x64
- Rust stable
- Visual Studio 2022 Build Tools with the C++ build tools and Windows SDK
- FFmpeg on `PATH`, built with `hevc_nvenc` and the Windows `ddagrab` filter
- NVIDIA GPU with a current driver exposing NVENC
- A Windows audio output device for the optional WASAPI loopback test
- Internet access to the configured Firebase Realtime Database and TURN worker

## Run

```powershell
cd native-rust
cargo run
```

On startup, the app verifies that FFmpeg exposes `hevc_nvenc`. The optional screen and audio tests only run after their respective buttons are pressed; each runs for three seconds and deletes its temporary output. To use a native room, run two app instances, enter the same room ID, and join one as the streamer and the other as the viewer. Room streaming captures the primary display after the streamer presses **Join and share screen** and a viewer connects. No CUDA Toolkit or NVIDIA SDK is bundled.

The command-line probe can be run without opening the GUI:

```powershell
cargo run -- --probe-nvenc
```

The local H.265 WebRTC negotiation and RTP probe is:

```powershell
cargo run -- --probe-webrtc-hevc
```
