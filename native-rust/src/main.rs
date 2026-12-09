use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use eframe::egui;

mod signaling;

#[derive(Clone)]
struct ProbePeerConnectionHandler {
    gathering_complete: Arc<AtomicBool>,
    gathering_notify: Arc<tokio::sync::Notify>,
    connected: Arc<AtomicBool>,
    connected_notify: Arc<tokio::sync::Notify>,
    incoming_track: Option<
        tokio::sync::mpsc::UnboundedSender<
            Arc<dyn webrtc::media_stream::track_remote::TrackRemote>,
        >,
    >,
    incoming_video_track: Option<
        tokio::sync::mpsc::UnboundedSender<
            Arc<dyn webrtc::media_stream::track_remote::TrackRemote>,
        >,
    >,
    incoming_audio_track: Option<
        tokio::sync::mpsc::UnboundedSender<
            Arc<dyn webrtc::media_stream::track_remote::TrackRemote>,
        >,
    >,
}

impl ProbePeerConnectionHandler {
    fn new(
        incoming_track: Option<
            tokio::sync::mpsc::UnboundedSender<
                Arc<dyn webrtc::media_stream::track_remote::TrackRemote>,
            >,
        >,
    ) -> Self {
        Self {
            gathering_complete: Arc::new(AtomicBool::new(false)),
            gathering_notify: Arc::new(tokio::sync::Notify::new()),
            connected: Arc::new(AtomicBool::new(false)),
            connected_notify: Arc::new(tokio::sync::Notify::new()),
            incoming_track,
            incoming_video_track: None,
            incoming_audio_track: None,
        }
    }

    fn new_room(
        video_track: tokio::sync::mpsc::UnboundedSender<
            Arc<dyn webrtc::media_stream::track_remote::TrackRemote>,
        >,
        audio_track: tokio::sync::mpsc::UnboundedSender<
            Arc<dyn webrtc::media_stream::track_remote::TrackRemote>,
        >,
    ) -> Self {
        Self {
            gathering_complete: Arc::new(AtomicBool::new(false)),
            gathering_notify: Arc::new(tokio::sync::Notify::new()),
            connected: Arc::new(AtomicBool::new(false)),
            connected_notify: Arc::new(tokio::sync::Notify::new()),
            incoming_track: None,
            incoming_video_track: Some(video_track),
            incoming_audio_track: Some(audio_track),
        }
    }
}

#[async_trait::async_trait]
impl webrtc::peer_connection::PeerConnectionEventHandler for ProbePeerConnectionHandler {
    async fn on_ice_gathering_state_change(
        &self,
        state: webrtc::peer_connection::RTCIceGatheringState,
    ) {
        if state == webrtc::peer_connection::RTCIceGatheringState::Complete {
            self.gathering_complete.store(true, Ordering::SeqCst);
            self.gathering_notify.notify_one();
        }
    }

    async fn on_connection_state_change(
        &self,
        state: webrtc::peer_connection::RTCPeerConnectionState,
    ) {
        if state == webrtc::peer_connection::RTCPeerConnectionState::Connected {
            self.connected.store(true, Ordering::SeqCst);
            self.connected_notify.notify_one();
        }
    }

    async fn on_track(&self, track: Arc<dyn webrtc::media_stream::track_remote::TrackRemote>) {
        if let Some(incoming_track) = &self.incoming_track {
            if incoming_track.send(track).is_err() {
                eprintln!("WebRTC loopback probe could not pass the incoming track to the test.");
            }
        } else if let Some(incoming_video_track) = &self.incoming_video_track {
            let target = match track.kind().await {
                rtc::rtp_transceiver::rtp_sender::RtpCodecKind::Video => incoming_video_track,
                rtc::rtp_transceiver::rtp_sender::RtpCodecKind::Audio => {
                    if let Some(incoming_audio_track) = &self.incoming_audio_track {
                        incoming_audio_track
                    } else {
                        eprintln!("Native room audio track has no receiver.");
                        return;
                    }
                }
                _ => {
                    eprintln!("Native room received an unsupported media track.");
                    return;
                }
            };
            if target.send(track).is_err() {
                eprintln!("Native room could not pass a remote media track to its receiver.");
            }
        }
    }
}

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
    if std::env::args().any(|argument| argument == "--probe-webrtc-hevc") {
        return match verify_webrtc_hevc_offer() {
            Ok(details) => {
                println!("Native WebRTC HEVC offer verified: {details}");
                Ok(())
            }
            Err(error) => {
                eprintln!("Native WebRTC HEVC unavailable: {error}");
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

#[derive(Clone, Debug)]
enum AudioTestState {
    Idle,
    Running,
    Passed(String),
    Failed(String),
}

struct DecodedVideoFrame {
    rgba: Vec<u8>,
    size: [usize; 2],
}

struct StreamTogetherNativeApp {
    probe: Arc<Mutex<ProbeState>>,
    capture_test: Arc<Mutex<CaptureTestState>>,
    audio_test: Arc<Mutex<AudioTestState>>,
    room_id: String,
    display_name: String,
    room_role: signaling::PeerRole,
    room_status: Arc<Mutex<String>>,
    room_frame: Arc<Mutex<Option<DecodedVideoFrame>>>,
    room_texture: Option<egui::TextureHandle>,
    room_active: Arc<AtomicBool>,
    room_stop: Arc<AtomicBool>,
}

impl StreamTogetherNativeApp {
    fn new(context: &eframe::CreationContext<'_>) -> Self {
        configure_style(&context.egui_ctx);

        let probe = Arc::new(Mutex::new(ProbeState::Checking));
        let capture_test = Arc::new(Mutex::new(CaptureTestState::Idle));
        let audio_test = Arc::new(Mutex::new(AudioTestState::Idle));
        let room_status = Arc::new(Mutex::new("Not connected to a room.".to_owned()));
        let room_frame = Arc::new(Mutex::new(None));
        let room_active = Arc::new(AtomicBool::new(false));
        let room_stop = Arc::new(AtomicBool::new(false));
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
            audio_test,
            room_id: "native-room".to_owned(),
            display_name: "Viewer".to_owned(),
            room_role: signaling::PeerRole::Viewer,
            room_status,
            room_frame,
            room_texture: None,
            room_active,
            room_stop,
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
                ui.heading("Native room");
                ui.label("Use a native-only room ID. Choose the same room on two app instances, then use opposite roles.");
                ui.horizontal(|ui| {
                    ui.label("Room ID");
                    ui.text_edit_singleline(&mut self.room_id);
                });
                ui.horizontal(|ui| {
                    ui.label("Display name");
                    ui.text_edit_singleline(&mut self.display_name);
                });
                ui.horizontal(|ui| {
                    ui.radio_value(
                        &mut self.room_role,
                        signaling::PeerRole::Streamer,
                        "Streamer",
                    );
                    ui.radio_value(
                        &mut self.room_role,
                        signaling::PeerRole::Viewer,
                        "Viewer",
                    );
                });
                if self.room_role == signaling::PeerRole::Streamer {
                    ui.label("Joining as streamer starts primary-display and system-audio capture after a viewer connects. Video uses NVIDIA NVENC.");
                }

                if self.room_active.load(Ordering::SeqCst) {
                    if ui.button("Leave room").clicked() {
                        self.room_stop.store(true, Ordering::SeqCst);
                        set_room_status(&self.room_status, "Leaving room…");
                    }
                } else if ui
                    .button(if self.room_role == signaling::PeerRole::Streamer {
                        "Join and share screen"
                    } else {
                        "Join room"
                    })
                    .clicked()
                {
                    let room_id = self.room_id.trim().to_owned();
                    let display_name = self.display_name.trim().to_owned();
                    let role = self.room_role;
                    let validation = signaling::validate_room_id(&room_id).and_then(|_| {
                        if display_name.is_empty() || display_name.chars().count() > 30 {
                            Err("Display name must contain 1–30 characters.".to_owned())
                        } else {
                            Ok(())
                        }
                    });
                    match validation {
                        Ok(()) => {
                            self.room_stop.store(false, Ordering::SeqCst);
                            self.room_active.store(true, Ordering::SeqCst);
                            self.room_texture = None;
                            if let Ok(mut frame) = self.room_frame.lock() {
                                *frame = None;
                            }
                            set_room_status(&self.room_status, "Connecting to Firebase…");
                            start_room_presence(
                                room_id,
                                display_name,
                                role,
                                Arc::clone(&self.room_status),
                                Arc::clone(&self.room_frame),
                                Arc::clone(&self.room_active),
                                Arc::clone(&self.room_stop),
                                ui.ctx().clone(),
                            );
                        }
                        Err(error) => set_room_status(&self.room_status, &error),
                    }
                }

                let status = self
                    .room_status
                    .lock()
                    .map(|status| status.clone())
                    .unwrap_or_else(|error| format!("Could not read room status: {error}"));
                ui.label(status);
                let frame = self
                    .room_frame
                    .lock()
                    .ok()
                    .and_then(|mut frame| frame.take());
                if let Some(frame) = frame {
                    let image =
                        egui::ColorImage::from_rgba_unmultiplied(frame.size, &frame.rgba);
                    if let Some(texture) = self.room_texture.as_mut() {
                        texture.set(image, egui::TextureOptions::LINEAR);
                    } else {
                        self.room_texture = Some(ui.ctx().load_texture(
                            "native-room-video",
                            image,
                            egui::TextureOptions::LINEAR,
                        ));
                    }
                }
                if self.room_active.load(Ordering::SeqCst) {
                    if let Some(texture) = self.room_texture.as_ref() {
                        let source_size = texture.resolution_vec2();
                        let scale = (ui.available_width() / source_size.x)
                            .min(360.0 / source_size.y)
                            .min(1.0);
                        ui.image((texture.id(), source_size * scale));
                    }
                }
                ui.small("The viewer decodes H.265 with FFmpeg hardware auto-selection, renders a 720p preview, and plays system audio.");
            });

            ui.add_space(20.0);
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
                ui.heading("System audio loopback test");
                ui.label("Captures audio playing through the default Windows output device for three seconds. Samples are counted and discarded; they are not saved or sent.");

                let audio_state = match self.audio_test.lock() {
                    Ok(state) => state.clone(),
                    Err(error) => AudioTestState::Failed(format!(
                        "Could not read the audio test status: {error}"
                    )),
                };
                let is_running = matches!(audio_state, AudioTestState::Running);

                if ui
                    .add_enabled(
                        !is_running,
                        egui::Button::new("Run 3-second system audio test"),
                    )
                    .clicked()
                {
                    if let Ok(mut state) = self.audio_test.lock() {
                        *state = AudioTestState::Running;
                    }

                    let audio_result = Arc::clone(&self.audio_test);
                    let repaint = ui.ctx().clone();
                    std::thread::spawn(move || {
                        let state = match run_audio_loopback_test() {
                            Ok(details) => AudioTestState::Passed(details),
                            Err(error) => AudioTestState::Failed(error),
                        };
                        if let Ok(mut current) = audio_result.lock() {
                            *current = state;
                        }
                        repaint.request_repaint();
                    });
                }

                match audio_state {
                    AudioTestState::Idle => {}
                    AudioTestState::Running => {
                        ui.spinner();
                        ui.label("Capturing system audio through WASAPI loopback…");
                    }
                    AudioTestState::Passed(details) => {
                        ui.colored_label(egui::Color32::from_rgb(74, 222, 128), details);
                    }
                    AudioTestState::Failed(error) => {
                        ui.colored_label(egui::Color32::from_rgb(248, 113, 113), error);
                    }
                }
            });

            ui.add_space(20.0);
            ui.group(|ui| {
                ui.heading("Migration status");
                ui.label("Native rooms stream H.265 video through NVIDIA NVENC and system audio through G.722. Viewer video and audio playback use FFmpeg and WASAPI.");
                ui.label("The existing website remains unchanged and is not compatible with native app rooms.");
            });
        });
    }
}

