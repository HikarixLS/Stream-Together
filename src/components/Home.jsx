import React, { useState } from 'react';
import { Tv, Sparkles, Shield, Volume2, ArrowRight, Video, Zap, Users } from 'lucide-react';

export default function Home({ onJoinRoom }) {
  const [name, setName] = useState(() => localStorage.getItem('st_username') || '');
  const [roomIdInput, setRoomIdInput] = useState('');
  const [error, setError] = useState('');

  // Sinh mã phòng ngẫu nhiên gọn gàng: room-xxxxxx
  const generateRoomId = () => {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    let id = '';
    for (let i = 0; i < 6; i++) {
      id += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return `room-${id}`;
  };

  const handleCreateRoom = (e) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('Vui lòng nhập tên hiển thị của bạn');
      return;
    }
    localStorage.setItem('st_username', name.trim());
    const newRoomId = generateRoomId();
    onJoinRoom(newRoomId, name.trim());
  };

  const handleJoinExistingRoom = (e) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('Vui lòng nhập tên hiển thị của bạn');
      return;
    }
    let sanitizedId = roomIdInput.trim();
    if (!sanitizedId) {
      setError('Vui lòng nhập mã phòng hoặc dán link');
      return;
    }
    // Trích xuất roomId nếu người dùng dán cả URL
    if (sanitizedId.includes('#')) {
      sanitizedId = sanitizedId.split('#')[1];
    }
    if (sanitizedId.startsWith('/')) {
      sanitizedId = sanitizedId.replace(/^\/+/, '');
    }
    localStorage.setItem('st_username', name.trim());
    onJoinRoom(sanitizedId, name.trim());
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col justify-between selection:bg-indigo-600 selection:text-white">
      {/* Background ambient glow */}
      <div className="fixed inset-0 pointer-events-none overflow-hidden">
        <div className="absolute -top-40 -left-40 w-96 h-96 bg-indigo-600/15 rounded-full blur-[128px]" />
        <div className="absolute top-1/2 -right-40 w-96 h-96 bg-purple-600/15 rounded-full blur-[128px]" />
      </div>

      {/* Header */}
      <header className="relative z-10 border-b border-slate-800/80 bg-slate-950/60 backdrop-blur-md px-6 py-4">
        <div className="max-w-6xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-gradient-to-tr from-indigo-600 to-violet-500 rounded-xl shadow-lg shadow-indigo-600/20">
              <Tv className="w-5 h-5 text-white" />
            </div>
            <span className="font-bold text-lg tracking-tight bg-gradient-to-r from-white via-slate-200 to-indigo-300 bg-clip-text text-transparent">
              Stream Together
            </span>
          </div>

          <div className="flex items-center gap-2 text-xs text-slate-400">
            <span className="inline-block w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
            <span>P2P WebRTC Mesh</span>
          </div>
        </div>
      </header>

      {/* Main Container */}
      <main className="relative z-10 max-w-4xl mx-auto px-4 py-12 flex-1 flex flex-col justify-center items-center">
        {/* Hero title */}
        <div className="text-center max-w-2xl mb-10">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 text-xs font-semibold mb-4">
            <Sparkles className="w-3.5 h-3.5" />
            <span>Chuyên dụng Stream Màn hình & Âm thanh Hệ thống</span>
          </div>
          <h1 className="text-3xl sm:text-5xl font-extrabold tracking-tight text-white mb-4 leading-tight">
            Xem chung mượt mà <br className="hidden sm:inline" />
            <span className="bg-gradient-to-r from-indigo-400 via-purple-300 to-pink-400 bg-clip-text text-transparent">
              Việt Nam – Quốc Tế
            </span>
          </h1>
          <p className="text-sm sm:text-base text-slate-400 leading-relaxed">
            Thiết kế tối ưu cho nhóm nhỏ (2–5 người) chơi game, xem phim hoặc làm việc cùng nhau.
            Hỗ trợ Cloudflare TURN định tuyến mượt mà, bộ chọn 4 mức chất lượng lên tới 4K 60fps và kích âm 200%.
          </p>
        </div>

        {/* Card Form */}
        <div className="w-full max-w-md bg-slate-900/90 border border-slate-800 rounded-2xl p-6 sm:p-8 shadow-2xl backdrop-blur-xl">
          {error && (
            <div className="mb-4 p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-xs font-medium">
              {error}
            </div>
          )}

          {/* Tên hiển thị */}
          <div className="mb-6">
            <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider mb-2">
              Tên hiển thị của bạn
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError('');
              }}
              placeholder="Ví dụ: Alex, Tuấn Anh, Hikari..."
              className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all text-sm"
            />
          </div>

          {/* Nút Tạo phòng mới */}
          <button
            onClick={handleCreateRoom}
            className="w-full py-3 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-sm shadow-lg shadow-indigo-600/30 transition-all flex items-center justify-center gap-2 group active:scale-[0.98]"
          >
            <span>Tạo phòng stream mới</span>
            <ArrowRight className="w-4 h-4 group-hover:translate-x-0.5 transition-transform" />
          </button>

          <div className="relative my-6 text-center">
            <div className="absolute inset-0 flex items-center">
              <div className="w-full border-t border-slate-800"></div>
            </div>
            <span className="relative bg-slate-900 px-3 text-xs text-slate-500 uppercase tracking-wider">
              hoặc tham gia phòng có sẵn
            </span>
          </div>

          {/* Form tham gia phòng */}
          <form onSubmit={handleJoinExistingRoom} className="space-y-3">
            <div className="flex gap-2">
              <input
                type="text"
                value={roomIdInput}
                onChange={(e) => {
                  setRoomIdInput(e.target.value);
                  if (error) setError('');
                }}
                placeholder="Nhập mã phòng (vd: room-k8x1)"
                className="flex-1 px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all text-sm font-mono"
              />
              <button
                type="submit"
                className="px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-sm transition-all active:scale-[0.98]"
              >
                Vào
              </button>
            </div>
          </form>
        </div>

        {/* 4 Feature Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4 mt-12 w-full max-w-4xl">
          <div className="bg-slate-900/50 border border-slate-800/80 rounded-xl p-4">
            <div className="p-2 bg-indigo-500/10 text-indigo-400 rounded-lg w-fit mb-2">
              <Shield className="w-4 h-4" />
            </div>
            <h4 className="text-xs font-bold text-slate-200 mb-1">Cloudflare TURN</h4>
            <p className="text-[11px] text-slate-400">
              Định tuyến mượt mà xuyên lục địa, tự động failover sang STUN dự phòng.
            </p>
          </div>

          <div className="bg-slate-900/50 border border-slate-800/80 rounded-xl p-4">
            <div className="p-2 bg-purple-500/10 text-purple-400 rounded-lg w-fit mb-2">
              <Zap className="w-4 h-4" />
            </div>
            <h4 className="text-xs font-bold text-slate-200 mb-1">4 Mức Chất lượng</h4>
            <p className="text-[11px] text-slate-400">
              Từ tiết kiệm 720p tới Ultra 4K 60fps (18 Mbps), đổi trực tiếp khi đang live.
            </p>
          </div>

          <div className="bg-slate-900/50 border border-slate-800/80 rounded-xl p-4">
            <div className="p-2 bg-emerald-500/10 text-emerald-400 rounded-lg w-fit mb-2">
              <Volume2 className="w-4 h-4" />
            </div>
            <h4 className="text-xs font-bold text-slate-200 mb-1">Kích âm thanh 200%</h4>
            <p className="text-[11px] text-slate-400">
              Web Audio GainNode khuếch đại âm thanh phim, game nhỏ độc lập cho từng người xem.
            </p>
          </div>

          <div className="bg-slate-900/50 border border-slate-800/80 rounded-xl p-4">
            <div className="p-2 bg-pink-500/10 text-pink-400 rounded-lg w-fit mb-2">
              <Users className="w-4 h-4" />
            </div>
            <h4 className="text-xs font-bold text-slate-200 mb-1">P2P Mesh Tối giản</h4>
            <p className="text-[11px] text-slate-400">
              Không cần micro, không chat thừa thãi, dồn 100% diện tích màn hình cho stream.
            </p>
          </div>
        </div>
      </main>

      {/* Footer */}
      <footer className="relative z-10 border-t border-slate-800/80 bg-slate-950/80 px-6 py-4 text-center text-xs text-slate-500">
        Stream Together • Máy chủ Signaling Firebase RTDB • Mã nguồn mở trên GitHub
      </footer>
    </div>
  );
}
