# Stream Together Native (Windows)

This is the first native Rust milestone, separate from the existing React website. It opens a native desktop window and runs a short H.265 encode test using FFmpeg's explicit `hevc_nvenc` encoder. The user can also trigger a three-second primary-display capture with FFmpeg's Windows `ddagrab` filter, encoded only with `hevc_nvenc`. It fails closed: missing NVENC never enables a CPU video encoder.

This milestone does **not** capture system audio or stream between peers yet. Native rooms are not compatible with website rooms.

## Requirements

- Windows 10/11 x64
- Rust stable
- Visual Studio 2022 Build Tools with the C++ build tools and Windows SDK
- FFmpeg on `PATH`, built with `hevc_nvenc` and the Windows `ddagrab` filter
- NVIDIA GPU with a current driver exposing NVENC

## Run

```powershell
cd native-rust
cargo run
```

On startup, the app generates a synthetic frame source, forces `hevc_nvenc`, verifies a non-empty H.265 bitstream, and deletes the temporary output. The optional screen test only captures after the user presses its button; it encodes three seconds and deletes the temporary output. Neither test sends or keeps captured content. No CUDA Toolkit or NVIDIA SDK is bundled.

The command-line probe can be run without opening the GUI:

```powershell
cargo run -- --probe-nvenc
```