impl Drop for StreamTogetherNativeApp {
    fn drop(&mut self) {
        self.room_stop.store(true, Ordering::SeqCst);
    }
}

fn start_room_presence(
    room_id: String,
    display_name: String,
    role: signaling::PeerRole,
    status: Arc<Mutex<String>>,
    room_frame: Arc<Mutex<Option<DecodedVideoFrame>>>,
    active: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    repaint: egui::Context,
) {
    std::thread::spawn(move || {
        let Some(runtime) = webrtc::runtime::default_runtime() else {
            set_room_status(&status, "No async runtime is available for room signaling.");
            active.store(false, Ordering::SeqCst);
            repaint.request_repaint();
            return;
        };
        let worker_runtime = Arc::clone(&runtime);
        runtime.block_on(Box::pin(async move {
            let uid = uuid::Uuid::new_v4().simple().to_string();
            let signaling = match signaling::FirebaseSignaling::new(room_id.clone(), uid.clone()) {
                Ok(signaling) => signaling,
                Err(error) => {
                    set_room_status(&status, &error);
                    active.store(false, Ordering::SeqCst);
                    repaint.request_repaint();
                    return;
                }
            };

            let heartbeat_error = Arc::new(Mutex::new(None));
            let heartbeat_signaling = signaling.clone();
            let heartbeat_display_name = display_name.clone();
            let heartbeat_stop = Arc::clone(&stop);
            let heartbeat_error_state = Arc::clone(&heartbeat_error);
            let heartbeat_status = Arc::clone(&status);
            let heartbeat_repaint = repaint.clone();
            let heartbeat_task = tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    if heartbeat_stop.load(Ordering::SeqCst) {
                        break;
                    }
                    if let Err(error) = heartbeat_signaling
                        .update_presence(&heartbeat_display_name, role)
                        .await
                    {
                        if let Ok(mut stored_error) = heartbeat_error_state.lock() {
                            *stored_error = Some(error.clone());
                        } else {
                            eprintln!("Could not store the room heartbeat error: {error}");
                        }
                        set_room_status(&heartbeat_status, &error);
                        heartbeat_repaint.request_repaint();
                        heartbeat_stop.store(true, Ordering::SeqCst);
                        break;
                    }
                }
            });

            let mut result = async {
                signaling.update_presence(&display_name, role).await?;

                while !stop.load(Ordering::SeqCst) {
                    let peers = signaling.peers().await?;
                    let others = peers
                        .into_iter()
                        .filter(|peer| peer.uid != uid && peer.role == role.opposite())
                        .collect::<Vec<_>>();
                    if let Some(remote) = others.first() {
                        let pair = signaling::pair_id(&uid, &remote.uid);
                        let (ice_servers, ice_mode) = signaling.ice_servers().await;
                        set_room_status(
                            &status,
                            &format!("Connecting to {}; {ice_mode}", remote.name),
                        );
                        repaint.request_repaint();
                        run_native_room_peer(
                            &signaling,
                            &pair,
                            role,
                            Arc::clone(&worker_runtime),
                            ice_servers,
                            &ice_mode,
                            Arc::clone(&status),
                            Arc::clone(&room_frame),
                            Arc::clone(&stop),
                            repaint.clone(),
                        )
                        .await?;
                        signaling.delete_pair(&pair).await?;
                        break;
                    }

                    let message = format!(
                        "Joined {room_id} as {}; waiting for a {}.",
                        role.as_str(),
                        role.opposite().as_str()
                    );
                    set_room_status(&status, &message);
                    repaint.request_repaint();

                    worker_runtime.sleep(Duration::from_secs(2)).await;
                }

                signaling.leave().await
            }
            .await;

            stop.store(true, Ordering::SeqCst);
            heartbeat_task.abort();
            if let Ok(mut stored_error) = heartbeat_error.lock() {
                if let Some(error) = stored_error.take() {
                    result = Err(error);
                }
            }

            match result {
                Ok(()) => set_room_status(&status, "Left room."),
                Err(error) => set_room_status(&status, &error),
            }
            active.store(false, Ordering::SeqCst);
            repaint.request_repaint();
        }));
    });
}

