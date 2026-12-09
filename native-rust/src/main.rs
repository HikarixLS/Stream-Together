use std::process::Command;
use std::sync::{Arc, Mutex};

use eframe::egui;

fn main() -> eframe::Result<()> {
    if std::env::args().any(|argument| argument == "--probe-nvenc") {
        return match verify_hevc_nvenc() {
            Ok(details) => {
                println!("HEVC / H.265 NVENC verified: {details}");
                Ok(())
            }
            Err(error) => {
                eprintln!("HEVC / H.265 NVENC unavailable: {error}");
                std::process::exit(1);
            }
        };
    }

    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([820.0, 560.0])
            .with_min_inner_size([600.0, 420.0]),
        ..Default::default()
    };

    eframe::run_native(
        "Stream Together Native",
        options,
        Box::new(|context| Ok(Box::new(StreamTogetherNativeApp::new(context)))),
    )
}

#[derive(Clone, Debug)]
enum ProbeState {
    Checking,
    Available(String),
    Unsupported(String),
}

#[derive(Clone, Debug)]
enum CaptureTestState {
    Idle,
    Running,
    Passed(String),
    Failed(String),
}

struct StreamTogetherNativeApp {
    probe: Arc<Mutex<ProbeState>>,
    capture_test: Arc<Mutex<CaptureTestState>>,
}

impl StreamTogetherNativeApp {
    fn new(context: &eframe::CreationContext<'_>) -> Self {
        configure_style(&context.egui_ctx);

        let probe = Arc::new(Mutex::new(ProbeState::Checking));
        let capture_test = Arc::new(Mutex::new(CaptureTestState::Idle));
        let probe_result = Arc::clone(&probe);
        let repaint = context.egui_ctx.clone();

        std::thread::spawn(move || {
            let state = match verify_hevc_nvenc() {
                Ok(details) => ProbeState::Available(details),
                Err(error) => ProbeState::Unsupported(error),
            };

            if let Ok(mut current) = probe_result.lock() {
                *current = state;
            }
            repaint.request_repaint();
        });

        Self {
            probe,
            capture_test,
        }
    }
}

impl eframe::App for StreamTogetherNativeApp {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default().show(ui, |ui| {
            ui.vertical_centered(|ui| {
                ui.add_space(28.0);
                ui.heading("Stream Together");
                ui.label("Native Windows streaming");
                ui.add_space(28.0);
            });

            ui.group(|ui| {
                ui.heading("Hardware encoder");
                ui.add_space(8.0);

                match self.probe.lock().map(|state| state.clone()) {
                    Ok(ProbeState::Checking) => {
                        ui.spinner();
                        ui.label("Running a forced H.265 NVENC encode test…");
                    }
                    Ok(ProbeState::Available(details)) => {
                        ui.colored_label(
                            egui::Color32::from_rgb(74, 222, 128),
                            "HEVC / H.265 NVENC encode test passed.",
                        );
                        ui.label(details);
                        ui.label("The test explicitly selects hevc_nvenc; it cannot switch to a CPU encoder.");
                    }
                    Ok(ProbeState::Unsupported(reason)) => {
                        ui.colored_label(
                            egui::Color32::from_rgb(248, 113, 113),
                            "HEVC / H.265 hardware encoding is unavailable.",
                        );
                        ui.label(reason);
                        ui.label("Streaming stays disabled until a supported hardware encoder is available.");
                    }
                    Err(error) => {
                        ui.colored_label(
                            egui::Color32::from_rgb(248, 113, 113),
                            format!("Could not read the encoder status: {error}"),
                        );
                    }
                }
            });

            ui.add_space(20.0);
            ui.group(|ui| {
                ui.heading("Desktop capture test");
                ui.label("Captures the primary display for three seconds and encodes it with the explicitly selected hevc_nvenc encoder. The temporary bitstream is deleted.");

                let encoder_ready = matches!(
                    self.probe.lock().map(|state| state.clone()),
                    Ok(ProbeState::Available(_))
                );
                let capture_state = match self.capture_test.lock() {
                    Ok(state) => state.clone(),
                    Err(error) => CaptureTestState::Failed(format!(
                        "Could not read the capture test status: {error}"
                    )),
                };
                let is_running = matches!(capture_state, CaptureTestState::Running);

                if ui
                    .add_enabled(
                        encoder_ready && !is_running,
                        egui::Button::new("Run 3-second capture test"),
                    )
                    .clicked()
                {
                    if let Ok(mut state) = self.capture_test.lock() {
                        *state = CaptureTestState::Running;
                    }

                    let capture_result = Arc::clone(&self.capture_test);
                    let repaint = ui.ctx().clone();
                    std::thread::spawn(move || {
                        let state = match run_capture_test() {
                            Ok(details) => CaptureTestState::Passed(details),
                            Err(error) => CaptureTestState::Failed(error),
                        };
                        if let Ok(mut current) = capture_result.lock() {
                            *current = state;
                        }
                        repaint.request_repaint();
                    });
                }

                match capture_state {
                    CaptureTestState::Idle => {}
                    CaptureTestState::Running => {
                        ui.spinner();
                        ui.label("Capturing the primary display and encoding H.265 with NVENC…");
                    }
                    CaptureTestState::Passed(details) => {
                        ui.colored_label(egui::Color32::from_rgb(74, 222, 128), details);
                    }
                    CaptureTestState::Failed(error) => {
                        ui.colored_label(egui::Color32::from_rgb(248, 113, 113), error);
                    }
                }
            });

            ui.add_space(20.0);
            ui.group(|ui| {
                ui.heading("Migration status");
                ui.label("This native foundation can verify HEVC NVENC and screen capture. System audio, rooms, and native-to-native WebRTC are not connected yet.");
                ui.label("The existing website remains unchanged and is not compatible with native app rooms.");
            });
        });
    }
}

