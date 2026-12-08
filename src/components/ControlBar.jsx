import React, { useState, useEffect, useRef, useMemo } from 'react';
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
  TvMinimalPlay,
  Link as LinkIcon,
  Hash,
  ChevronDown,
  Crown,
  Lock,
  Key,
  Monitor,
  Zap,
  Shield,
  Wifi,
  Film,
  Cpu
} from 'lucide-react';
import { QUALITY_PRESETS, CONTENT_HINTS } from '../config';
import { getSupportedSendVideoCodecs } from '../services/webrtc';

export default function ControlBar({
  roomId,
  peers,
  myUid,
  isAdmin = false,
  roomPassword = '',
  onOpenPasswordModal,
  isScreenSharing,
  isLocalFileSharing = false,
  onToggleScreenShare,
  onSelectLocalVideoFile,
  onStopLocalVideoFile,
  currentPreset,
  onChangePreset,
  currentHint,
  onChangeHint,
  lockedCodec = 'auto',
  onChangeLockedCodec,
  onOpenSettings,
  onLeaveRoom,
  connectionInfo = null,
  iceServerMode = 'STUN / Backup TURN',
  isCloudflareTurn = false,
  activeStats = null,
}) {
  const [showMembers, setShowMembers] = useState(false);
  const [showInviteMenu, setShowInviteMenu] = useState(false);
  const [showCodecMenu, setShowCodecMenu] = useState(false);
  const [copiedType, setCopiedType] = useState(null); // 'link' | 'code' | null

  const membersRef = useRef(null);
  const inviteRef = useRef(null);
  const codecRef = useRef(null);
  const fileInputRef = useRef(null);

  const supportedSendCodecs = useMemo(() => getSupportedSendVideoCodecs(), []);
  const codecOptions = [
    { value: 'auto', label: 'Tự động (Ưu tiên GPU)', shortLabel: 'Auto GPU', supported: true },
    { value: 'video/av1', label: 'Khóa AV1', shortLabel: 'AV1', supported: supportedSendCodecs['video/av1'] },
    { value: 'video/h265', label: 'Khóa H.265 (HEVC)', shortLabel: 'H.265', supported: supportedSendCodecs['video/h265'] },
    { value: 'video/h264', label: 'Khóa H.264', shortLabel: 'H.264', supported: supportedSendCodecs['video/h264'] },
    { value: 'video/vp9', label: 'Khóa VP9', shortLabel: 'VP9', supported: supportedSendCodecs['video/vp9'] }
  ];
  const currentCodecObj = codecOptions.find(o => o.value === lockedCodec) || codecOptions[0];

  // Đóng popover khi bấm ra ngoài
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (membersRef.current && !membersRef.current.contains(e.target)) {
        setShowMembers(false);
      }
      if (inviteRef.current && !inviteRef.current.contains(e.target)) {
        setShowInviteMenu(false);
      }
      if (codecRef.current && !codecRef.current.contains(e.target)) {
        setShowCodecMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // 1. Sao chép liên kết phòng (URL đầy đủ)
  const handleCopyLink = () => {
    const fullUrl = window.location.href;
    navigator.clipboard.writeText(fullUrl);
    setCopiedType('link');
    setTimeout(() => {
      setCopiedType(null);
      setShowInviteMenu(false);
    }, 1800);
  };

  // 2. Sao chép mã phòng (Room ID)
  const handleCopyCode = () => {
    navigator.clipboard.writeText(roomId);
    setCopiedType('code');
    setTimeout(() => {
      setCopiedType(null);
      setShowInviteMenu(false);
    }, 1800);
  };

  const currentPresetObj = QUALITY_PRESETS[currentPreset] || QUALITY_PRESETS.high;
  const currentHintObj = CONTENT_HINTS[currentHint] || CONTENT_HINTS.motion;

  // Sắp xếp danh sách thành viên: Bạn và Admin luôn ưu tiên hiển thị ở trên cùng
  const memberList = Object.values(peers || {}).sort((a, b) => {
    if (a.uid === myUid) return -1;
    if (b.uid === myUid) return 1;
    if (a.role === 'admin') return -1;
    if (b.role === 'admin') return 1;
    return (a.name || '').localeCompare(b.name || '');
  });
  const totalMembers = memberList.length;

  return (
    <footer className="w-full bg-slate-950/90 backdrop-blur-xl border-t border-slate-800/80 px-4 py-3 z-30 shrink-0">
      <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
        {/* Left: Danh sách thành viên & Mời bạn bè */}
        <div className="flex items-center gap-2">
          {/* Nút xem thành viên */}
          <div className="relative" ref={membersRef}>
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
              <div className="absolute bottom-12 left-0 w-64 bg-slate-900/95 backdrop-blur-xl border border-slate-800 rounded-2xl shadow-2xl p-3 z-50">
                <div className="text-xs font-bold text-slate-400 uppercase tracking-wider mb-2 px-1">
                  Người trong phòng ({totalMembers})
                </div>
                <div className="space-y-1.5 max-h-48 overflow-y-auto">
                  {memberList.map((peer) => {
                    const isMe = peer.uid === myUid;
                    const peerIsAdmin = peer.role === 'admin';
                    return (
                      <div
                        key={peer.uid}
                        className="flex items-center justify-between px-2.5 py-1.5 rounded-xl bg-slate-950/60 border border-slate-800/60 text-xs"
                      >
                        <div className="flex items-center gap-2 truncate">
                          <div className={`w-2 h-2 rounded-full shrink-0 ${peerIsAdmin ? 'bg-amber-400' : 'bg-emerald-500'}`} />
                          <span className="text-slate-200 truncate font-medium">
                            {peer.name || 'Người dùng'}
                          </span>
                          {peerIsAdmin && (
                            <span className="flex items-center gap-0.5 text-[10px] font-bold text-amber-300 bg-amber-500/20 px-1.5 py-0.5 rounded">
                              <Crown className="w-2.5 h-2.5" />
                              Admin
                            </span>
                          )}
                          {!peerIsAdmin && (
                            <span className="text-[10px] text-slate-400 bg-slate-800/60 px-1 rounded">
                              Thành viên
                            </span>
                          )}
                          {isMe && (
                            <span className="text-[10px] bg-indigo-500/20 text-indigo-300 px-1 rounded font-semibold">
                              Bạn
                            </span>
                          )}
                        </div>

                        {peer.isSharing && (
                          <span className="flex items-center gap-1 text-[10px] font-bold text-red-400 bg-red-500/10 border border-red-500/20 px-1.5 py-0.5 rounded shrink-0">
                            <Radio className="w-2.5 h-2.5 animate-pulse" />
                            <span>Live</span>
                            {peer.preset && QUALITY_PRESETS[peer.preset] && (
                              <span className="font-mono text-[9px] text-indigo-300 ml-0.5">
                                ({QUALITY_PRESETS[peer.preset].badge})
                              </span>
                            )}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Nút Cài mật khẩu dành riêng cho Admin */}
          {isAdmin && (
            <button
              onClick={onOpenPasswordModal}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-semibold transition-all active:scale-95 ${
                roomPassword
                  ? 'bg-amber-500/10 border-amber-500/30 text-amber-300 hover:bg-amber-500/20'
                  : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
              }`}
              title={roomPassword ? `Phòng có mật khẩu: ${roomPassword}` : 'Đặt mật khẩu cho phòng'}
            >
              <Lock className="w-3.5 h-3.5 text-amber-400" />
              <span className="hidden sm:inline">{roomPassword ? 'Đã khóa' : 'Mật khẩu'}</span>
            </button>
          )}

          {/* Nút Mời bạn bè với 2 lựa chọn: Sao chép link hoặc Sao chép mã phòng */}
          <div className="relative" ref={inviteRef}>
            <button
              onClick={() => setShowInviteMenu(!showInviteMenu)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 hover:border-slate-700 text-xs text-slate-300 hover:text-white transition-all active:scale-95"
              title="Mời bạn bè tham gia phòng"
            >
              {copiedType ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="text-emerald-400 font-medium">
                    {copiedType === 'link' ? 'Đã sao chép link!' : 'Đã sao chép mã!'}
                  </span>
                </>
              ) : (
                <>
                  <Share2 className="w-3.5 h-3.5 text-indigo-400" />
                  <span>Mời bạn bè</span>
                  <ChevronDown className={`w-3 h-3 text-slate-400 transition-transform ${showInviteMenu ? 'rotate-180' : ''}`} />
                </>
              )}
            </button>

            {/* Menu 2 tùy chọn mời bạn bè */}
            {showInviteMenu && (
              <div className="absolute bottom-12 left-0 w-64 bg-slate-900/95 backdrop-blur-xl border border-slate-800 rounded-2xl shadow-2xl p-2 z-50 flex flex-col gap-1">
                <div className="px-3 py-1.5 text-[11px] font-bold text-slate-400 uppercase tracking-wider flex items-center justify-between border-b border-slate-800/80 mb-1">
                  <span>Mời vào phòng</span>
                  <span className="font-mono text-indigo-400 normal-case font-semibold">{roomId}</span>
                </div>

                {/* Tùy chọn 1: Sao chép liên kết (URL đầy đủ) */}
                <button
                  onClick={handleCopyLink}
                  className="w-full flex items-center justify-between px-3 py-2 rounded-xl hover:bg-slate-800/80 transition-all text-left group active:scale-[0.98]"
                >
                  <div className="flex items-center gap-2.5">
                    <div className="w-7 h-7 rounded-lg bg-indigo-600/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400 group-hover:scale-105 transition-transform">
                      <LinkIcon className="w-3.5 h-3.5" />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-slate-200">Sao chép liên kết</div>
                      <div className="text-[10px] text-slate-400">Gửi link vào thẳng phòng</div>
                    </div>
                  </div>
                  {copiedType === 'link' ? (
                    <span className="flex items-center gap-1 text-[11px] font-bold text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-md">
                      <Check className="w-3 h-3" /> Đã chép
                    </span>
                  ) : (
                    <Copy className="w-3.5 h-3.5 text-slate-500 group-hover:text-slate-300" />
                  )}
                </button>

                {/* Tùy chọn 2: Sao chép mã phòng (Room ID) */}
                <button
                  onClick={handleCopyCode}
                  className="w-full flex items-center justify-between px-3 py-2 rounded-xl hover:bg-slate-800/80 transition-all text-left group active:scale-[0.98]"
                >
                  <div className="flex items-center gap-2.5">
                    <div className="w-7 h-7 rounded-lg bg-emerald-600/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400 group-hover:scale-105 transition-transform">
                      <Hash className="w-3.5 h-3.5" />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-slate-200">Sao chép mã phòng</div>
                      <div className="text-[10px] text-slate-400 font-mono truncate max-w-[120px]">{roomId}</div>
                    </div>
                  </div>
                  {copiedType === 'code' ? (
                    <span className="flex items-center gap-1 text-[11px] font-bold text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-md">
                      <Check className="w-3 h-3" /> Đã chép
                    </span>
                  ) : (
                    <Copy className="w-3.5 h-3.5 text-slate-500 group-hover:text-slate-300" />
                  )}
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Center: Nút Share Screen & Đổi nhanh chất lượng & Thông số kỹ thuật */}
        <div className="flex items-center gap-2">
          {/* Nút chính: Chia sẻ màn hình */}
          <button
            onClick={onToggleScreenShare}
            className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition-all shadow-lg active:scale-95 ${
              isScreenSharing && !isLocalFileSharing
                ? 'bg-red-600 hover:bg-red-500 text-white shadow-red-600/20'
                : 'bg-indigo-600 hover:bg-indigo-500 text-white shadow-indigo-600/25 ring-1 ring-indigo-400/30'
            }`}
            title={
              isScreenSharing && !isLocalFileSharing
                ? 'Dừng chia sẻ màn hình'
                : 'Chia sẻ màn hình (Mẹo: Chọn Cửa sổ → tích Chia sẻ âm thanh cửa sổ → bấm Ẩn thanh nổi để Fullscreen sạch và không lọt tiếng Discord/app nền)'
            }
          >
            {isScreenSharing && !isLocalFileSharing ? (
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

          {/* Nút Phát file video (Local File Watch Party) */}
          <input
            ref={fileInputRef}
            type="file"
            accept="video/*,.mp4,.mkv,.webm,.mov"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file && typeof onSelectLocalVideoFile === 'function') {
                onSelectLocalVideoFile(file);
              }
              e.target.value = '';
            }}
          />
          <button
            onClick={() => {
              if (isLocalFileSharing && typeof onStopLocalVideoFile === 'function') {
                onStopLocalVideoFile();
              } else {
                fileInputRef.current?.click();
              }
            }}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border transition-all active:scale-95 ${
              isLocalFileSharing
                ? 'bg-red-600/90 hover:bg-red-500 text-white border-red-400/40 shadow-lg shadow-red-600/20'
                : 'bg-slate-900 border-slate-800 hover:border-indigo-500/50 text-slate-200 hover:text-white'
            }`}
            title={isLocalFileSharing ? 'Dừng phát file video Watch Party' : 'Phát file video cục bộ chuẩn gốc (MP4, MKV, WebM, MOV)'}
          >
            <Film className={`w-4 h-4 ${isLocalFileSharing ? 'text-white' : 'text-emerald-400'}`} />
            <span className="hidden sm:inline">{isLocalFileSharing ? 'Dừng phát file' : 'Phát file video'}</span>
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

          {/* Bộ chọn Khóa Codec (Strict Codec Lock) */}
          <div className="relative" ref={codecRef}>
            <button
              onClick={() => setShowCodecMenu(prev => !prev)}
              className={`flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs transition-all active:scale-95 ${
                lockedCodec !== 'auto'
                  ? 'bg-amber-500/15 border-amber-400/50 text-amber-200 hover:bg-amber-500/20'
                  : 'bg-slate-900 border-slate-800 hover:border-slate-700 text-slate-200'
              }`}
              title="Chọn & khóa cứng codec phát (không tự hạ codec khi đang stream)"
            >
              {lockedCodec !== 'auto' ? (
                <Lock className="w-3.5 h-3.5 text-amber-300" />
              ) : (
                <Cpu className="w-3.5 h-3.5 text-indigo-400" />
              )}
              <span className="font-semibold">{currentCodecObj.shortLabel}</span>
              <ChevronDown className={`w-3 h-3 text-slate-400 transition-transform ${showCodecMenu ? 'rotate-180' : ''}`} />
            </button>

            {showCodecMenu && (
              <div className="absolute bottom-12 left-0 w-72 bg-slate-900/95 backdrop-blur-xl border border-slate-800 rounded-2xl shadow-2xl p-2 z-50 flex flex-col gap-1">
                <div className="px-3 py-1.5 text-[11px] font-bold text-slate-400 uppercase tracking-wider border-b border-slate-800/80 mb-1 flex items-center justify-between">
                  <span>Khóa Codec Phát</span>
                  {lockedCodec !== 'auto' && (
                    <span className="text-[10px] font-semibold text-amber-300 normal-case">Đang khóa cứng</span>
                  )}
                </div>
                {codecOptions.map((opt) => {
                  const isSelected = lockedCodec === opt.value;
                  return (
                    <button
                      key={opt.value}
                      disabled={!opt.supported}
                      onClick={() => {
                        if (!opt.supported) return;
                        if (typeof onChangeLockedCodec === 'function') {
                          onChangeLockedCodec(opt.value);
                        }
                        setShowCodecMenu(false);
                      }}
                      className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-left text-xs transition-all ${
                        !opt.supported
                          ? 'opacity-45 cursor-not-allowed text-slate-500'
                          : isSelected
                          ? 'bg-indigo-600/20 border border-indigo-500/40 text-white font-semibold'
                          : 'hover:bg-slate-800/80 text-slate-200'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {opt.value === 'auto' ? (
                          <Cpu className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                        ) : (
                          <Lock className={`w-3.5 h-3.5 shrink-0 ${isSelected ? 'text-amber-300' : 'text-slate-400'}`} />
                        )}
                        <div className="truncate">
                          <div>{opt.label}</div>
                          {!opt.supported && (
                            <div className="text-[10px] text-amber-400/90">(Trình duyệt không hỗ trợ)</div>
                          )}
                        </div>
                      </div>
                      {isSelected && <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Dòng thông số kỹ thuật thực tế dưới thanh điều khiển: 🖥️ 1920×1080 • 60 FPS • H264 • 18ms */}
          {activeStats && activeStats.width > 0 && (
            <div
              className="hidden lg:flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs font-mono text-slate-300 shadow-sm"
              title="Thông số kỹ thuật thực tế: Độ phân giải • FPS • Codec • Độ trễ"
            >
              <Monitor className="w-3.5 h-3.5 text-indigo-400" />
              <span>
                {activeStats.width}×{activeStats.height} • {activeStats.fps} FPS{activeStats.codec ? ` • ${activeStats.codec}` : ''}{activeStats.latencyMs !== null && activeStats.latencyMs !== undefined ? ` • ${activeStats.latencyMs}ms` : ''}
              </span>
            </div>
          )}
        </div>

        {/* Right: Trạng thái Network ICE & Nút Rời phòng */}
        <div className="flex items-center gap-3">
          {/* Badge trạng thái mạng động: IPv6 P2P vs IPv4 P2P vs Cloudflare TURN vs Sẵn sàng P2P */}
          {connectionInfo?.mode === 'ipv6' && (
            <div
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-[11px] font-medium bg-emerald-500/15 text-emerald-400 border-emerald-500/30 transition-all"
              title={connectionInfo.detail ? `${connectionInfo.detail} – Độ trễ thấp nhất, 0% băng thông TURN` : "Kết nối trực tiếp IPv6 P2P – Độ trễ thấp nhất, 0% băng thông TURN"}
            >
              <Globe className="w-3.5 h-3.5" />
              <span>IPv6 P2P</span>
            </div>
          )}

          {connectionInfo?.mode === 'ipv4' && (
            <div
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-[11px] font-medium bg-cyan-500/15 text-cyan-400 border-cyan-500/30 transition-all"
              title={connectionInfo.detail ? `${connectionInfo.detail} – Không tốn băng thông TURN` : "Kết nối trực tiếp IPv4 P2P (STUN) – Không tốn băng thông TURN"}
            >
              <Zap className="w-3.5 h-3.5" />
              <span>IPv4 P2P</span>
            </div>
          )}

          {connectionInfo?.mode === 'turn' && (
            <div
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-[11px] font-medium bg-amber-500/15 text-amber-400 border-amber-500/30 transition-all"
              title={connectionInfo.detail || "Đang chuyển tiếp qua máy chủ Cloudflare TURN để vượt tường lửa CGNAT"}
            >
              <Shield className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Cloudflare TURN</span>
              <span className="sm:hidden">CF TURN</span>
            </div>
          )}

          {!connectionInfo && (
            <div
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-[11px] font-medium bg-slate-800/80 text-slate-400 border-slate-700/60 transition-all"
              title="Sẵn sàng kết nối P2P khi có người vào phòng"
            >
              <Wifi className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Sẵn sàng P2P</span>
              <span className="sm:hidden">P2P Sẵn sàng</span>
            </div>
          )}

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