async fn run_native_room_peer(
    signaling: &signaling::FirebaseSignaling,
    pair_id: &str,
    role: signaling::PeerRole,
    runtime: Arc<dyn webrtc::runtime::Runtime>,
    ice_servers: Vec<rtc::peer_connection::transport::RTCIceServer>,
    ice_mode: &str,
    status: Arc<Mutex<String>>,
    room_frame: Arc<Mutex<Option<DecodedVideoFrame>>>,
    stop: Arc<AtomicBool>,
    repaint: egui::Context,
) -> Result<(), String> {
    let (incoming_video_sender, mut incoming_video_receiver) =
        tokio::sync::mpsc::unbounded_channel();
    let (incoming_audio_sender, mut incoming_audio_receiver) =
        tokio::sync::mpsc::unbounded_channel();
    let handler = Arc::new(ProbePeerConnectionHandler::new_room(
        incoming_video_sender,
        incoming_audio_sender,
    ));
    let connection =
        build_hevc_peer(Arc::clone(&runtime), Arc::clone(&handler), ice_servers).await?;
    let mut local_tracks = None;

    match role {
        signaling::PeerRole::Streamer => {
            let video_track = create_hevc_track()?;
            let video_sender = connection
                .add_track(Arc::clone(&video_track)
                    as Arc<dyn webrtc::media_stream::track_local::TrackLocal>)
                .await
                .map_err(|error| format!("Could not add the HEVC screen track: {error}"))?;
            let audio_track = create_g722_track()?;
            let audio_sender = connection
                .add_track(Arc::clone(&audio_track)
                    as Arc<dyn webrtc::media_stream::track_local::TrackLocal>)
                .await
                .map_err(|error| format!("Could not add the system audio track: {error}"))?;
            local_tracks = Some((video_track, video_sender, audio_track, audio_sender));

            let offer = connection
                .create_offer(None)
                .await
                .map_err(|error| format!("Could not create a room offer: {error}"))?;
            connection
                .set_local_description(offer)
                .await
                .map_err(|error| format!("Could not set the room offer: {error}"))?;
            wait_for_probe_event(
                &runtime,
                &handler.gathering_complete,
                &handler.gathering_notify,
                "room ICE gathering",
            )
            .await?;
            let offer = connection.local_description().await.ok_or_else(|| {
                "The room offer was not available after ICE gathering.".to_owned()
            })?;
            signaling
                .write_description(pair_id, "offer", &offer)
                .await?;
            set_room_status(
                &status,
                &format!("Offer sent; waiting for answer ({ice_mode})."),
            );
            repaint.request_repaint();

            loop {
                if stop.load(Ordering::SeqCst) {
                    connection
                        .close()
                        .await
                        .map_err(|error| format!("Could not close the room connection: {error}"))?;
                    return Ok(());
                }
                if let Some(answer) = signaling.read_description(pair_id, "answer").await? {
                    connection
                        .set_remote_description(answer)
                        .await
                        .map_err(|error| format!("Could not apply the room answer: {error}"))?;
                    break;
                }
                runtime.sleep(Duration::from_secs(1)).await;
            }
        }
        signaling::PeerRole::Viewer => {
            set_room_status(
                &status,
                &format!("Waiting for the streamer offer ({ice_mode})."),
            );
            repaint.request_repaint();
            let offer = loop {
                if stop.load(Ordering::SeqCst) {
                    connection
                        .close()
                        .await
                        .map_err(|error| format!("Could not close the room connection: {error}"))?;
                    return Ok(());
                }
                if let Some(offer) = signaling.read_description(pair_id, "offer").await? {
                    break offer;
                }
                runtime.sleep(Duration::from_secs(1)).await;
            };
            connection
                .set_remote_description(offer)
                .await
                .map_err(|error| format!("Could not apply the room offer: {error}"))?;
            let answer = connection
                .create_answer(None)
                .await
                .map_err(|error| format!("Could not create a room answer: {error}"))?;
            connection
                .set_local_description(answer)
                .await
                .map_err(|error| format!("Could not set the room answer: {error}"))?;
            wait_for_probe_event(
                &runtime,
                &handler.gathering_complete,
                &handler.gathering_notify,
                "room ICE gathering",
            )
            .await?;
            let answer = connection.local_description().await.ok_or_else(|| {
                "The room answer was not available after ICE gathering.".to_owned()
            })?;
            signaling
                .write_description(pair_id, "answer", &answer)
                .await?;
        }
    }

    wait_for_probe_event(
        &runtime,
        &handler.connected,
        &handler.connected_notify,
        "native peer connection",
    )
    .await?;
    set_room_status(&status, &format!("Native WebRTC connected ({ice_mode})."));
    repaint.request_repaint();

    let result = match role {
        signaling::PeerRole::Streamer => {
            let (video_track, video_sender, audio_track, audio_sender) =
                local_tracks.ok_or_else(|| "The streamer has no local media tracks.".to_owned())?;
            let video = run_screen_stream(
                video_track,
                video_sender,
                Arc::clone(&stop),
                Arc::clone(&status),
                repaint.clone(),
            );
            let audio = run_audio_stream(
                audio_track,
                audio_sender,
                Arc::clone(&stop),
                Arc::clone(&status),
                repaint.clone(),
            );
            let (video_result, audio_result) = tokio::join!(video, audio);
            video_result?;
            audio_result
        }
        signaling::PeerRole::Viewer => {
            let video = receive_video_packets(
                &mut incoming_video_receiver,
                Arc::clone(&stop),
                Arc::clone(&status),
                room_frame,
                repaint.clone(),
            );
            let audio = receive_audio_track(
                &mut incoming_audio_receiver,
                Arc::clone(&stop),
                status,
                repaint,
            );
            let (video_result, audio_result) = tokio::join!(video, audio);
            video_result?;
            audio_result
        }
    };

    connection
        .close()
        .await
        .map_err(|error| format!("Could not close the room connection: {error}"))?;
    result
}

fn create_g722_track()
-> Result<Arc<webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample>, String> {
    use rtc::peer_connection::configuration::media_engine::MIME_TYPE_G722;
    use rtc::rtp_transceiver::rtp_sender::{
        RTCRtpCodec, RTCRtpCodingParameters, RTCRtpEncodingParameters, RtpCodecKind,
    };
    use webrtc::media_stream::MediaStreamTrack;

    let track = webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample::new(
        Instant::now(),
        MediaStreamTrack::new(
            "stream-together".to_owned(),
            "system-audio".to_owned(),
            "System audio".to_owned(),
            RtpCodecKind::Audio,
            vec![RTCRtpEncodingParameters {
                rtp_coding_parameters: RTCRtpCodingParameters {
                    ssrc: Some(uuid::Uuid::new_v4().as_u128() as u32),
                    ..Default::default()
                },
                codec: RTCRtpCodec {
                    mime_type: MIME_TYPE_G722.to_owned(),
                    clock_rate: 8000,
                    channels: 0,
                    sdp_fmtp_line: String::new(),
                    rtcp_feedback: vec![],
                },
                ..Default::default()
            }],
        ),
    )
    .map_err(|error| format!("Could not create the system audio track: {error}"))?;
    Ok(Arc::new(track))
}

fn create_hevc_track()
-> Result<Arc<webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample>, String> {
    use rtc::peer_connection::configuration::media_engine::MIME_TYPE_HEVC;
    use rtc::rtp_transceiver::rtp_sender::{
        RTCRtpCodec, RTCRtpCodingParameters, RTCRtpEncodingParameters, RtpCodecKind,
    };
    use webrtc::media_stream::MediaStreamTrack;
    let track = webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample::new(
        Instant::now(),
        MediaStreamTrack::new(
            "stream-together".to_owned(),
            "hevc-video".to_owned(),
            "HEVC screen stream".to_owned(),
            RtpCodecKind::Video,
            vec![RTCRtpEncodingParameters {
                rtp_coding_parameters: RTCRtpCodingParameters {
                    ssrc: Some(uuid::Uuid::new_v4().as_u128() as u32),
                    ..Default::default()
                },
                codec: RTCRtpCodec {
                    mime_type: MIME_TYPE_HEVC.to_owned(),
                    clock_rate: 90_000,
                    channels: 0,
                    sdp_fmtp_line: String::new(),
                    rtcp_feedback: vec![],
                },
                ..Default::default()
            }],
        ),
    )
    .map_err(|error| format!("Could not create the HEVC screen track: {error}"))?;
    Ok(Arc::new(track))
}

async fn run_screen_stream(
    track: Arc<webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample>,
    sender: Arc<dyn webrtc::rtp_transceiver::RtpSender>,
    stop: Arc<AtomicBool>,
    status: Arc<Mutex<String>>,
    repaint: egui::Context,
) -> Result<(), String> {
    use std::io::BufReader;
    use std::process::Stdio;
    use webrtc::media_stream::Track;

    let payload_type = sender
        .get_parameters()
        .await
        .map_err(|error| format!("Could not inspect the HEVC sender codec: {error}"))?
        .rtp_parameters
        .codecs
        .first()
        .map(|codec| codec.payload_type)
        .ok_or_else(|| "No negotiated HEVC payload type is available.".to_owned())?;
    let ssrc = track
        .ssrcs()
        .await
        .first()
        .copied()
        .ok_or_else(|| "The HEVC screen track has no SSRC.".to_owned())?;
    let mut child = Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "ddagrab=framerate=30:draw_mouse=1",
            "-an",
            "-c:v",
            "hevc_nvenc",
            "-preset",
            "p1",
            "-tune",
            "ll",
            "-b:v",
            "6M",
            "-maxrate",
            "6M",
            "-bufsize",
            "2M",
            "-g",
            "60",
            "-bf",
            "0",
            "-f",
            "hevc",
            "pipe:1",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Could not start screen capture with hevc_nvenc: {error}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "FFmpeg did not provide an encoded-video stream.".to_owned())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "FFmpeg did not provide an error stream.".to_owned())?;
    let (sample_sender, mut sample_receiver) =
        tokio::sync::mpsc::channel::<Result<rtc::media::Sample, String>>(2);
    let reader_thread = std::thread::spawn(move || {
        let mut reader = rtc::media::io::h26x_reader::H26xSampleReader::new(
            BufReader::new(stdout),
            4_194_304,
            true,
        );
        loop {
            let result = reader
                .next_sample()
                .map(|hevc_sample| rtc::media::Sample {
                    data: hevc_sample.data,
                    timestamp: Instant::now(),
                    duration: if hevc_sample.timed {
                        Duration::from_millis(33)
                    } else {
                        Duration::ZERO
                    },
                    packet_timestamp: 0,
                    prev_dropped_packets: 0,
                    prev_padding_packets: 0,
                })
                .map_err(|error| format!("Could not parse an encoded HEVC frame: {error}"));
            let is_error = result.is_err();
            if sample_sender.blocking_send(result).is_err() || is_error {
                break;
            }
        }
    });
    let stderr_text = Arc::new(Mutex::new(String::new()));
    let stderr_copy = Arc::clone(&stderr_text);
    let stderr_thread = std::thread::spawn(move || {
        let mut stderr = stderr;
        match stderr_copy.lock() {
            Ok(mut text) => {
                if let Err(error) = std::io::Read::read_to_string(&mut stderr, &mut text) {
                    eprintln!("Could not read FFmpeg capture diagnostics: {error}");
                }
            }
            Err(error) => eprintln!("Could not lock FFmpeg capture diagnostics: {error}"),
        }
    });

    set_room_status(
        &status,
        "Capturing the primary display and streaming H.265 with NVENC.",
    );
    repaint.request_repaint();
    let mut frame_count = 0u64;
    let stream_result = loop {
        if stop.load(Ordering::SeqCst) {
            break Ok(());
        }
        match tokio::time::timeout(Duration::from_secs(1), sample_receiver.recv()).await {
            Ok(Some(Ok(sample))) => {
                if let Err(error) = track
                    .sample_writer(ssrc, payload_type)
                    .write_sample(&sample)
                    .await
                {
                    break Err(format!("Could not send an encoded HEVC frame: {error}"));
                }
                frame_count += 1;
                if frame_count % 30 == 0 {
                    set_room_status(
                        &status,
                        &format!("Streaming H.265/NVENC; sent {frame_count} frames."),
                    );
                    repaint.request_repaint();
                }
            }
            Ok(Some(Err(error))) => break Err(error),
            Ok(None) => {
                break Err("The FFmpeg screen-capture stream ended unexpectedly.".to_owned());
            }
            Err(_) => {}
        }
    };

    if stream_result.is_err() {
        stop.store(true, Ordering::SeqCst);
    }
    let process_result = match child.try_wait() {
        Ok(Some(exit)) => Ok(exit),
        Ok(None) => child
            .kill()
            .and_then(|_| child.wait())
            .map_err(|error| format!("Could not stop the FFmpeg capture process: {error}")),
        Err(error) => Err(format!(
            "Could not inspect the FFmpeg capture process: {error}"
        )),
    };
    reader_thread
        .join()
        .map_err(|_| "The HEVC frame reader thread failed.".to_owned())?;
    stderr_thread
        .join()
        .map_err(|_| "The FFmpeg diagnostics reader thread failed.".to_owned())?;

    let stderr_output = stderr_text
        .lock()
        .map(|text| text.trim().to_owned())
        .unwrap_or_else(|error| format!("Could not read FFmpeg diagnostics: {error}"));
    let exit = process_result?;
    if !exit.success() && !stop.load(Ordering::SeqCst) {
        return Err(format!("FFmpeg capture failed: {stderr_output}"));
    }
    stream_result
}