fn verify_hevc_nvenc() -> Result<String, String> {
    let version = Command::new("ffmpeg")
        .args(["-hide_banner", "-version"])
        .output()
        .map_err(|error| {
            format!("Could not run ffmpeg: {error}. Install an FFmpeg build with hevc_nvenc and add it to PATH.")
        })?;

    if !version.status.success() {
        return Err(format!(
            "ffmpeg -version failed: {}",
            String::from_utf8_lossy(&version.stderr)
        ));
    }

    let encoders = Command::new("ffmpeg")
        .args(["-hide_banner", "-encoders"])
        .output()
        .map_err(|error| format!("Could not list FFmpeg encoders: {error}"))?;
    let encoder_list = format!(
        "{}\n{}",
        String::from_utf8_lossy(&encoders.stdout),
        String::from_utf8_lossy(&encoders.stderr)
    );

    if !encoders.status.success() {
        return Err(format!(
            "ffmpeg -encoders failed: {}",
            String::from_utf8_lossy(&encoders.stderr)
        ));
    }

    if !has_hevc_nvenc(&encoder_list) {
        return Err("This FFmpeg build does not expose the hevc_nvenc encoder.".to_owned());
    }

    let output_path = std::env::temp_dir().join(format!(
        "stream-together-nvenc-probe-{}.h265",
        std::process::id()
    ));
    match std::fs::remove_file(&output_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("Could not clear previous probe output: {error}")),
    }

    let test = Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=640x360:rate=15",
            "-frames:v",
            "30",
            "-an",
            "-c:v",
            "hevc_nvenc",
            "-preset",
            "p1",
            "-tune",
            "ll",
            "-f",
            "hevc",
        ])
        .arg(&output_path)
        .output()
        .map_err(|error| format!("Could not start the NVENC encode test: {error}"))?;

    if !test.status.success() {
        let detail = String::from_utf8_lossy(&test.stderr).trim().to_owned();
        return Err(remove_probe_output(
            &output_path,
            format!("The forced hevc_nvenc encode test failed: {detail}"),
        ));
    }

    let output_size = match std::fs::metadata(&output_path) {
        Ok(metadata) if metadata.len() > 0 => metadata.len(),
        Ok(_) => {
            return Err(remove_probe_output(
                &output_path,
                "The NVENC test produced an empty H.265 bitstream.".to_owned(),
            ));
        }
        Err(error) => {
            return Err(remove_probe_output(
                &output_path,
                format!("Could not verify the NVENC test output: {error}"),
            ));
        }
    };

    std::fs::remove_file(&output_path)
        .map_err(|error| format!("Could not remove temporary NVENC test output: {error}"))?;

    let version_line = String::from_utf8_lossy(&version.stdout)
        .lines()
        .next()
        .unwrap_or("FFmpeg")
        .to_owned();

    Ok(format!(
        "{version_line}; encoded 30 frames to {output_size} bytes."
    ))
}

