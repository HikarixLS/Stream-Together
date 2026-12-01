import React, { useEffect, useRef, useState } from 'react';
import { Volume2, VolumeX, Maximize, Minimize, RotateCcw, Monitor, Play, Loader2, Wifi, AlertTriangle, Sparkles } from 'lucide-react';
import { getActiveVideoCodec, getActiveLatencyMs } from '../services/webrtc';

export default function StreamPlayer({
  id,
  stream,
  name,
  isLocal = false,
  isSpotlight = false,
  onToggleSpotlight,
  qualityLabel,
  contentHintLabel,
  connectionState = 'connected',
  videoCodec = '',
  connectionType = '',
  peerConnection = null,
  onStatsUpdate = null,
  onResetStream = null
}) {
  const videoRef = useRef(null);
  const containerRef = useRef(null);
  const idleTimerRef = useRef(null);
  const audioPipelineRef = useRef(null); // { ctx, source, gainNode, compressor }

  const [volume, setVolume] = useState(100); // 0% -> 400%
  const [isMuted, setIsMuted] = useState(false);
  const [ambientEnabled, setAmbientEnabled] = useState(true);
  const [ambientColor, setAmbientColor] = useState('99, 102, 241'); // RGB mặc định (indigo-500)
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isIdleHidden, setIsIdleHidden] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [hasAudio, setHasAudio] = useState(false);
  const [isVideoReady, setIsVideoReady] = useState(false);
  const [isAutoplayBlocked, setIsAutoplayBlocked] = useState(false);
  const [isTakingLong, setIsTakingLong] = useState(false);
  const [streamStats, setStreamStats] = useState({
    width: 0,
    height: 0,
    fps: 0,
    codec: '',
    latencyMs: null,
    resLabel: ''
  });

  // Theo dõi thời gian kết nối luồng
  useEffect(() => {
    if (isVideoReady || isLocal) {
      setIsTakingLong(false);
      return;
    }
    const timer = setTimeout(() => {
      if (!isVideoReady) {
        setIsTakingLong(true);
      }
    }, 14000);
    return () => clearTimeout(timer);
  }, [isVideoReady, isLocal]);

  // Theo dõi độ phân giải, FPS và Codec thực tế của luồng video (Cả streamer và người xem)
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !stream) return;

    let lastFrames = 0;
    let lastTime = performance.now();

    const updateStats = async () => {
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (w === 0 || h === 0) return;

      let fps = 0;
      if (typeof video.getVideoPlaybackQuality === 'function') {
        const quality = video.getVideoPlaybackQuality();
        const currentFrames = quality.totalVideoFrames;
        const now = performance.now();
        const deltaSec = (now - lastTime) / 1000;
        if (deltaSec >= 0.8 && lastFrames > 0) {
          fps = Math.round((currentFrames - lastFrames) / deltaSec);
        }
        lastFrames = currentFrames;
        lastTime = now;
      }

      // Fallback nếu fps đo được chưa tính xong hoặc trình duyệt không hỗ trợ getVideoPlaybackQuality
      if (fps <= 0) {
        const track = stream.getVideoTracks()[0];
        if (track && typeof track.getSettings === 'function') {
          const trackFps = track.getSettings().frameRate;
          if (trackFps) fps = Math.round(trackFps);
        }
      }
      if (fps <= 0) fps = 60; // Mặc định chuẩn màn hình

      // Đọc Codec từ RTCPeerConnection (outbound-rtp hoặc inbound-rtp)
      let currentCodec = videoCodec || '';
      let currentLatency = null;
      if (peerConnection || isLocal) {
        try {
          const [codecRes, latencyRes] = await Promise.all([
            getActiveVideoCodec(peerConnection, { isLocal }),
            peerConnection ? getActiveLatencyMs(peerConnection) : Promise.resolve(null)
          ]);
          if (codecRes) currentCodec = codecRes;
          currentLatency = latencyRes;
        } catch (e) {}
      }

      const statsObj = {
        width: w,
        height: h,
        fps,
        codec: currentCodec,
        latencyMs: currentLatency,
        resLabel: `${w}×${h} @ ${fps} FPS${currentCodec ? ` • ${currentCodec}` : ''}${currentLatency !== null ? ` • ${currentLatency}ms` : ''}`
      };

      setStreamStats(statsObj);
      if (typeof onStatsUpdate === 'function') {
        onStatsUpdate(statsObj);
      }
    };

    video.addEventListener('resize', updateStats);
    video.addEventListener('loadedmetadata', updateStats);
    const intervalId = setInterval(updateStats, 1000);
    updateStats();

    return () => {
      video.removeEventListener('resize', updateStats);
      video.removeEventListener('loadedmetadata', updateStats);
      clearInterval(intervalId);
    };
  }, [stream, peerConnection]);

  // Gắn MediaStream vào thẻ <video> và theo dõi trạng thái hiển thị khung hình
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !stream) {
      setIsVideoReady(false);
      return;
    }

    video.srcObject = stream;

    const checkVideoReady = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0 && !video.paused) {
        setIsVideoReady(true);
        setIsAutoplayBlocked(false);
      }
    };

    const tryPlay = async () => {
      try {
        await video.play();
        checkVideoReady();
      } catch (err) {
        if (err.name === 'NotAllowedError') {
          setIsAutoplayBlocked(true);
        }
      }
    };

    tryPlay();

    // Lắng nghe khi track video bắt đầu có dữ liệu giải mã
    stream.getVideoTracks().forEach(track => {
      track.onunmute = () => {
        tryPlay();
      };
    });

    const audioTracks = stream.getAudioTracks();
    setHasAudio(audioTracks.length > 0);

    // Nếu là remote stream và có audio, khởi tạo chuỗi Web Audio API:
    // MediaStreamAudioSourceNode -> GainNode (0% - 400%) -> DynamicsCompressorNode (chống rè) -> destination
    if (!isLocal && audioTracks.length > 0) {
      try {
        const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
        if (AudioCtxClass) {
          const audioCtx = new AudioCtxClass();
          if (audioCtx.state === 'suspended') {
            audioCtx.resume().catch(() => {});
          }
          const source = audioCtx.createMediaStreamSource(stream);
          const gainNode = audioCtx.createGain();
          const compressor = audioCtx.createDynamicsCompressor();

          gainNode.gain.setValueAtTime(isMuted ? 0 : volume / 100, audioCtx.currentTime);
          compressor.threshold.setValueAtTime(-3, audioCtx.currentTime);
          compressor.knee.setValueAtTime(6, audioCtx.currentTime);
          compressor.ratio.setValueAtTime(12, audioCtx.currentTime);
          compressor.attack.setValueAtTime(0.003, audioCtx.currentTime);
          compressor.release.setValueAtTime(0.15, audioCtx.currentTime);

          source.connect(gainNode);
          gainNode.connect(compressor);
          compressor.connect(audioCtx.destination);

          audioPipelineRef.current = { audioCtx, source, gainNode, compressor };
        }
      } catch (err) {
        console.warn('[StreamPlayer] Lỗi khởi tạo Web Audio Compressor:', err);
      }
    }

    const intervalId = setInterval(checkVideoReady, 500);

    return () => {
      clearInterval(intervalId);
      if (audioPipelineRef.current) {
        const { audioCtx, source, gainNode, compressor } = audioPipelineRef.current;
        try {
          source.disconnect();
          gainNode.disconnect();
          compressor.disconnect();
        } catch (e) {}
        audioCtx.close().catch(() => {});
        audioPipelineRef.current = null;
      }
    };
  }, [stream, isLocal, id]);

  // Đồng bộ GainNode khi volume / isMuted thay đổi
  useEffect(() => {
    const pipeline = audioPipelineRef.current;
    if (!pipeline) return;
    const { audioCtx, gainNode } = pipeline;
    const targetGain = isMuted ? 0 : Math.max(0, Math.min(4, volume / 100));
    gainNode.gain.setValueAtTime(targetGain, audioCtx.currentTime);
  }, [volume, isMuted]);

  // Hiệu ứng Ánh sáng môi trường (Ambient Light) siêu nhẹ (<1% CPU/GPU): lấy mẫu canvas 8x8 mỗi 400ms
  useEffect(() => {
    if (!ambientEnabled || !isVideoReady || isFullscreen) return;
    const video = videoRef.current;
    if (!video) return;

    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = 8;
    sampleCanvas.height = 8;
    const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    const sampleColor = () => {
      if (document.hidden || video.paused || video.videoWidth === 0 || video.videoHeight === 0) return;
      try {
        ctx.drawImage(video, 0, 0, 8, 8);
        const data = ctx.getImageData(0, 0, 8, 8).data;
        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let count = 0;
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          // Bỏ qua pixel quá tối để màu quầng sáng rõ nét hơn
          if (r + g + b > 45) {
            rSum += r;
            gSum += g;
            bSum += b;
            count++;
          }
        }
        if (count > 0) {
          const avgR = Math.round(rSum / count);
          const avgG = Math.round(gSum / count);
          const avgB = Math.round(bSum / count);
          setAmbientColor(`${avgR}, ${avgG}, ${avgB}`);
        }
      } catch (e) {}
    };

    sampleColor();
    const timerId = setInterval(sampleColor, 400);
    return () => clearInterval(timerId);
  }, [ambientEnabled, isVideoReady, isFullscreen, stream]);

  const resumeAudioContext = () => {
    const pipeline = audioPipelineRef.current;
    if (pipeline && pipeline.audioCtx && pipeline.audioCtx.state === 'suspended') {
      pipeline.audioCtx.resume().catch(() => {});
    }
  };

  const handleManualPlay = () => {
    resumeAudioContext();
    if (videoRef.current) {
      videoRef.current.play().then(() => {
        setIsAutoplayBlocked(false);
        setIsVideoReady(true);
      }).catch(e => console.warn('Manual play error:', e));
    }
  };

  // Cập nhật âm lượng Web Audio khi kéo thanh trượt (0% - 400%)
  const handleVolumeChange = (e) => {
    resumeAudioContext();
    const newVol = parseInt(e.target.value, 10);
    setVolume(newVol);
    if (isMuted && newVol > 0) {
      setIsMuted(false);
    }
  };

  // Nhấp đúp vào icon loa hoặc nhãn % để đặt nhanh về 100%
  const handleResetVolume = (e) => {
    e.stopPropagation();
    resumeAudioContext();
    setVolume(100);
    setIsMuted(false);
  };

  // Toggle Mute
  const handleToggleMute = (e) => {
    e.stopPropagation();
    resumeAudioContext();
    setIsMuted(prev => !prev);
  };

  // Toggle Toàn màn hình (Fullscreen)
  const handleToggleFullscreen = () => {
    if (!containerRef.current) return;

    if (!document.fullscreenElement) {
      containerRef.current.requestFullscreen().catch(err => {
        console.warn('Lỗi bật toàn màn hình:', err);
      });
      setIsFullscreen(true);
    } else {
      document.exitFullscreen().catch(() => {});
      setIsFullscreen(false);
    }
  };

  useEffect(() => {
    const handleFsChange = () => {
      const isFs = Boolean(document.fullscreenElement);
      setIsFullscreen(isFs);
      if (!isFs) {
        setIsIdleHidden(false);
      }
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  // Tự động ẩn toàn bộ giao diện & con trỏ chuột sau 3 giây khi Fullscreen
  useEffect(() => {
    if (!isFullscreen) {
      setIsIdleHidden(false);
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      return;
    }

    const resetIdleTimer = () => {
      setIsIdleHidden(false);
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      idleTimerRef.current = setTimeout(() => {
        setIsIdleHidden(true);
      }, 3000);
    };

    resetIdleTimer();

    const handleActivity = () => resetIdleTimer();
    window.addEventListener('mousemove', handleActivity);
    window.addEventListener('keydown', handleActivity);
    window.addEventListener('touchstart', handleActivity);

    return () => {
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      window.removeEventListener('mousemove', handleActivity);
      window.removeEventListener('keydown', handleActivity);
      window.removeEventListener('touchstart', handleActivity);
    };
  }, [isFullscreen]);

  // Xử lý Reset Stream
  const handleResetClick = async (e) => {
    e.stopPropagation();
    if (isResetting) return;
    setIsResetting(true);
    if (typeof onResetStream === 'function') {
      try {
        await onResetStream(id, isLocal);
      } catch (err) {
        console.warn('Lỗi khi reset stream:', err);
      }
    }
    setTimeout(() => {
      setIsResetting(false);
    }, 1000);
  };

  const displayCodec = videoCodec || streamStats.codec;

  return (
    <div
      ref={containerRef}
      onClick={handleManualPlay}
      style={
        ambientEnabled && isVideoReady && !isFullscreen
          ? {
              boxShadow: `0 0 36px -6px rgba(${ambientColor}, 0.52), 0 0 72px -18px rgba(${ambientColor}, 0.32)`,
              borderColor: `rgba(${ambientColor}, 0.45)`
            }
          : undefined
      }
      className={`relative group bg-slate-950 rounded-2xl overflow-hidden border transition-[colors,box-shadow,border-color] duration-500 flex flex-col justify-center items-center ${
        isFullscreen && isIdleHidden ? 'cursor-none' : ''
      } ${
        isSpotlight
          ? 'w-full h-full border-indigo-500/50 ring-1 ring-indigo-500/30'
          : 'w-full h-full min-h-[260px] border-slate-800 hover:border-slate-700'
      }`}
    >
      {/* Video Element: Luôn muted để trình duyệt không bao giờ chặn autoplay gây đen màn hình */}
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        onLoadedMetadata={() => {
          if (videoRef.current) {
            videoRef.current.play().catch(() => {});
            if (videoRef.current.videoWidth > 0) setIsVideoReady(true);
          }
        }}
        onCanPlay={() => {
          if (videoRef.current) {
            videoRef.current.play().catch(() => {});
            if (videoRef.current.videoWidth > 0) setIsVideoReady(true);
          }
        }}
        onPlaying={() => setIsVideoReady(true)}
        className="w-full h-full object-contain bg-black"
      />

      {/* Loading Overlay: Không dùng backdrop-blur/filter phủ lên video để giảm tải CPU */}
      {!isLocal && !isVideoReady && !isAutoplayBlocked && (
        <div className="absolute inset-0 bg-slate-950/90 flex flex-col items-center justify-center gap-3 p-4 z-20 pointer-events-none">
          <div className="w-12 h-12 rounded-2xl bg-indigo-600/15 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
            <Loader2 className="w-6 h-6 animate-spin" />
          </div>
          {connectionState === 'disconnected' ? (
            <div className="text-center">
              <p className="text-xs font-semibold text-amber-300">
                Đang đồng bộ luồng chất lượng cao...
              </p>
              <p className="text-[11px] text-slate-400 mt-1">
                Đang tái thiết lập băng thông và độ phân giải mượt mà
              </p>
            </div>
          ) : isTakingLong || connectionState === 'failed' ? (
            <div className="max-w-xs text-center bg-amber-500/10 border border-amber-500/20 rounded-2xl p-4 pointer-events-auto">
              <div className="flex items-center justify-center gap-1.5 text-amber-400 font-bold text-xs mb-1.5">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>Mạng khác ISP đang chặn kết nối</span>
              </div>
              <p className="text-[11px] text-slate-300 leading-relaxed mb-2">
                Giữa 2 mạng (như Viettel và FPT) bị chặn bởi tường lửa Symmetric NAT/CGNAT. Kết nối cần máy chủ <strong>Cloudflare TURN</strong> hoặc TURN Server dự phòng để chuyển tiếp gói tin.
              </p>
              <p className="text-[10px] text-amber-400 font-medium">
                👉 Vui lòng kiểm tra lại Cloudflare Worker hoặc cấu hình TURN Server
              </p>
            </div>
          ) : (
            <div className="text-center">
              <p className="text-xs font-semibold text-slate-200">
                Đang kết nối luồng hình ảnh của {name}...
              </p>
              <p className="text-[11px] text-slate-400 mt-1">
                Đang tối ưu độ phân giải và đồng bộ âm thanh
              </p>
            </div>
          )}
        </div>
      )}

      {/* Nút bấm Phát thủ công nếu trình duyệt chặn Autoplay */}
      {isAutoplayBlocked && (
        <div className="absolute inset-0 bg-slate-950/95 flex flex-col items-center justify-center gap-3 p-4 z-20">
          <button
            onClick={handleManualPlay}
            className="w-16 h-16 rounded-full bg-indigo-600 hover:bg-indigo-500 text-white flex items-center justify-center transition-transform active:scale-95 group"
          >
            <Play className="w-7 h-7 ml-1 fill-white" />
          </button>
          <p className="text-xs font-medium text-slate-300">
            Chạm hoặc bấm vào đây để xem trực tiếp
          </p>
        </div>
      )}

      {/* Header Overlay: Thông tin người phát & Huy hiệu Live */}
      <div
        className={`absolute top-3 left-3 right-3 flex items-center justify-between transition-opacity duration-200 z-10 ${
          isFullscreen && isIdleHidden
            ? 'opacity-0 pointer-events-none'
            : 'pointer-events-none opacity-90 group-hover:opacity-100'
        }`}
      >
        <div className="flex items-center gap-2 bg-slate-950/90 px-3 py-1.5 rounded-full border border-slate-800 text-xs">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-red-500"></span>
          </span>
          <span className="font-semibold text-slate-100 truncate max-w-[140px]">
            {isLocal ? 'Màn hình của bạn' : name}
          </span>
          {isLocal && (
            <span className="text-[10px] uppercase font-bold tracking-wider bg-indigo-500/30 text-indigo-300 px-1.5 py-0.5 rounded">
              Bạn
            </span>
          )}

          {/* Hiển thị Độ phân giải thật & FPS */}
          {streamStats.width > 0 ? (
            <span
              className="flex items-center gap-1.5 text-[10px] font-mono font-bold px-2 py-0.5 rounded-full bg-indigo-500/20 border border-indigo-500/40 text-indigo-200"
              title={`Độ phân giải thật: ${streamStats.width}×${streamStats.height} - Tần số quét: ${streamStats.fps} FPS${displayCodec ? ` - Codec: ${displayCodec}` : ''}${streamStats.latencyMs !== null ? ` - Trễ: ${streamStats.latencyMs}ms` : ''}`}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
              <span>{streamStats.width}×{streamStats.height}</span>
              <span className="text-indigo-400/60">@</span>
              <span className="text-emerald-400">{streamStats.fps}fps</span>
              {streamStats.latencyMs !== null && (
                <>
                  <span className="text-indigo-400/60">•</span>
                  <span className="text-cyan-300 font-bold">{streamStats.latencyMs}ms</span>
                </>
              )}
            </span>
          ) : qualityLabel ? (
            <span className="text-[10px] text-slate-400 border-l border-slate-700 pl-2">
              {qualityLabel}
            </span>
          ) : null}

          {/* Huy hiệu Codec (kèm tầng iGPU / dGPU) */}
          {displayCodec && (
            <span
              className="text-[10px] font-mono font-bold px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/40 text-amber-200 shrink-0"
              title={`Codec video đang chạy: ${displayCodec}`}
            >
              {displayCodec}
            </span>
          )}

          {/* Huy hiệu Loại kết nối mạng (IPv6 P2P / IPv4 P2P / Cloudflare TURN) cho luồng từ người khác */}
          {!isLocal && (connectionType || connectionState) && (
            <span
              className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border shrink-0 ${
                connectionType === 'IPv6 P2P'
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : connectionType === 'IPv4 P2P'
                  ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                  : connectionType === 'Cloudflare TURN'
                  ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                  : connectionState === 'connected'
                  ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-400'
                  : connectionState === 'failed'
                  ? 'bg-red-500/15 border-red-500/30 text-red-400'
                  : 'bg-amber-500/15 border-amber-500/30 text-amber-400'
              }`}
              title={`Tuyến kết nối: ${connectionType || connectionState}`}
            >
              {connectionType || (connectionState === 'connected' ? 'P2P Live' : connectionState === 'failed' ? 'Mạng yếu / NAT' : 'Đang nối')}
            </span>
          )}
        </div>

        {/* Nút Ambient Light, Reset Stream & Fullscreen */}
        <div className="flex items-center gap-1.5 pointer-events-auto bg-slate-950/90 p-1 rounded-full border border-slate-800">
          <button
            onClick={(e) => {
              e.stopPropagation();
              setAmbientEnabled(prev => !prev);
            }}
            title={ambientEnabled ? 'Tắt ánh sáng môi trường (Ambient Light)' : 'Bật ánh sáng môi trường (Ambient Light)'}
            className={`p-1.5 rounded-full transition-colors active:scale-95 ${
              ambientEnabled
                ? 'text-indigo-400 bg-indigo-500/15 hover:bg-indigo-500/25'
                : 'text-slate-400 hover:text-white hover:bg-slate-800'
            }`}
          >
            <Sparkles className="w-4 h-4" />
          </button>

          <button
            onClick={handleResetClick}
            disabled={isResetting}
            title="Reset Stream (Khôi phục nhanh luồng phát khi đứng hình, đen màn hình)"
            className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-full transition-colors active:scale-95 disabled:opacity-50"
          >
            <RotateCcw className={`w-4 h-4 ${isResetting ? 'animate-spin text-indigo-400' : ''}`} />
          </button>

          <button
            onClick={handleToggleFullscreen}
            title={isFullscreen ? 'Thu nhỏ' : 'Toàn màn hình'}
            className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-full transition-colors"
          >
            {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Footer Overlay: Bộ chỉnh âm lượng 0% - 200% (Cho Viewer) hoặc Trạng thái phát (Cho Streamer) */}
      <div
        className={`absolute bottom-3 left-3 right-3 flex items-center justify-between transition-opacity duration-200 z-10 ${
          isFullscreen && isIdleHidden
            ? 'opacity-0 pointer-events-none'
            : 'opacity-0 group-hover:opacity-100 pointer-events-auto'
        }`}
      >
        {!isLocal ? (
          <div className="flex items-center gap-2.5">
            <div className="flex items-center gap-2.5 bg-slate-950/90 px-3.5 py-2 rounded-xl border border-slate-800/80">
              {/* Nút Mute / Unmute (nhấp đúp để đặt nhanh về 100%) */}
              <button
                onClick={handleToggleMute}
                onDoubleClick={handleResetVolume}
                className={`p-1 rounded-lg transition-colors ${
                  isMuted || volume === 0
                    ? 'text-red-400 hover:bg-red-500/20'
                    : 'text-indigo-400 hover:bg-indigo-500/20'
                }`}
                title={isMuted ? 'Bật âm thanh (Nhấp đúp: 100%)' : 'Tắt tiếng (Nhấp đúp: 100%)'}
              >
                {isMuted || volume === 0 ? (
                  <VolumeX className="w-4 h-4" />
                ) : (
                  <Volume2 className="w-4 h-4" />
                )}
              </button>

              {/* Thanh trượt âm lượng 0% - 400% (Web Audio GainNode + DynamicsCompressorNode) */}
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min="0"
                  max="400"
                  step="5"
                  value={isMuted ? 0 : volume}
                  onChange={handleVolumeChange}
                  onClick={(e) => e.stopPropagation()}
                  className="w-24 h-1.5 bg-slate-800 rounded-lg appearance-none cursor-pointer accent-indigo-500"
                  title={`Khuếch đại âm lượng: ${volume}% (Tối đa 400% kèm chống rè)`}
                />
                <span
                  onDoubleClick={handleResetVolume}
                  title="Nhấp đúp để đặt nhanh về 100%"
                  className={`text-xs font-mono font-bold w-12 text-right cursor-pointer select-none ${
                    volume > 100
                      ? 'text-emerald-400'
                      : volume === 0 || isMuted
                      ? 'text-slate-500'
                      : 'text-slate-200'
                  }`}
                >
                  {isMuted ? '0%' : `${volume}%`}
                </span>
              </div>

              {volume > 100 && (
                <span className="text-[10px] font-bold bg-emerald-500/20 text-emerald-300 px-1.5 py-0.5 rounded">
                  +Boost
                </span>
              )}

              {!hasAudio && (
                <span className="text-[10px] text-amber-400 bg-amber-500/10 px-1.5 py-0.5 rounded">
                  Không kèm tiếng
                </span>
              )}
            </div>

            {/* Độ phân giải thật, FPS, Codec & Latency cho người xem */}
            {streamStats.width > 0 && (
              <div className="hidden sm:flex items-center gap-1.5 bg-slate-950/90 px-3 py-2 rounded-xl border border-slate-800/80 text-xs font-mono text-slate-300">
                <Monitor className="w-3.5 h-3.5 text-indigo-400" />
                <span className="font-semibold text-slate-200">{streamStats.width}×{streamStats.height}</span>
                <span className="text-slate-500">•</span>
                <span className="text-emerald-400 font-bold">{streamStats.fps} FPS</span>
                {streamStats.codec && (
                  <>
                    <span className="text-slate-500">•</span>
                    <span className="text-amber-300 font-bold">{streamStats.codec}</span>
                  </>
                )}
                {streamStats.latencyMs !== null && (
                  <>
                    <span className="text-slate-500">•</span>
                    <span className="text-cyan-300 font-bold">{streamStats.latencyMs}ms</span>
                  </>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="flex items-center gap-2 bg-slate-950/90 px-3 py-1.5 rounded-xl border border-slate-800 text-xs text-slate-300">
            <Monitor className="w-3.5 h-3.5 text-indigo-400" />
            <span>Đang phát:</span>
            <span className="font-mono font-bold text-indigo-300">
              {streamStats.width > 0
                ? `${streamStats.width}×${streamStats.height} • ${streamStats.fps} FPS${streamStats.codec ? ` • ${streamStats.codec}` : ''}${streamStats.latencyMs !== null ? ` • ${streamStats.latencyMs}ms` : ''}`
                : (qualityLabel || 'Gốc 60fps')}
            </span>
            {hasAudio && (
              <span className="text-emerald-400 text-[10px] font-medium bg-emerald-500/10 px-1.5 py-0.5 rounded">
                Âm thanh hệ thống
              </span>
            )}
          </div>
        )}

        {contentHintLabel && (
          <div className="hidden sm:flex items-center bg-slate-950/90 px-2.5 py-1.5 rounded-xl border border-slate-800 text-[11px] text-slate-400">
            <span>{contentHintLabel}</span>
          </div>
        )}
      </div>
    </div>
  );
}