async fn run_audio_stream(
    track: Arc<webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample>,
    sender: Arc<dyn webrtc::rtp_transceiver::RtpSender>,
    stop: Arc<AtomicBool>,
    status: Arc<Mutex<String>>,
    repaint: egui::Context,
) -> Result<(), String> {
    use std::io::{BufReader, Read, Write};
    use std::process::Stdio;
    use webrtc::media_stream::Track;

    let payload_type = sender
        .get_parameters()
        .await
        .map_err(|error| format!("Could not inspect the G.722 sender codec: {error}"))?
        .rtp_parameters
        .codecs
        .first()
        .map(|codec| codec.payload_type)
        .ok_or_else(|| "No negotiated G.722 payload type is available.".to_owned())?;
    let ssrc = track
        .ssrcs()
        .await
        .first()
        .copied()
        .ok_or_else(|| "The system audio track has no SSRC.".to_owned())?;
    let mut child = Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "f32le",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-i",
            "pipe:0",
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "g722",
            "-flush_packets",
            "1",
            "-f",
            "g722",
            "pipe:1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Could not start the G.722 audio encoder: {error}"))?;
    let encoder_stdin = child
        .stdin
        .take()
        .ok_or_else(|| "FFmpeg did not provide an audio encoder input stream.".to_owned())?;
    let encoder_stdout = child
        .stdout
        .take()
        .ok_or_else(|| "FFmpeg did not provide an encoded audio stream.".to_owned())?;
    let encoder_stderr = child
        .stderr
        .take()
        .ok_or_else(|| "FFmpeg did not provide audio encoder diagnostics.".to_owned())?;
    let (pcm_sender, pcm_receiver) = std::sync::mpsc::sync_channel::<Vec<u8>>(8);
    let (capture_error_sender, capture_error_receiver) = std::sync::mpsc::channel::<String>();
    let capture_stop = Arc::clone(&stop);
    let capture_thread = std::thread::spawn(move || {
        if let Err(error) = run_wasapi_loopback_capture(capture_stop, pcm_sender) {
            let _ = capture_error_sender.send(error);
        }
    });
    let (encoder_error_sender, encoder_error_receiver) = std::sync::mpsc::channel::<String>();
    let writer_thread = std::thread::spawn(move || {
        let mut stdin = encoder_stdin;
        while let Ok(pcm) = pcm_receiver.recv() {
            if let Err(error) = stdin.write_all(&pcm) {
                let _ = encoder_error_sender
                    .send(format!("Could not feed system audio to FFmpeg: {error}"));
                break;
            }
        }
    });
    let (sample_sender, mut sample_receiver) =
        tokio::sync::mpsc::channel::<Result<rtc::media::Sample, String>>(8);
    let reader_thread = std::thread::spawn(move || {
        let mut stdout = BufReader::new(encoder_stdout);
        loop {
            let mut data = vec![0; 160];
            match stdout.read_exact(&mut data) {
                Ok(()) => {
                    let sample = rtc::media::Sample {
                        data: data.into(),
                        timestamp: Instant::now(),
                        duration: Duration::from_millis(20),
                        packet_timestamp: 0,
                        prev_dropped_packets: 0,
                        prev_padding_packets: 0,
                    };
                    if sample_sender.blocking_send(Ok(sample)).is_err() {
                        break;
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
                Err(error) => {
                    let _ = sample_sender
                        .blocking_send(Err(format!("Could not read encoded G.722 audio: {error}")));
                    break;
                }
            }
        }
    });
    let stderr_text = Arc::new(Mutex::new(String::new()));
    let stderr_copy = Arc::clone(&stderr_text);
    let stderr_thread = std::thread::spawn(move || {
        let mut stderr = encoder_stderr;
        match stderr_copy.lock() {
            Ok(mut text) => {
                if let Err(error) = stderr.read_to_string(&mut text) {
                    eprintln!("Could not read FFmpeg audio encoder diagnostics: {error}");
                }
            }
            Err(error) => eprintln!("Could not lock FFmpeg audio encoder diagnostics: {error}"),
        }
    });

    set_room_status(&status, "Capturing system audio and streaming G.722.");
    repaint.request_repaint();
    let stream_result = loop {
        if stop.load(Ordering::SeqCst) {
            break Ok(());
        }
        if let Ok(error) = capture_error_receiver.try_recv() {
            break Err(error);
        }
        if let Ok(error) = encoder_error_receiver.try_recv() {
            break Err(error);
        }
        match child.try_wait() {
            Ok(Some(exit)) => break Err(format!("The G.722 encoder exited unexpectedly: {exit}")),
            Ok(None) => {}
            Err(error) => break Err(format!("Could not inspect the G.722 encoder: {error}")),
        }
        match tokio::time::timeout(Duration::from_millis(100), sample_receiver.recv()).await {
            Ok(Some(Ok(sample))) => {
                if let Err(error) = track
                    .sample_writer(ssrc, payload_type)
                    .write_sample(&sample)
                    .await
                {
                    break Err(format!("Could not send encoded system audio: {error}"));
                }
            }
            Ok(Some(Err(error))) => break Err(error),
            Ok(None) => break Err("The G.722 encoder stream ended unexpectedly.".to_owned()),
            Err(_) => {}
        }
    };

    if stream_result.is_err() {
        stop.store(true, Ordering::SeqCst);
    }
    let process_result = match child.try_wait() {
        Ok(Some(exit)) => Ok(exit),
        Ok(None) => child
            .kill()
            .and_then(|_| child.wait())
            .map_err(|error| format!("Could not stop the G.722 audio encoder: {error}")),
        Err(error) => Err(format!(
            "Could not inspect the G.722 audio encoder: {error}"
        )),
    };
    capture_thread
        .join()
        .map_err(|_| "The WASAPI loopback capture thread failed.".to_owned())?;
    writer_thread
        .join()
        .map_err(|_| "The G.722 encoder input thread failed.".to_owned())?;
    reader_thread
        .join()
        .map_err(|_| "The G.722 encoder output thread failed.".to_owned())?;
    stderr_thread
        .join()
        .map_err(|_| "The G.722 encoder diagnostics thread failed.".to_owned())?;

    let stderr_output = stderr_text
        .lock()
        .map(|text| text.trim().to_owned())
        .unwrap_or_else(|error| format!("Could not read G.722 encoder diagnostics: {error}"));
    let exit = process_result?;
    if !exit.success() && !stop.load(Ordering::SeqCst) {
        return Err(format!(
            "FFmpeg G.722 audio encoding failed: {stderr_output}"
        ));
    }
    stream_result
}

fn run_wasapi_loopback_capture(
    stop: Arc<AtomicBool>,
    pcm_sender: std::sync::mpsc::SyncSender<Vec<u8>>,
) -> Result<(), String> {
    wasapi::initialize_mta()
        .ok()
        .map_err(|error| format!("Could not initialize Windows audio capture: {error}"))?;
    let enumerator = wasapi::DeviceEnumerator::new()
        .map_err(|error| format!("Could not enumerate Windows audio devices: {error}"))?;
    let device = enumerator
        .get_default_device(wasapi::Direction::Render)
        .map_err(|error| format!("Could not find the default audio output device: {error}"))?;
    let mut audio_client = device
        .get_iaudioclient()
        .map_err(|error| format!("Could not create the WASAPI audio client: {error}"))?;
    let desired_format =
        wasapi::WaveFormat::new(32, 32, wasapi::SampleType::Float, 48_000, 2, None);
    let (_, minimum_period) = audio_client
        .get_device_period()
        .map_err(|error| format!("Could not query the audio device period: {error}"))?;
    audio_client
        .initialize_client(
            &desired_format,
            wasapi::Direction::Capture,
            wasapi::StreamMode::EventsShared {
                autoconvert: true,
                buffer_duration_hns: minimum_period,
            },
            None,
        )
        .map_err(|error| format!("Could not initialize WASAPI loopback capture: {error}"))?;
    let event = audio_client
        .set_get_eventhandle()
        .map_err(|error| format!("Could not create the audio capture event: {error}"))?;
    let capture_client = audio_client
        .get_audiocaptureclient()
        .map_err(|error| format!("Could not create the audio capture stream: {error}"))?;
    audio_client
        .start_stream()
        .map_err(|error| format!("Could not start WASAPI loopback capture: {error}"))?;

    let capture_result: Result<(), String> = (|| {
        let mut sample_queue = std::collections::VecDeque::new();
        while !stop.load(Ordering::SeqCst) {
            capture_client
                .read_from_device_to_deque(&mut sample_queue)
                .map_err(|error| format!("Could not read system audio samples: {error}"))?;
            let chunk_size = sample_queue.len() / 8 * 8;
            if chunk_size > 0 {
                let chunk = sample_queue.drain(..chunk_size).collect::<Vec<_>>();
                pcm_sender.send(chunk).map_err(|_| {
                    "The G.722 encoder stopped accepting captured audio.".to_owned()
                })?;
            }
            if !stop.load(Ordering::SeqCst) {
                event.wait_for_event(100).map_err(|error| {
                    format!("Could not wait for the next system audio buffer: {error}")
                })?;
            }
        }
        Ok(())
    })();
    let stop_result = audio_client.stop_stream();
    capture_result?;
    stop_result.map_err(|error| format!("Could not stop WASAPI loopback capture: {error}"))
}

async fn receive_audio_track(
    incoming_receiver: &mut tokio::sync::mpsc::UnboundedReceiver<
        Arc<dyn webrtc::media_stream::track_remote::TrackRemote>,
    >,
    stop: Arc<AtomicBool>,
    status: Arc<Mutex<String>>,
    repaint: egui::Context,
) -> Result<(), String> {
    use std::io::{Read, Write};
    use std::process::Stdio;
    use webrtc::media_stream::track_remote::TrackRemoteEvent;

    let track = tokio::time::timeout(Duration::from_secs(30), incoming_receiver.recv())
        .await
        .map_err(|_| "Timed out waiting for the incoming system audio track.".to_owned())?
        .ok_or_else(|| "The incoming system audio track channel closed.".to_owned())?;
    let mut decoder = Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "g722",
            "-i",
            "pipe:0",
            "-f",
            "s16le",
            "-ar",
            "48000",
            "-ac",
            "2",
            "pipe:1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Could not start the G.722 audio decoder: {error}"))?;
    let decoder_stdin = decoder
        .stdin
        .take()
        .ok_or_else(|| "FFmpeg did not provide an audio decoder input stream.".to_owned())?;
    let decoder_stdout = decoder
        .stdout
        .take()
        .ok_or_else(|| "FFmpeg did not provide decoded audio.".to_owned())?;
    let mut decoder_stderr = decoder
        .stderr
        .take()
        .ok_or_else(|| "FFmpeg did not provide audio decoder diagnostics.".to_owned())?;
    let (audio_sender, audio_receiver) = std::sync::mpsc::sync_channel::<Vec<u8>>(8);
    let (decoder_error_sender, decoder_error_receiver) = std::sync::mpsc::channel::<String>();
    let writer_thread = std::thread::spawn(move || {
        let mut stdin = decoder_stdin;
        while let Ok(packet) = audio_receiver.recv() {
            if let Err(error) = stdin.write_all(&packet) {
                let _ =
                    decoder_error_sender.send(format!("Could not feed G.722 to FFmpeg: {error}"));
                break;
            }
        }
    });
    let (pcm_sender, pcm_receiver) = std::sync::mpsc::sync_channel::<Vec<u8>>(16);
    let pcm_reader_thread = std::thread::spawn(move || {
        let mut stdout = decoder_stdout;
        loop {
            let mut pcm = vec![0; 3_840];
            match stdout.read_exact(&mut pcm) {
                Ok(()) => {
                    if pcm_sender.send(pcm).is_err() {
                        break;
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
                Err(error) => {
                    eprintln!("Could not read decoded system audio: {error}");
                    break;
                }
            }
        }
    });
    let playback_stop = Arc::clone(&stop);
    let playback_thread =
        std::thread::spawn(move || run_wasapi_playback(pcm_receiver, playback_stop));
    let stderr_text = Arc::new(Mutex::new(String::new()));
    let stderr_copy = Arc::clone(&stderr_text);
    let stderr_thread = std::thread::spawn(move || match stderr_copy.lock() {
        Ok(mut text) => {
            if let Err(error) = decoder_stderr.read_to_string(&mut text) {
                eprintln!("Could not read FFmpeg audio decoder diagnostics: {error}");
            }
        }
        Err(error) => eprintln!("Could not lock FFmpeg audio decoder diagnostics: {error}"),
    });

    set_room_status(&status, "Receiving and playing system audio.");
    repaint.request_repaint();
    let receive_result = loop {
        if stop.load(Ordering::SeqCst) {
            break Ok(());
        }
        if let Ok(error) = decoder_error_receiver.try_recv() {
            break Err(error);
        }
        match decoder.try_wait() {
            Ok(Some(exit)) => {
                break Err(format!(
                    "The G.722 audio decoder exited unexpectedly: {exit}"
                ));
            }
            Ok(None) => {}
            Err(error) => {
                break Err(format!(
                    "Could not inspect the G.722 audio decoder: {error}"
                ));
            }
        }
        match tokio::time::timeout(Duration::from_millis(100), track.poll()).await {
            Ok(Some(TrackRemoteEvent::OnRtpPacket(packet))) => {
                if audio_sender.send(packet.payload.to_vec()).is_err() {
                    break Err("The audio decoder stopped accepting G.722 packets.".to_owned());
                }
            }
            Ok(Some(TrackRemoteEvent::OnError)) => {
                break Err("The remote system audio track reported an RTP error.".to_owned());
            }
            Ok(None) => break Err("The remote system audio track ended.".to_owned()),
            Ok(Some(_)) | Err(_) => {}
        }
    };

    if receive_result.is_err() {
        stop.store(true, Ordering::SeqCst);
    }
    drop(audio_sender);
    let process_result = match decoder.try_wait() {
        Ok(Some(exit)) => Ok(exit),
        Ok(None) => decoder
            .kill()
            .and_then(|_| decoder.wait())
            .map_err(|error| format!("Could not stop the G.722 audio decoder: {error}")),
        Err(error) => Err(format!(
            "Could not inspect the G.722 audio decoder: {error}"
        )),
    };
    writer_thread
        .join()
        .map_err(|_| "The G.722 decoder input thread failed.".to_owned())?;
    pcm_reader_thread
        .join()
        .map_err(|_| "The decoded audio reader thread failed.".to_owned())?;
    let playback_result = playback_thread
        .join()
        .map_err(|_| "The WASAPI playback thread failed.".to_owned())?;
    stderr_thread
        .join()
        .map_err(|_| "The audio decoder diagnostics thread failed.".to_owned())?;

    let stderr_output = stderr_text
        .lock()
        .map(|text| text.trim().to_owned())
        .unwrap_or_else(|error| format!("Could not read audio decoder diagnostics: {error}"));
    let exit = process_result?;
    if !exit.success() && !stop.load(Ordering::SeqCst) {
        return Err(format!("FFmpeg G.722 decoding failed: {stderr_output}"));
    }
    playback_result?;
    receive_result
}

fn run_wasapi_playback(
    pcm_receiver: std::sync::mpsc::Receiver<Vec<u8>>,
    stop: Arc<AtomicBool>,
) -> Result<(), String> {
    use std::collections::VecDeque;

    wasapi::initialize_mta()
        .ok()
        .map_err(|error| format!("Could not initialize Windows audio playback: {error}"))?;
    let enumerator = wasapi::DeviceEnumerator::new()
        .map_err(|error| format!("Could not enumerate Windows audio devices: {error}"))?;
    let device = enumerator
        .get_default_device(wasapi::Direction::Render)
        .map_err(|error| format!("Could not find the default audio output device: {error}"))?;
    let mut audio_client = device
        .get_iaudioclient()
        .map_err(|error| format!("Could not create the WASAPI audio client: {error}"))?;
    let desired_format = wasapi::WaveFormat::new(16, 16, wasapi::SampleType::Int, 48_000, 2, None);
    let block_align = desired_format.get_blockalign() as usize;
    let (_, minimum_period) = audio_client
        .get_device_period()
        .map_err(|error| format!("Could not query the audio device period: {error}"))?;
    audio_client
        .initialize_client(
            &desired_format,
            wasapi::Direction::Render,
            wasapi::StreamMode::EventsShared {
                autoconvert: true,
                buffer_duration_hns: minimum_period,
            },
            None,
        )
        .map_err(|error| format!("Could not initialize WASAPI audio playback: {error}"))?;
    let event = audio_client
        .set_get_eventhandle()
        .map_err(|error| format!("Could not create the audio playback event: {error}"))?;
    let render_client = audio_client
        .get_audiorenderclient()
        .map_err(|error| format!("Could not create the audio render stream: {error}"))?;
    let mut sample_queue = VecDeque::new();
    let buffer_frames = audio_client
        .get_buffer_size()
        .map_err(|error| format!("Could not get the audio playback buffer size: {error}"))?;
    let initial_silence = vec![0; buffer_frames as usize * block_align];
    render_client
        .write_to_device(&initial_silence, None)
        .map_err(|error| format!("Could not prime the WASAPI playback buffer: {error}"))?;
    audio_client
        .start_stream()
        .map_err(|error| format!("Could not start WASAPI audio playback: {error}"))?;

    let playback_result: Result<(), String> = (|| {
        while !stop.load(Ordering::SeqCst) {
            let frames = audio_client
                .get_available_space_in_frames()
                .map_err(|error| format!("Could not query the playback buffer: {error}"))?;
            let required_bytes = frames as usize * block_align;
            while sample_queue.len() < required_bytes {
                match pcm_receiver.try_recv() {
                    Ok(pcm) => sample_queue.extend(pcm),
                    Err(std::sync::mpsc::TryRecvError::Empty) => break,
                    Err(std::sync::mpsc::TryRecvError::Disconnected) => break,
                }
            }
            if sample_queue.len() < required_bytes {
                sample_queue.resize(required_bytes, 0);
            }
            render_client
                .write_to_device_from_deque(frames as usize, &mut sample_queue, None)
                .map_err(|error| format!("Could not play received system audio: {error}"))?;
            if !stop.load(Ordering::SeqCst) {
                event.wait_for_event(100).map_err(|error| {
                    format!("Could not wait for the next audio playback buffer: {error}")
                })?;
            }
        }
        Ok(())
    })();
    let stop_result = audio_client.stop_stream();
    playback_result?;
    stop_result.map_err(|error| format!("Could not stop WASAPI audio playback: {error}"))
}

async fn receive_video_packets(
    incoming_receiver: &mut tokio::sync::mpsc::UnboundedReceiver<
        Arc<dyn webrtc::media_stream::track_remote::TrackRemote>,
    >,
    stop: Arc<AtomicBool>,
    status: Arc<Mutex<String>>,
    room_frame: Arc<Mutex<Option<DecodedVideoFrame>>>,
    repaint: egui::Context,
) -> Result<(), String> {
    use std::io::{Read, Write};
    use std::process::Stdio;
    use webrtc::media_stream::track_remote::TrackRemoteEvent;

    let track = tokio::time::timeout(Duration::from_secs(30), incoming_receiver.recv())
        .await
        .map_err(|_| "Timed out waiting for the incoming screen track.".to_owned())?
        .ok_or_else(|| "The incoming screen track channel closed.".to_owned())?;
    let mut decoder = Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-hwaccel",
            "auto",
            "-f",
            "hevc",
            "-i",
            "pipe:0",
            "-vf",
            "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=rgba",
            "-f",
            "rawvideo",
            "pipe:1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Could not start the FFmpeg HEVC decoder: {error}"))?;
    let decoder_stdin = decoder
        .stdin
        .take()
        .ok_or_else(|| "FFmpeg did not provide a decoder input stream.".to_owned())?;
    let decoder_stdout = decoder
        .stdout
        .take()
        .ok_or_else(|| "FFmpeg did not provide a decoded-video stream.".to_owned())?;
    let mut decoder_stderr = decoder
        .stderr
        .take()
        .ok_or_else(|| "FFmpeg did not provide a decoder diagnostics stream.".to_owned())?;
    let (decoder_input_sender, decoder_input_receiver) =
        std::sync::mpsc::sync_channel::<Vec<u8>>(4);
    let (decoder_error_sender, decoder_error_receiver) = std::sync::mpsc::channel::<String>();
    let writer_thread = std::thread::spawn(move || {
        let mut decoder_stdin = decoder_stdin;
        while let Ok(frame) = decoder_input_receiver.recv() {
            if let Err(error) = decoder_stdin.write_all(&frame) {
                let _ =
                    decoder_error_sender.send(format!("Could not feed HEVC to FFmpeg: {error}"));
                break;
            }
        }
    });
    let frame_state = Arc::clone(&room_frame);
    let frame_repaint = repaint.clone();
    let frame_thread = std::thread::spawn(move || {
        const FRAME_WIDTH: usize = 1280;
        const FRAME_HEIGHT: usize = 720;
        let mut stdout = decoder_stdout;
        loop {
            let mut rgba = vec![0; FRAME_WIDTH * FRAME_HEIGHT * 4];
            match stdout.read_exact(&mut rgba) {
                Ok(()) => {
                    if let Ok(mut frame) = frame_state.lock() {
                        *frame = Some(DecodedVideoFrame {
                            rgba,
                            size: [FRAME_WIDTH, FRAME_HEIGHT],
                        });
                    }
                    frame_repaint.request_repaint();
                }
                Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
                Err(error) => {
                    eprintln!("Could not read decoded video frame: {error}");
                    break;
                }
            }
        }
    });
    let stderr_text = Arc::new(Mutex::new(String::new()));
    let stderr_copy = Arc::clone(&stderr_text);
    let stderr_thread = std::thread::spawn(move || match stderr_copy.lock() {
        Ok(mut text) => {
            if let Err(error) = decoder_stderr.read_to_string(&mut text) {
                eprintln!("Could not read FFmpeg decoder diagnostics: {error}");
            }
        }
        Err(error) => eprintln!("Could not lock FFmpeg decoder diagnostics: {error}"),
    });

    set_room_status(
        &status,
        "Receiving H.265; initializing the FFmpeg viewer decoder.",
    );
    repaint.request_repaint();
    let mut assembler = H265RtpAssembler::default();
    let mut total_bytes = 0u64;
    let mut packet_count = 0u64;
    let mut last_report = Instant::now();

    let receive_result = loop {
        if stop.load(Ordering::SeqCst) {
            break Ok(());
        }
        if let Ok(error) = decoder_error_receiver.try_recv() {
            break Err(error);
        }
        match decoder.try_wait() {
            Ok(Some(exit)) => {
                break Err(format!(
                    "The FFmpeg viewer decoder exited unexpectedly: {exit}"
                ));
            }
            Ok(None) => {}
            Err(error) => break Err(format!("Could not inspect the FFmpeg decoder: {error}")),
        }
        match tokio::time::timeout(Duration::from_secs(1), track.poll()).await {
            Ok(Some(TrackRemoteEvent::OnRtpPacket(packet))) => {
                total_bytes += packet.payload.len() as u64;
                packet_count += 1;
                match assembler.push(&packet) {
                    Ok(Some(frame)) => {
                        if decoder_input_sender.send(frame).is_err() {
                            break Err(
                                "The FFmpeg viewer decoder stopped accepting video.".to_owned()
                            );
                        }
                    }
                    Ok(None) => {}
                    Err(error) => break Err(error),
                }
            }
            Ok(Some(TrackRemoteEvent::OnError)) => {
                break Err("The remote screen track reported an RTP error.".to_owned());
            }
            Ok(None) => break Err("The remote screen track ended.".to_owned()),
            Ok(Some(_)) | Err(_) => {}
        }
        if last_report.elapsed() >= Duration::from_secs(2) {
            set_room_status(
                &status,
                &format!(
                    "Receiving and decoding H.265 ({packet_count} RTP packets, {total_bytes} bytes)."
                ),
            );
            repaint.request_repaint();
            last_report = Instant::now();
        }
    };

    if receive_result.is_err() {
        stop.store(true, Ordering::SeqCst);
    }
    drop(decoder_input_sender);
    let process_result = match decoder.try_wait() {
        Ok(Some(exit)) => Ok(exit),
        Ok(None) => decoder
            .kill()
            .and_then(|_| decoder.wait())
            .map_err(|error| format!("Could not stop the FFmpeg viewer decoder: {error}")),
        Err(error) => Err(format!(
            "Could not inspect the FFmpeg viewer decoder: {error}"
        )),
    };
    writer_thread
        .join()
        .map_err(|_| "The FFmpeg decoder input thread failed.".to_owned())?;
    frame_thread
        .join()
        .map_err(|_| "The decoded-video frame thread failed.".to_owned())?;
    stderr_thread
        .join()
        .map_err(|_| "The FFmpeg decoder diagnostics thread failed.".to_owned())?;
    if let Ok(mut frame) = room_frame.lock() {
        *frame = None;
    }

    let stderr_output = stderr_text
        .lock()
        .map(|text| text.trim().to_owned())
        .unwrap_or_else(|error| format!("Could not read FFmpeg decoder diagnostics: {error}"));
    let exit = process_result?;
    if !exit.success() && !stop.load(Ordering::SeqCst) {
        return Err(format!("FFmpeg HEVC decoding failed: {stderr_output}"));
    }
    receive_result
}

