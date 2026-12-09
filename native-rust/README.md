# Stream Together Native (Windows)

This is a Windows-native Rust app, separate from the existing React website. It can test H.265 encoding, capture the primary display with FFmpeg's `ddagrab`, and join Firebase-signaled native rooms. Native peers negotiate H.265 video and G.722 audio tracks. The streamer explicitly chooses **Join and share screen**, which captures the primary display and encodes with `hevc_nvenc` only; no CPU video encoder fallback is allowed.

The viewer reassembles HEVC RTP, decodes through FFmpeg with hardware-decoder auto-selection, and renders a 720p preview. The streamer also captures the default Windows output loopback with WASAPI and uses FFmpeg to encode 16 kHz mono G.722; the viewer decodes it and plays it through the default WASAPI output. Firebase presence is refreshed throughout connection setup and streaming, and peers that have not sent a heartbeat for 30 seconds are ignored. The separate short capture and audio tests do not save or send captured content. Native rooms are not compatible with website rooms.

## Requirements

- Windows 10/11 x64
- Rust stable
- Visual Studio 2022 Build Tools with the C++ build tools and Windows SDK
- FFmpeg on `PATH`, built with `hevc_nvenc`, G.722 encode/decode, and the Windows `ddagrab` filter
- NVIDIA GPU with a current driver exposing NVENC
- A Windows audio output device for the optional WASAPI loopback test
- Internet access to the configured Firebase Realtime Database and TURN worker

## Run

```powershell
cd native-rust
cargo run
```

On startup, the app verifies that FFmpeg exposes `hevc_nvenc`. The optional screen and audio tests only run after their respective buttons are pressed; each runs for three seconds and deletes its temporary output. To use a native room, run two app instances, enter the same room ID, and join one as the streamer and the other as the viewer. Room streaming captures primary-display video and system audio after the streamer presses **Join and share screen** and a viewer connects. No CUDA Toolkit or NVIDIA SDK is bundled.

The command-line probe can be run without opening the GUI:

```powershell
cargo run -- --probe-nvenc
```

The local H.265 WebRTC negotiation and RTP probe is:

```powershell
cargo run -- --probe-webrtc-hevc
```
