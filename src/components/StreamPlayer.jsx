import React, { useEffect, useRef, useState } from 'react';
import { Volume2, VolumeX, Maximize, Minimize, Star, Monitor } from 'lucide-react';
import { audioController } from '../services/audio';

export default function StreamPlayer({
  id,
  stream,
  name,
  isLocal = false,
  isSpotlight = false,
  onToggleSpotlight,
  qualityLabel,
  contentHintLabel,
}) {
  const videoRef = useRef(null);
  const containerRef = useRef(null);

  const [volume, setVolume] = useState(100); // 0% -> 200%
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [hasAudio, setHasAudio] = useState(false);

  // Gắn MediaStream vào thẻ <video>
  useEffect(() => {
    if (videoRef.current && stream) {
      videoRef.current.srcObject = stream;
      
      const tryPlay = () => {
        if (videoRef.current) {
          videoRef.current.play().catch(() => {});
        }
      };

      tryPlay();

      stream.getVideoTracks().forEach(track => {
        track.onunmute = tryPlay;
      });

      const audioTracks = stream.getAudioTracks();
      setHasAudio(audioTracks.length > 0);

      // Nếu là remote stream và có audio, khởi tạo Web Audio GainNode
      if (!isLocal && audioTracks.length > 0) {
        audioController.attachStream(id, stream, volume / 100);
      }
    }

    return () => {
      if (!isLocal) {
        audioController.detachStream(id);
      }
    };
  }, [stream, isLocal, id]);

  // Cập nhật âm lượng Web Audio khi kéo thanh trượt (0% - 200%)
  const handleVolumeChange = (e) => {
    const newVol = parseInt(e.target.value, 10);
    setVolume(newVol);
    if (!isLocal) {
      audioController.setVolume(id, newVol / 100);
      if (isMuted && newVol > 0) {
        setIsMuted(false);
        audioController.setMuted(id, false);
      }
    }
  };

  // Toggle Mute
  const handleToggleMute = () => {
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    if (!isLocal) {
      audioController.setMuted(id, nextMuted);
    }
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
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  return (
    <div
      ref={containerRef}
      onClick={() => {
        audioController.getAudioContext();
        if (videoRef.current && videoRef.current.paused) {
          videoRef.current.play().catch(() => {});
        }
      }}
      className={`relative group bg-slate-900/90 rounded-2xl overflow-hidden border transition-all duration-300 shadow-2xl flex flex-col justify-center items-center ${
        isSpotlight
          ? 'w-full h-full border-indigo-500/50 ring-2 ring-indigo-500/30'
          : 'w-full h-full min-h-[260px] border-slate-800 hover:border-slate-700'
      }`}
    >
      {/* Video Element: Luôn muted để trình duyệt không bao giờ chặn autoplay gây đen màn hình */}
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        onLoadedMetadata={(e) => {
          e.target.play().catch(() => {});
        }}
        onCanPlay={(e) => {
          e.target.play().catch(() => {});
        }}
        className="w-full h-full object-contain bg-black"
      />

      {/* Header Overlay: Thông tin người phát & Huy hiệu Live */}
      <div className="absolute top-3 left-3 right-3 flex items-center justify-between pointer-events-none opacity-90 group-hover:opacity-100 transition-opacity z-10">
        <div className="flex items-center gap-2 bg-slate-950/80 backdrop-blur-md px-3 py-1.5 rounded-full border border-slate-800 text-xs shadow-lg">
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
          {qualityLabel && (
            <span className="text-[10px] text-slate-400 border-l border-slate-700 pl-2">
              {qualityLabel}
            </span>
          )}
        </div>

        {/* Nút Spotlight & Fullscreen */}
        <div className="flex items-center gap-1.5 pointer-events-auto bg-slate-950/80 backdrop-blur-md p-1 rounded-full border border-slate-800 shadow-lg">
          {onToggleSpotlight && (
            <button
              onClick={onToggleSpotlight}
              title={isSpotlight ? 'Bỏ phóng to' : 'Phóng to sân khấu (Spotlight)'}
              className={`p-1.5 rounded-full transition-colors ${
                isSpotlight
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800'
              }`}
            >
              <Star className="w-4 h-4" />
            </button>
          )}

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
      <div className="absolute bottom-3 left-3 right-3 flex items-center justify-between opacity-0 group-hover:opacity-100 transition-opacity duration-200 z-10 pointer-events-auto">
        {!isLocal ? (
          <div className="flex items-center gap-2.5 bg-slate-950/90 backdrop-blur-md px-3.5 py-2 rounded-xl border border-slate-800/80 shadow-2xl">
            {/* Nút Mute / Unmute */}
            <button
              onClick={handleToggleMute}
              className={`p-1 rounded-lg transition-colors ${
                isMuted || volume === 0
                  ? 'text-red-400 hover:bg-red-500/20'
                  : 'text-indigo-400 hover:bg-indigo-500/20'
              }`}
              title={isMuted ? 'Bật âm thanh' : 'Tắt tiếng'}
            >
              {isMuted || volume === 0 ? (
                <VolumeX className="w-4 h-4" />
              ) : (
                <Volume2 className="w-4 h-4" />
              )}
            </button>

            {/* Thanh trượt âm lượng 0% - 200% (Web Audio GainNode) */}
            <div className="flex items-center gap-2">
              <input
                type="range"
                min="0"
                max="200"
                step="5"
                value={isMuted ? 0 : volume}
                onChange={handleVolumeChange}
                className="w-24 h-1.5 bg-slate-800 rounded-lg appearance-none cursor-pointer"
                title={`Khuếch đại âm lượng: ${volume}%`}
              />
              <span
                className={`text-xs font-mono font-bold w-12 text-right ${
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
        ) : (
          <div className="flex items-center gap-2 bg-slate-950/90 backdrop-blur-md px-3 py-1.5 rounded-xl border border-slate-800 text-xs text-slate-300">
            <Monitor className="w-3.5 h-3.5 text-indigo-400" />
            <span>Màn hình đang phát trực tiếp</span>
            {hasAudio && (
              <span className="text-emerald-400 text-[10px] font-medium bg-emerald-500/10 px-1.5 py-0.5 rounded">
                Âm thanh hệ thống
              </span>
            )}
          </div>
        )}

        {contentHintLabel && (
          <div className="hidden sm:flex items-center bg-slate-950/90 backdrop-blur-md px-2.5 py-1.5 rounded-xl border border-slate-800 text-[11px] text-slate-400">
            <span>{contentHintLabel}</span>
          </div>
        )}
      </div>
    </div>
  );
}