#[derive(Default)]
struct H265RtpAssembler {
    timestamp: Option<u32>,
    last_sequence: Option<u16>,
    frame: Vec<u8>,
    fragment: Option<Vec<u8>>,
}

impl H265RtpAssembler {
    fn push(&mut self, packet: &rtc::rtp::Packet) -> Result<Option<Vec<u8>>, String> {
        const ANNEX_B_START_CODE: [u8; 4] = [0, 0, 0, 1];
        let payload = packet.payload.as_ref();
        if payload.len() < 2 {
            return Err("Received a truncated HEVC RTP payload.".to_owned());
        }

        if self
            .last_sequence
            .is_some_and(|last| packet.header.sequence_number != last.wrapping_add(1))
        {
            self.frame.clear();
            self.fragment = None;
        }
        self.last_sequence = Some(packet.header.sequence_number);

        if self.timestamp != Some(packet.header.timestamp) {
            self.timestamp = Some(packet.header.timestamp);
            self.frame.clear();
            self.fragment = None;
        }
        let nal_type = (payload[0] >> 1) & 0x3f;
        match nal_type {
            49 => {
                if payload.len() < 4 {
                    return Err("Received a truncated HEVC fragmentation unit.".to_owned());
                }
                let fragment_header = payload[2];
                let is_start = fragment_header & 0x80 != 0;
                let is_end = fragment_header & 0x40 != 0;
                if is_start {
                    if self.fragment.is_some() {
                        return Err("Received a nested HEVC fragmentation unit.".to_owned());
                    }
                    let mut fragment = Vec::with_capacity(payload.len() + 4);
                    fragment.extend_from_slice(&ANNEX_B_START_CODE);
                    fragment.push((payload[0] & 0x81) | ((fragment_header & 0x3f) << 1));
                    fragment.push(payload[1]);
                    fragment.extend_from_slice(&payload[3..]);
                    self.fragment = Some(fragment);
                } else {
                    let Some(fragment) = self.fragment.as_mut() else {
                        return Ok(None);
                    };
                    fragment.extend_from_slice(&payload[3..]);
                }
                if is_end {
                    if let Some(fragment) = self.fragment.take() {
                        self.frame.extend_from_slice(&fragment);
                    }
                }
            }
            48 => {
                let mut index = 2;
                while index + 2 <= payload.len() {
                    let nal_length =
                        u16::from_be_bytes([payload[index], payload[index + 1]]) as usize;
                    index += 2;
                    if nal_length == 0 || index + nal_length > payload.len() {
                        return Err("Received a malformed HEVC aggregation packet.".to_owned());
                    }
                    self.frame.extend_from_slice(&ANNEX_B_START_CODE);
                    self.frame
                        .extend_from_slice(&payload[index..index + nal_length]);
                    index += nal_length;
                }
                if index != payload.len() {
                    return Err("Received a truncated HEVC aggregation packet.".to_owned());
                }
            }
            50 => return Err("HEVC PACI packets are not supported.".to_owned()),
            _ => {
                self.frame.extend_from_slice(&ANNEX_B_START_CODE);
                self.frame.extend_from_slice(payload);
            }
        }

        if packet.header.marker {
            if self.fragment.is_some() {
                return Err(
                    "An HEVC frame ended before its fragmentation unit completed.".to_owned(),
                );
            }
            let frame = std::mem::take(&mut self.frame);
            self.timestamp = None;
            if !frame.is_empty() {
                return Ok(Some(frame));
            }
        }
        Ok(None)
    }
}

