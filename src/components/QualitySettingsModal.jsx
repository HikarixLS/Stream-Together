import React from 'react';
import { X, Check, Zap, AlertTriangle, Film, Gamepad2, Sparkles, MonitorUp } from 'lucide-react';
import { QUALITY_PRESETS, CONTENT_HINTS, PRIMARY_PRESET_KEYS, normalizePresetKey } from '../config';

export default function QualitySettingsModal({
  isOpen,
  onClose,
  currentPreset,
  onChangePreset,
  currentHint,
  onChangeHint,
  isStreaming = false
}) {
  if (!isOpen) return null;

  const normalizedCurrent = normalizePresetKey(currentPreset);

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
          {/* 5 Mức Chất lượng */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-3">
              1. Chọn độ phân giải & Bitrate (5 mức độ)
            </label>
            <div className="space-y-2.5">
              {PRIMARY_PRESET_KEYS.map((key) => {
                const preset = QUALITY_PRESETS[key];
                if (!preset) return null;
                const isSelected = normalizedCurrent === preset.id;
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

                    {/* Chú thích đặc biệt cho 4K */}
                    {preset.id === '4k' && isSelected && (
                      <div className="mt-2.5 pt-2 border-t border-indigo-500/20 space-y-1.5 text-[11px]">
                        <div className="flex items-center gap-1.5 text-indigo-300">
                          <MonitorUp className="w-3.5 h-3.5 shrink-0 text-cyan-400" />
                          <span>Tích hợp <strong>GPU 4K Upscaler</strong>: Tự động nâng chuẩn 4K (3840px) bằng GPU WebGL2 cho màn hình &lt; 4K.</span>
                        </div>
                        <div className="flex items-center gap-1.5 text-amber-300">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          <span>Băng thông 28 Mbps: Khuyên dùng kết nối P2P trực tiếp để đạt độ mượt tối đa.</span>
                        </div>
                      </div>
                    )}

                    {/* Chú thích đặc biệt cho 2K */}
                    {preset.id === '2k' && isSelected && (
                      <div className="mt-2.5 pt-2 border-t border-indigo-500/20 space-y-1.5 text-[11px]">
                        <div className="flex items-center gap-1.5 text-indigo-300">
                          <Zap className="w-3.5 h-3.5 shrink-0 text-amber-400" />
                          <span>Tích hợp <strong>GPU 2K Upscaler</strong>: Tự động nâng nét 2K (2560px) bằng GPU WebGL2 cho màn hình ≤ 1080p, chống nhòe màu 4:2:0.</span>
                        </div>
                        <div className="flex items-center gap-1.5 text-emerald-300">
                          <Check className="w-3.5 h-3.5 shrink-0" />
                          <span>Tối ưu mượt mà 60 FPS cho game và đồ họa.</span>
                        </div>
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

          {/* Codec note */}
          <div className="p-3 bg-slate-950/60 rounded-xl border border-slate-800/80 flex items-center justify-between text-xs text-slate-400">
            <span className="flex items-center gap-1.5">
              <Zap className="w-3.5 h-3.5 text-amber-400" />
              <span>Codec GPU thích ứng:</span>
            </span>
            <span className="font-mono font-medium text-slate-200">
              AV1 / VP9 / H.264 (Tự phát hiện GPU - Chống tụt 1 FPS)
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
