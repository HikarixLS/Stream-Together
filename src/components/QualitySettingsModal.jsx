import React, { useMemo } from 'react';
import { X, Check, Cpu, Film, Gamepad2, Sparkles, Monitor } from 'lucide-react';
import { QUALITY_PRESETS, CONTENT_HINTS, PRIMARY_PRESET_KEYS, normalizePresetKey } from '../config';
import { getSupportedSendVideoCodecs } from '../services/webrtc';

export default function QualitySettingsModal({
  isOpen,
  onClose,
  currentPreset,
  onChangePreset,
  currentHint,
  onChangeHint,
  selectedCodec = 'auto',
  onChangeCodec,
  isStreaming = false
}) {
  const supportedCodecs = useMemo(() => getSupportedSendVideoCodecs(), []);

  if (!isOpen) return null;

  const normalizedCurrent = normalizePresetKey(currentPreset);

  const codecOptions = [
    {
      value: 'auto',
      label: 'Tự động (Ưu tiên GPU)',
      description: 'Tự chọn codec phần cứng tối ưu theo card đồ họa',
      supported: true
    },
    {
      value: 'video/av1',
      label: 'AV1',
      description: 'Siêu nét, tiết kiệm băng thông nhất (RTX 40+, RX 7000+, Intel Arc)',
      supported: supportedCodecs['video/av1']
    },
    {
      value: 'video/h265',
      label: 'H.265 (HEVC)',
      description: 'Nén phần cứng chất lượng cao (GTX 16+, RTX, AMD, Intel)',
      supported: supportedCodecs['video/h265']
    },
    {
      value: 'video/h264',
      label: 'H.264',
      description: 'Tương thích phần cứng phổ thông 100% mọi thiết bị',
      supported: supportedCodecs['video/h264']
    },
    {
      value: 'video/vp9',
      label: 'VP9',
      description: 'Ổn định trên mọi trình duyệt Chromium / Firefox',
      supported: supportedCodecs['video/vp9']
    }
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 animate-fade-in">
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
                  : 'Chọn độ phân giải thật trước khi phát màn hình'}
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
          {/* 4 Mức Chất lượng theo độ phân giải thật */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-3">
              1. Chọn độ phân giải thật & Bitrate (Không Upscale)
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

                    {/* Chú thích cho chế độ Độ phân giải thật */}
                    {preset.id === 'native' && isSelected && (
                      <div className="mt-2.5 pt-2 border-t border-indigo-500/20 space-y-1 text-[11px]">
                        <div className="flex items-center gap-1.5 text-emerald-300">
                          <Monitor className="w-3.5 h-3.5 shrink-0" />
                          <span>Giữ nguyên 100% độ phân giải thật của màn hình/cửa sổ, không upscale ảo, 0% tải 3D GPU.</span>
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

          {/* 3. Chọn Codec phát */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-3">
              3. Chọn Codec phát (Video Codec)
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {codecOptions.map((opt) => {
                const isSelected = selectedCodec === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    disabled={!opt.supported}
                    onClick={() => {
                      if (!opt.supported || typeof onChangeCodec !== 'function') return;
                      onChangeCodec(opt.value);
                    }}
                    className={`text-left p-3 rounded-xl border transition-all flex items-start justify-between gap-2 ${
                      !opt.supported
                        ? 'opacity-45 cursor-not-allowed bg-slate-950/30 border-slate-800/60'
                        : isSelected
                        ? 'bg-indigo-600/15 border-indigo-500 ring-1 ring-indigo-500/50 cursor-pointer'
                        : 'bg-slate-950/40 border-slate-800 hover:border-slate-700 hover:bg-slate-800/40 cursor-pointer'
                    } ${opt.value === 'auto' ? 'sm:col-span-2' : ''}`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-sm text-slate-100">{opt.label}</span>
                        {!opt.supported && (
                          <span className="text-[10px] font-medium text-amber-400">
                            (Trình duyệt không hỗ trợ)
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-400 mt-0.5 leading-snug">
                        {opt.description}
                      </p>
                    </div>
                    <div
                      className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 mt-0.5 ${
                        isSelected
                          ? 'border-indigo-500 bg-indigo-600 text-white'
                          : 'border-slate-700 bg-slate-900'
                      }`}
                    >
                      {isSelected && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* GPU & Codec note */}
          <div className="p-3 bg-slate-950/60 rounded-xl border border-slate-800/80 flex items-center justify-between gap-2 text-xs text-slate-400">
            <span className="flex items-center gap-1.5 shrink-0">
              <Cpu className="w-3.5 h-3.5 text-emerald-400" />
              <span>Ưu tiên phần cứng GPU:</span>
            </span>
            <span className="font-mono font-medium text-slate-200 text-right">
              AV1 / H.265 / H.264 / VP9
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