fn set_room_status(status: &Arc<Mutex<String>>, message: &str) {
    if let Ok(mut current) = status.lock() {
        *current = message.to_owned();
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

fn verify_webrtc_hevc_offer() -> Result<String, String> {
    let runtime = webrtc::runtime::default_runtime()
        .ok_or_else(|| "No WebRTC runtime feature is enabled.".to_owned())?;
    let peer_runtime = Arc::clone(&runtime);
    let (result_sender, result_receiver) = std::sync::mpsc::channel();
    runtime.block_on(Box::pin(async move {
        let result = create_hevc_offer(peer_runtime).await;
        let _ = result_sender.send(result);
    }));

    result_receiver
        .recv()
        .map_err(|error| format!("WebRTC offer probe did not return a result: {error}"))?
}

async fn create_hevc_offer(runtime: Arc<dyn webrtc::runtime::Runtime>) -> Result<String, String> {
    use rtc::peer_connection::configuration::media_engine::MIME_TYPE_HEVC;
    use rtc::rtp_transceiver::rtp_sender::{
        RTCRtpCodec, RTCRtpCodingParameters, RTCRtpEncodingParameters, RtpCodecKind,
    };
    use webrtc::media_stream::track_local::TrackLocal;
    use webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample;
    use webrtc::media_stream::track_remote::TrackRemoteEvent;
    use webrtc::media_stream::{MediaStreamTrack, Track};

    let codec = RTCRtpCodec {
        mime_type: MIME_TYPE_HEVC.to_owned(),
        clock_rate: 90_000,
        channels: 0,
        sdp_fmtp_line: String::new(),
        rtcp_feedback: vec![],
    };
    let (incoming_track_sender, mut incoming_track_receiver) =
        tokio::sync::mpsc::unbounded_channel();
    let offer_handler = Arc::new(ProbePeerConnectionHandler::new(None));
    let answer_handler = Arc::new(ProbePeerConnectionHandler::new(Some(incoming_track_sender)));
    let offerer =
        build_hevc_peer(Arc::clone(&runtime), Arc::clone(&offer_handler), Vec::new()).await?;
    let answerer = build_hevc_peer(
        Arc::clone(&runtime),
        Arc::clone(&answer_handler),
        Vec::new(),
    )
    .await?;
    let track = Arc::new(
        TrackLocalStaticSample::new(
            Instant::now(),
            MediaStreamTrack::new(
                "stream-together".to_owned(),
                "hevc-video".to_owned(),
                "HEVC screen stream".to_owned(),
                RtpCodecKind::Video,
                vec![RTCRtpEncodingParameters {
                    rtp_coding_parameters: RTCRtpCodingParameters {
                        ssrc: Some(1_234_567),
                        ..Default::default()
                    },
                    codec,
                    ..Default::default()
                }],
            ),
        )
        .map_err(|error| format!("Could not create the static sample track: {error}"))?,
    );
    let sender = offerer
        .add_track(Arc::clone(&track) as Arc<dyn TrackLocal>)
        .await
        .map_err(|error| format!("Could not add the HEVC media track: {error}"))?;

    let offer = offerer
        .create_offer(None)
        .await
        .map_err(|error| format!("Could not create the HEVC SDP offer: {error}"))?;
    offerer
        .set_local_description(offer)
        .await
        .map_err(|error| format!("Could not set the HEVC offer as local description: {error}"))?;
    wait_for_probe_event(
        &runtime,
        &offer_handler.gathering_complete,
        &offer_handler.gathering_notify,
        "offer ICE gathering",
    )
    .await?;
    let offer = offerer
        .local_description()
        .await
        .ok_or_else(|| "The WebRTC offer was not available after ICE gathering.".to_owned())?;
    if !offer.sdp.contains("H265/90000") {
        return Err("The generated SDP did not advertise H.265/HEVC.".to_owned());
    }

    answerer
        .set_remote_description(offer)
        .await
        .map_err(|error| format!("Could not apply the HEVC offer: {error}"))?;
    let answer = answerer
        .create_answer(None)
        .await
        .map_err(|error| format!("Could not create the HEVC SDP answer: {error}"))?;
    answerer
        .set_local_description(answer)
        .await
        .map_err(|error| format!("Could not set the HEVC answer as local description: {error}"))?;
    wait_for_probe_event(
        &runtime,
        &answer_handler.gathering_complete,
        &answer_handler.gathering_notify,
        "answer ICE gathering",
    )
    .await?;
    let answer = answerer
        .local_description()
        .await
        .ok_or_else(|| "The WebRTC answer was not available after ICE gathering.".to_owned())?;
    offerer
        .set_remote_description(answer)
        .await
        .map_err(|error| format!("Could not apply the HEVC answer: {error}"))?;

    wait_for_probe_event(
        &runtime,
        &offer_handler.connected,
        &offer_handler.connected_notify,
        "offerer peer connection",
    )
    .await?;
    wait_for_probe_event(
        &runtime,
        &answer_handler.connected,
        &answer_handler.connected_notify,
        "answerer peer connection",
    )
    .await?;
    let payload_type = sender
        .get_parameters()
        .await
        .map_err(|error| format!("Could not inspect the negotiated sender codec: {error}"))?
        .rtp_parameters
        .codecs
        .first()
        .map(|codec| codec.payload_type)
        .ok_or_else(|| "No negotiated HEVC payload type was available.".to_owned())?;
    let ssrc = track
        .ssrcs()
        .await
        .first()
        .copied()
        .ok_or_else(|| "The local HEVC track has no SSRC.".to_owned())?;
    track
        .sample_writer(ssrc, payload_type)
        .write_sample(&rtc::media::Sample {
            data: vec![0, 0, 0, 1, 0x26, 0x01, 0x80].into(),
            duration: Duration::from_millis(33),
            ..rtc::media::Sample::new(Instant::now())
        })
        .await
        .map_err(|error| format!("Could not send an HEVC RTP sample: {error}"))?;
    let remote_track = tokio::time::timeout(Duration::from_secs(5), incoming_track_receiver.recv())
        .await
        .map_err(|_| "Timed out waiting for the remote HEVC track.".to_owned())?
        .ok_or_else(|| "The remote HEVC track event channel closed.".to_owned())?;
    let packet_wait = async {
        loop {
            match remote_track.poll().await {
                Some(TrackRemoteEvent::OnRtpPacket(packet)) => return Ok(packet),
                Some(TrackRemoteEvent::OnError) => {
                    return Err("The remote HEVC track reported an RTP error.".to_owned());
                }
                Some(_) => {}
                None => return Err("The remote HEVC track ended before receiving RTP.".to_owned()),
            }
        }
    };
    let packet = tokio::time::timeout(Duration::from_secs(5), packet_wait)
        .await
        .map_err(|_| "Timed out waiting for an HEVC RTP packet.".to_owned())?
        .map_err(|error| format!("Could not receive an HEVC RTP packet: {error}"))?;

    offerer
        .close()
        .await
        .map_err(|error| format!("Could not close the offerer WebRTC peer: {error}"))?;
    answerer
        .close()
        .await
        .map_err(|error| format!("Could not close the answerer WebRTC peer: {error}"))?;

    if packet.payload.is_empty() {
        return Err("The received HEVC RTP packet had an empty payload.".to_owned());
    }
    Ok(format!(
        "negotiated {MIME_TYPE_HEVC} and received an {}-byte RTP payload",
        packet.payload.len()
    ))
}

async fn build_hevc_peer(
    runtime: Arc<dyn webrtc::runtime::Runtime>,
    handler: Arc<ProbePeerConnectionHandler>,
    ice_servers: Vec<rtc::peer_connection::transport::RTCIceServer>,
) -> Result<Arc<dyn webrtc::peer_connection::PeerConnection>, String> {
    use rtc::interceptor::Registry;
    use rtc::peer_connection::configuration::RTCConfigurationBuilder;
    use rtc::peer_connection::configuration::interceptor_registry::register_default_interceptors;
    use rtc::peer_connection::configuration::media_engine::{MIME_TYPE_HEVC, MediaEngine};
    use rtc::rtp_transceiver::rtp_sender::{RTCRtpCodec, RTCRtpCodecParameters, RtpCodecKind};
    use webrtc::peer_connection::PeerConnectionBuilder;

    let mut media_engine = MediaEngine::default();
    media_engine
        .register_default_codecs()
        .map_err(|error| format!("Could not register the default audio/video codecs: {error}"))?;
    media_engine
        .register_codec(
            RTCRtpCodecParameters {
                rtp_codec: RTCRtpCodec {
                    mime_type: MIME_TYPE_HEVC.to_owned(),
                    clock_rate: 90_000,
                    channels: 0,
                    sdp_fmtp_line: String::new(),
                    rtcp_feedback: vec![],
                },
                payload_type: 120,
                ..Default::default()
            },
            RtpCodecKind::Video,
        )
        .map_err(|error| format!("Could not register the HEVC RTP codec: {error}"))?;
    let registry = register_default_interceptors(Registry::new(), &mut media_engine)
        .map_err(|error| format!("Could not register WebRTC interceptors: {error}"))?;
    let connection = PeerConnectionBuilder::new()
        .with_configuration(
            RTCConfigurationBuilder::new()
                .with_ice_servers(ice_servers)
                .build(),
        )
        .with_media_engine(media_engine)
        .with_interceptor_registry(registry)
        .with_handler(handler)
        .with_runtime(runtime)
        .with_udp_addrs(vec!["0.0.0.0:0".to_owned()])
        .build()
        .await
        .map_err(|error| format!("Could not create a native WebRTC peer: {error}"))?;
    Ok(Arc::new(connection))
}

async fn wait_for_probe_event(
    runtime: &Arc<dyn webrtc::runtime::Runtime>,
    flag: &AtomicBool,
    notify: &tokio::sync::Notify,
    event_name: &str,
) -> Result<(), String> {
    let wait = async {
        while !flag.load(Ordering::SeqCst) {
            notify.notified().await;
        }
    };
    webrtc::runtime::timeout(&**runtime, Duration::from_secs(30), wait)
        .await
        .map_err(|_| format!("Timed out waiting for {event_name}."))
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

fn run_audio_loopback_test() -> Result<String, String> {
    wasapi::initialize_mta()
        .ok()
        .map_err(|error| format!("Could not initialize Windows audio: {error}"))?;
    let enumerator = wasapi::DeviceEnumerator::new()
        .map_err(|error| format!("Could not enumerate Windows audio devices: {error}"))?;
    let device = enumerator
        .get_default_device(wasapi::Direction::Render)
        .map_err(|error| format!("Could not find the default audio output device: {error}"))?;
    let mut audio_client = device
        .get_iaudioclient()
        .map_err(|error| format!("Could not create the WASAPI audio client: {error}"))?;

    let desired_format =
        wasapi::WaveFormat::new(32, 32, wasapi::SampleType::Float, 48_000, 2, None);
    let (_, minimum_period) = audio_client
        .get_device_period()
        .map_err(|error| format!("Could not query the audio device period: {error}"))?;
    let mode = wasapi::StreamMode::EventsShared {
        autoconvert: true,
        buffer_duration_hns: minimum_period,
    };
    audio_client
        .initialize_client(&desired_format, wasapi::Direction::Capture, mode, None)
        .map_err(|error| format!("Could not initialize WASAPI loopback capture: {error}"))?;
    let event = audio_client
        .set_get_eventhandle()
        .map_err(|error| format!("Could not create the audio capture event: {error}"))?;
    let capture_client = audio_client
        .get_audiocaptureclient()
        .map_err(|error| format!("Could not create the audio capture stream: {error}"))?;

    audio_client
        .start_stream()
        .map_err(|error| format!("Could not start WASAPI loopback capture: {error}"))?;
    let capture_result = (|| {
        let started_at = Instant::now();
        let mut sample_queue = std::collections::VecDeque::new();
        let mut captured_bytes = 0usize;

        while started_at.elapsed() < Duration::from_secs(3) {
            capture_client
                .read_from_device_to_deque(&mut sample_queue)
                .map_err(|error| format!("Could not read system audio samples: {error}"))?;
            captured_bytes += sample_queue.len();
            sample_queue.clear();

            event
                .wait_for_event(50)
                .map_err(|error| format!("Timed out waiting for system audio: {error}"))?;
        }

        if captured_bytes == 0 {
            return Err("WASAPI returned no system audio samples.".to_owned());
        }
        Ok(captured_bytes)
    })();
    let stop_result = audio_client.stop_stream();

    let captured_bytes = capture_result?;
    stop_result.map_err(|error| format!("Could not stop WASAPI loopback capture: {error}"))?;
    Ok(format!(
        "Captured and discarded {captured_bytes} bytes of system audio."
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
    use super::{H265RtpAssembler, has_ddagrab, has_hevc_nvenc};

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

    #[test]
    fn assembles_single_hevc_nal_into_annex_b() {
        let mut packet = rtc::rtp::Packet::default();
        packet.header.timestamp = 1;
        packet.header.marker = true;
        packet.payload = vec![0x26, 0x01, 0xaa].into();

        assert_eq!(
            H265RtpAssembler::default().push(&packet).unwrap(),
            Some(vec![0, 0, 0, 1, 0x26, 0x01, 0xaa])
        );
    }

    #[test]
    fn reassembles_fragmented_hevc_nal() {
        let mut assembler = H265RtpAssembler::default();
        let mut start = rtc::rtp::Packet::default();
        start.header.timestamp = 1;
        start.header.sequence_number = 7;
        start.payload = vec![0x62, 0x01, 0x93, 0xaa].into();
        let mut end = rtc::rtp::Packet::default();
        end.header.timestamp = 1;
        end.header.sequence_number = 8;
        end.header.marker = true;
        end.payload = vec![0x62, 0x01, 0x53, 0xbb].into();

        assert!(assembler.push(&start).unwrap().is_none());
        assert_eq!(
            assembler.push(&end).unwrap(),
            Some(vec![0, 0, 0, 1, 0x26, 0x01, 0xaa, 0xbb])
        );
    }
}