fn run_capture_test() -> Result<String, String> {
    let filters = Command::new("ffmpeg")
        .args(["-hide_banner", "-filters"])
        .output()
        .map_err(|error| format!("Could not list FFmpeg filters: {error}"))?;

    if !filters.status.success() {
        return Err(format!(
            "ffmpeg -filters failed: {}",
            String::from_utf8_lossy(&filters.stderr)
        ));
    }

    let filter_list = format!(
        "{}\n{}",
        String::from_utf8_lossy(&filters.stdout),
        String::from_utf8_lossy(&filters.stderr)
    );
    if !has_ddagrab(&filter_list) {
        return Err(
            "This FFmpeg build does not provide the Windows ddagrab capture filter.".to_owned(),
        );
    }

    let output_path = std::env::temp_dir().join(format!(
        "stream-together-capture-probe-{}.h265",
        std::process::id()
    ));
    match std::fs::remove_file(&output_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("Could not clear previous capture output: {error}")),
    }

    let capture = Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "ddagrab=framerate=30:draw_mouse=1",
            "-t",
            "3",
            "-an",
            "-c:v",
            "hevc_nvenc",
            "-preset",
            "p1",
            "-tune",
            "ll",
            "-f",
            "hevc",
        ])
        .arg(&output_path)
        .output()
        .map_err(|error| format!("Could not start desktop capture: {error}"))?;

    if !capture.status.success() {
        let detail = String::from_utf8_lossy(&capture.stderr).trim().to_owned();
        return Err(remove_probe_output(
            &output_path,
            format!("The desktop capture/NVENC test failed: {detail}"),
        ));
    }

    let output_size = match std::fs::metadata(&output_path) {
        Ok(metadata) if metadata.len() > 0 => metadata.len(),
        Ok(_) => {
            return Err(remove_probe_output(
                &output_path,
                "The desktop capture test produced an empty H.265 bitstream.".to_owned(),
            ));
        }
        Err(error) => {
            return Err(remove_probe_output(
                &output_path,
                format!("Could not verify the capture test output: {error}"),
            ));
        }
    };

    std::fs::remove_file(&output_path)
        .map_err(|error| format!("Could not remove temporary capture output: {error}"))?;

    Ok(format!(
        "Captured desktop and encoded {output_size} bytes of H.265 with NVENC."
    ))
}

fn remove_probe_output(path: &std::path::Path, reason: String) -> String {
    match std::fs::remove_file(path) {
        Ok(()) => reason,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => reason,
        Err(error) => format!("{reason}; could not remove temporary output: {error}"),
    }
}

fn has_ddagrab(filter_list: &str) -> bool {
    filter_list
        .lines()
        .any(|line| line.split_whitespace().any(|token| token == "ddagrab"))
}

fn has_hevc_nvenc(encoder_list: &str) -> bool {
    encoder_list
        .lines()
        .any(|line| line.split_whitespace().any(|token| token == "hevc_nvenc"))
}

fn configure_style(context: &egui::Context) {
    let mut visuals = egui::Visuals::dark();
    visuals.panel_fill = egui::Color32::from_rgb(10, 15, 28);
    visuals.window_fill = egui::Color32::from_rgb(15, 23, 42);
    visuals.widgets.noninteractive.bg_fill = egui::Color32::from_rgb(15, 23, 42);
    context.set_visuals(visuals);
}

#[cfg(test)]
mod tests {
    use super::{has_ddagrab, has_hevc_nvenc};

    #[test]
    fn detects_the_explicit_hardware_encoder() {
        assert!(has_hevc_nvenc(
            " V..... hevc_nvenc NVIDIA NVENC hevc encoder"
        ));
    }

    #[test]
    fn does_not_accept_software_hevc_as_nvenc() {
        assert!(!has_hevc_nvenc(" V..... libx265 libx265 H.265 / HEVC"));
    }

    #[test]
    fn does_not_accept_an_encoder_name_that_only_contains_nvenc() {
        assert!(!has_hevc_nvenc(" V..... hevc_nvenc_fake encoder"));
    }

    #[test]
    fn detects_the_windows_capture_filter() {
        assert!(has_ddagrab(" .. ddagrab ->V Grab Windows Desktop images"));
    }

    #[test]
    fn does_not_accept_an_unrelated_filter_name() {
        assert!(!has_ddagrab(" .. ddagrab_fake ->V other filter"));
    }
}
