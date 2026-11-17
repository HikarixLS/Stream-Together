import React, { useState } from 'react';
import {
  Users,
  Share2,
  Sliders,
  LogOut,
  Copy,
  Check,
  ShieldCheck,
  Globe,
  Radio,
  Tv,
  TvMinimalPlay
} from 'lucide-react';
import { QUALITY_PRESETS, CONTENT_HINTS } from '../config';

export default function ControlBar({
  roomId,
  peers,
  myUid,
  isScreenSharing,
  onToggleScreenShare,
  currentPreset,
  onChangePreset,
  currentHint,
  onChangeHint,
  onOpenSettings,
  onLeaveRoom,
  iceServerMode = 'STUN / Backup TURN',
  isCloudflareTurn = false,
}) {
  const [copied, setCopied] = useState(false);
  const [showMembers, setShowMembers] = useState(false);

  // Copy link phòng
  const handleCopyLink = () => {
    navigator.clipboard.writeText(window.location.href);
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  const currentPresetObj = QUALITY_PRESETS[currentPreset] || QUALITY_PRESETS.high;
  const currentHintObj = CONTENT_HINTS[currentHint] || CONTENT_HINTS.detail;

  const totalMembers = Object.keys(peers).length;

  return (
    <footer className="w-full bg-slate-950/90 backdrop-blur-xl border-t border-slate-800/80 px-4 py-3 z-30 shrink-0">
      <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
        {/* Left: Danh sách thành viên */}
        <div className="relative flex items-center gap-2">
          <button
            onClick={() => setShowMembers(!showMembers)}
            className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 hover:border-slate-700 text-xs text-slate-200 transition-all active:scale-95"
            title="Xem danh sách người trong phòng"
          >
            <Users className="w-4 h-4 text-indigo-400" />
            <span className="font-semibold">{totalMembers} thành viên</span>
          </button>

          {/* Popover danh sách thành viên */}
          {showMembers && (
            <div className="absolute bottom-12 left-0 w-64 bg-slate-900 border border-slate-800 rounded-xl shadow-2xl p-3 z-50">
              <div className="text-xs font-bold text-slate-400 uppercase tracking-wider mb-2 px-1">
                Người trong phòng ({totalMembers})
              </div>
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {Object.values(peers).map((peer) => {
                  const isMe = peer.uid === myUid;
                  return (
                    <div
                      key={peer.uid}
                      className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-slate-950/50 border border-slate-800/50 text-xs"
                    >
                      <div className="flex items-center gap-2 truncate">
                        <div className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
                        <span className="text-slate-200 truncate font-medium">
                          {peer.name || 'Người dùng'}
                        </span>
                        {isMe && (
                          <span className="text-[10px] bg-indigo-500/20 text-indigo-300 px-1 rounded">
                            Bạn
                          </span>
                        )}
                      </div>

                      {peer.isSharing && (
                        <span className="flex items-center gap-1 text-[10px] font-bold text-red-400 bg-red-500/10 px-1.5 py-0.5 rounded shrink-0">
                          <Radio className="w-2.5 h-2.5 animate-pulse" />
                          Live
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Copy link mời */}
          <button
            onClick={handleCopyLink}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 hover:border-slate-700 text-xs text-slate-300 hover:text-white transition-all active:scale-95"
            title="Sao chép liên kết phòng để gửi cho bạn bè"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-400" />
                <span className="text-emerald-400 font-medium">Đã sao chép!</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5 text-slate-400" />
                <span>Mời bạn bè</span>
              </>
            )}
          </button>
        </div>

        {/* Center: Nút Share Screen & Đổi nhanh chất lượng */}
        <div className="flex items-center gap-2">
          {/* Nút chính: Chia sẻ màn hình */}
          <button
            onClick={onToggleScreenShare}
            className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition-all shadow-lg active:scale-95 ${
              isScreenSharing
                ? 'bg-red-600 hover:bg-red-500 text-white shadow-red-600/20'
                : 'bg-indigo-600 hover:bg-indigo-500 text-white shadow-indigo-600/25 ring-1 ring-indigo-400/30'
            }`}
          >
            {isScreenSharing ? (
              <>
                <TvMinimalPlay className="w-4 h-4" />
                <span>Dừng chia sẻ</span>
              </>
            ) : (
              <>
                <Tv className="w-4 h-4" />
                <span>Chia sẻ màn hình</span>
              </>
            )}
          </button>

          {/* Nút Cài đặt Chất lượng Stream */}
          <button
            onClick={onOpenSettings}
            className="flex items-center gap-2 px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 hover:border-slate-700 text-xs text-slate-200 transition-all active:scale-95"
            title="Cài đặt độ phân giải, bitrate và ưu tiên hiển thị (đổi trực tiếp lúc đang stream)"
          >
            <Sliders className="w-3.5 h-3.5 text-indigo-400" />
            <span className="font-semibold">{currentPresetObj.badge}</span>
            <span className="hidden md:inline text-slate-500">|</span>
            <span className="hidden md:inline text-[11px] text-slate-400 font-mono">
              {currentPresetObj.bitrateLabel}
            </span>
          </button>
        </div>

        {/* Right: Trạng thái Network ICE & Nút Rời phòng */}
        <div className="flex items-center gap-3">
          {/* Badge trạng thái mạng: Cloudflare TURN vs STUN / Backup */}
          <div
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-[11px] font-medium ${
              isCloudflareTurn
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-400'
            }`}
            title={
              isCloudflareTurn
                ? 'Đang dùng Cloudflare TURN định tuyến toàn cầu tốc độ cao (Failover an toàn)'
                : 'Đang dùng STUN / Backup TURN miễn phí'
            }
          >
            {isCloudflareTurn ? (
              <>
                <ShieldCheck className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Cloudflare TURN</span>
                <span className="sm:hidden">CF TURN</span>
              </>
            ) : (
              <>
                <Globe className="w-3.5 h-3.5" />
                <span>STUN Miễn phí</span>
              </>
            )}
          </div>

          {/* Nút Rời phòng */}
          <button
            onClick={onLeaveRoom}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-red-500/10 border border-red-500/20 hover:bg-red-500/20 text-red-400 text-xs font-semibold transition-all active:scale-95"
            title="Rời khỏi phòng stream"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Rời phòng</span>
          </button>
        </div>
      </div>
    </footer>
  );
}
