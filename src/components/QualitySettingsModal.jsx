import React, { useState } from 'react';
import { X, Check, Zap, AlertTriangle, Film, Gamepad2, Sparkles, Server, Shield, Globe, Lock } from 'lucide-react';
import { QUALITY_PRESETS, CONTENT_HINTS } from '../config';

export default function QualitySettingsModal({
  isOpen,
  onClose,
  currentPreset,
  onChangePreset,
  currentHint,
  onChangeHint,
  isStreaming = false
}) {
  const [showTurnSetup, setShowTurnSetup] = useState(false);
  const [turnUrl, setTurnUrl] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('st_custom_turn') || '[]');
      return saved[0]?.urls?.[0] || saved[0]?.urls || '';
    } catch (e) { return ''; }
  });
  const [turnUsername, setTurnUsername] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('st_custom_turn') || '[]');
      return saved[0]?.username || '';
    } catch (e) { return ''; }
  });
  const [turnCredential, setTurnCredential] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('st_custom_turn') || '[]');
      return saved[0]?.credential || '';
    } catch (e) { return ''; }
  });
  const [turnSuccess, setTurnSuccess] = useState(false);

  if (!isOpen) return null;

  const handleSaveTurn = (e) => {
    e.preventDefault();
    if (turnUrl.trim()) {
      const newConfig = [
        {
          urls: turnUrl.trim(),
          username: turnUsername.trim(),
          credential: turnCredential.trim()
        }
      ];
      localStorage.setItem('st_custom_turn', JSON.stringify(newConfig));
    } else {
      localStorage.removeItem('st_custom_turn');
    }
    setTurnSuccess(true);
    setTimeout(() => setTurnSuccess(false), 2000);
  };

  const handleClearTurn = () => {
    setTurnUrl('');
    setTurnUsername('');
    setTurnCredential('');
    localStorage.removeItem('st_custom_turn');
    setTurnSuccess(true);
    setTimeout(() => setTurnSuccess(false), 2000);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in">
      <div className="relative w-full max-w-lg bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800 bg-slate-950/60">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-indigo-500/10 text-indigo-400 rounded-lg">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-100">Cấu hình Chất lượng Stream</h3>
              <p className="text-xs text-slate-400">
                {isStreaming
                  ? 'Đổi thông số trực tiếp — Áp dụng tức thì cho người xem'
                  : 'Chọn chất lượng trước khi phát màn hình'}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 space-y-6 max-h-[75vh] overflow-y-auto">
          {/* 4 Mức Chất lượng */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-3">
              1. Chọn độ phân giải & Bitrate
            </label>
            <div className="space-y-2.5">
              {Object.values(QUALITY_PRESETS).map((preset) => {
                const isSelected = currentPreset === preset.id;
                return (
                  <div
                    key={preset.id}
                    onClick={() => onChangePreset(preset.id)}
                    className={`cursor-pointer p-3.5 rounded-xl border transition-all duration-200 relative ${
                      isSelected
                        ? 'bg-indigo-600/15 border-indigo-500 ring-1 ring-indigo-500/50'
                        : 'bg-slate-950/40 border-slate-800 hover:border-slate-700 hover:bg-slate-800/40'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-sm text-slate-100">
                            {preset.name}
                          </span>
                          <span className="text-[11px] font-mono font-medium px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700">
                            {preset.bitrateLabel}
                          </span>
                        </div>
                        <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                          {preset.note}
                        </p>
                      </div>

                      <div
                        className={`w-5 h-5 rounded-full border flex items-center justify-center shrink-0 mt-0.5 ${
                          isSelected
                            ? 'border-indigo-500 bg-indigo-600 text-white'
                            : 'border-slate-700 bg-slate-900'
                        }`}
                      >
                        {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
                      </div>
                    </div>

                    {/* Cảnh báo đặc biệt cho chế độ Ultra */}
                    {preset.id === 'ultra' && isSelected && (
                      <div className="mt-2.5 pt-2 border-t border-amber-500/20 flex items-center gap-1.5 text-[11px] text-amber-300">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>Mẹo: Khuyên dùng cho 1–3 người xem để tránh vượt quá hạn mức TURN $0.05/GB.</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* 2 Chế độ Content Hint */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-3">
              2. Chế độ ưu tiên nội dung (Content Hint)
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {Object.values(CONTENT_HINTS).map((hint) => {
                const isSelected = currentHint === hint.id;
                return (
                  <div
                    key={hint.id}
                    onClick={() => onChangeHint(hint.id)}
                    className={`cursor-pointer p-3.5 rounded-xl border transition-all ${
                      isSelected
                        ? 'bg-indigo-600/15 border-indigo-500 ring-1 ring-indigo-500/50'
                        : 'bg-slate-950/40 border-slate-800 hover:border-slate-700 hover:bg-slate-800/40'
                    }`}
                  >
                    <div className="flex items-center gap-2 mb-1.5">
                      {hint.id === 'detail' ? (
                        <Gamepad2 className="w-4 h-4 text-indigo-400" />
                      ) : (
                        <Film className="w-4 h-4 text-purple-400" />
                      )}
                      <span className="font-semibold text-sm text-slate-100">
                        {hint.label}
                      </span>
                    </div>
                    <p className="text-xs text-slate-400 leading-snug">
                      {hint.description}
                    </p>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 3. Cài đặt Máy chủ TURN dự phòng (Vượt tường lửa Viettel vs FPT) */}
          <div className="border border-slate-800 rounded-xl overflow-hidden bg-slate-950/40">
            <button
              type="button"
              onClick={() => setShowTurnSetup(!showTurnSetup)}
              className="w-full px-4 py-3 flex items-center justify-between text-left text-xs font-semibold text-slate-300 hover:bg-slate-850/50 transition-colors"
            >
              <div className="flex items-center gap-2">
                <Server className="w-4 h-4 text-indigo-400" />
                <span>3. Cấu hình máy chủ TURN riêng (Khắc phục chặn Viettel / FPT)</span>
              </div>
              <span className="text-[11px] text-indigo-400 font-mono">
                {showTurnSetup ? 'Thu gọn ▲' : 'Mở rộng ▼'}
              </span>
            </button>

            {showTurnSetup && (
              <form onSubmit={handleSaveTurn} className="p-4 border-t border-slate-800 space-y-3 bg-slate-950/80">
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Khi xem giữa 2 nhà mạng khác nhau (như Viettel và FPT), STUN có thể bị chặn bởi CGNAT. Bạn có thể dán thông số TURN Server (như Metered.ca, Coturn hoặc Cloudflare) vào đây:
                </p>

                {turnSuccess && (
                  <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-xs font-medium flex items-center gap-1.5">
                    <Check className="w-3.5 h-3.5" />
                    <span>Đã lưu cấu hình TURN vào trình duyệt!</span>
                  </div>
                )}

                <div>
                  <label className="block text-[11px] font-medium text-slate-300 mb-1">
                    TURN Server URL
                  </label>
                  <input
                    type="text"
                    value={turnUrl}
                    onChange={(e) => setTurnUrl(e.target.value)}
                    placeholder="vd: turn:relay.metered.ca:443 hoặc turn:turn.cloudflare.com:443"
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-slate-200 placeholder-slate-600 focus:outline-none focus:border-indigo-500 text-xs font-mono"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-300 mb-1">
                      Username
                    </label>
                    <input
                      type="text"
                      value={turnUsername}
                      onChange={(e) => setTurnUsername(e.target.value)}
                      placeholder="Username..."
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-slate-200 placeholder-slate-600 focus:outline-none focus:border-indigo-500 text-xs font-mono"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-slate-300 mb-1">
                      Credential / Password
                    </label>
                    <input
                      type="password"
                      value={turnCredential}
                      onChange={(e) => setTurnCredential(e.target.value)}
                      placeholder="Password..."
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-slate-200 placeholder-slate-600 focus:outline-none focus:border-indigo-500 text-xs font-mono"
                    />
                  </div>
                </div>

                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="submit"
                    className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-semibold text-xs transition-all active:scale-95"
                  >
                    Lưu cấu hình TURN
                  </button>
                  {turnUrl && (
                    <button
                      type="button"
                      onClick={handleClearTurn}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs transition-all"
                    >
                      Xóa cấu hình
                    </button>
                  )}
                </div>
              </form>
            )}
          </div>

          {/* Codec note */}
          <div className="p-3 bg-slate-950/60 rounded-xl border border-slate-800/80 flex items-center justify-between text-xs text-slate-400">
            <span className="flex items-center gap-1.5">
              <Zap className="w-3.5 h-3.5 text-amber-400" />
              <span>Codec phần cứng tự động:</span>
            </span>
            <span className="font-mono font-medium text-slate-200">
              AV1 (Ưu tiên 1) → VP9 (Ưu tiên 2) → H.264
            </span>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-slate-800 bg-slate-950/80 flex items-center justify-end">
          <button
            onClick={onClose}
            className="px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold shadow-lg shadow-indigo-600/20 transition-all active:scale-95"
          >
            Hoàn tất & Đóng
          </button>
        </div>
      </div>
    </div>
  );
}
