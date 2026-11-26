import React, { useState } from 'react';
import { Tv, Sparkles, Shield, Volume2, ArrowRight, Zap, Users, Lock, Key, PlusCircle, LogIn } from 'lucide-react';
import { getSessionUid, inspectRoom } from '../services/firebase';

export default function Home({ onJoinRoom }) {
  // Đảm bảo session UID luôn sẵn sàng cho phiên làm việc hiện tại
  const [myUid] = useState(() => getSessionUid());
  const [tab, setTab] = useState('create'); // 'create' | 'join'
  const [name, setName] = useState(() => localStorage.getItem('st_username') || '');

  // Tạo phòng mới
  const [customRoomId, setCustomRoomId] = useState('');
  const [createPassword, setCreatePassword] = useState('');

  // Vào phòng có sẵn
  const [roomIdInput, setRoomIdInput] = useState('');
  const [joinPasswordInput, setJoinPasswordInput] = useState('');

  const [isCheckingRoom, setIsCheckingRoom] = useState(false);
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

  const handleCreateRoom = async (e) => {
    e.preventDefault();
    if (isCheckingRoom) return;
    if (!name.trim()) {
      setError('Vui lòng nhập tên hiển thị của bạn');
      return;
    }

    let finalRoomId = '';
    if (customRoomId.trim()) {
      // Sanitize mã phòng tự đặt (chữ thường, số, dấu gạch nối)
      finalRoomId = customRoomId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
      if (finalRoomId.length < 3) {
        setError('Mã phòng tự đặt cần có ít nhất 3 ký tự');
        return;
      }
    } else {
      finalRoomId = generateRoomId();
    }

    setError('');
    setIsCheckingRoom(true);

    try {
      // Kiểm tra trạng thái phòng trên Firebase trước khi tạo để tránh đụng 2 Admin
      const roomStatus = await inspectRoom(finalRoomId);

      // Nếu phòng đã có người hoạt động và người tạo không phải là Admin hiện tại
      if (roomStatus.exists && roomStatus.adminUid !== myUid) {
        const enteredPass = createPassword.trim();

        if (roomStatus.hasPassword && enteredPass !== roomStatus.password) {
          setError(`Phòng "${finalRoomId}" đã tồn tại và có mật khẩu bảo vệ. Vui lòng nhập đúng mật khẩu phòng để tham gia với tư cách Thành viên.`);
          setIsCheckingRoom(false);
          return;
        }

        // Phòng không có mật khẩu (hoặc nhập đúng mật khẩu): tự động vào với tư cách Thành viên (isAdmin: false)
        localStorage.setItem('st_username', name.trim());
        try {
          sessionStorage.removeItem(`st_admin_${finalRoomId}`);
          sessionStorage.setItem(
            `st_notice_${finalRoomId}`,
            'Phòng này đã được mở trước đó, bạn đã tham gia với tư cách Thành viên'
          );
          if (roomStatus.hasPassword && enteredPass) {
            sessionStorage.setItem(`st_pass_${finalRoomId}`, enteredPass);
          } else {
            sessionStorage.removeItem(`st_pass_${finalRoomId}`);
          }
        } catch (err) {}

        setIsCheckingRoom(false);
        onJoinRoom(finalRoomId, name.trim(), false, roomStatus.hasPassword ? enteredPass : '');
        return;
      }

      // Phòng hoàn toàn trống (hoặc chính Admin hiện tại quay lại): cấp quyền Admin
      localStorage.setItem('st_username', name.trim());
      try {
        sessionStorage.setItem(`st_admin_${finalRoomId}`, 'true');
        sessionStorage.removeItem(`st_notice_${finalRoomId}`);
        if (createPassword.trim()) {
          sessionStorage.setItem(`st_pass_${finalRoomId}`, createPassword.trim());
        } else {
          sessionStorage.removeItem(`st_pass_${finalRoomId}`);
        }
      } catch (err) {}
      setIsCheckingRoom(false);
      onJoinRoom(finalRoomId, name.trim(), true, createPassword.trim());
    } catch (err) {
      setIsCheckingRoom(false);
      setError('Không thể kiểm tra trạng thái phòng. Vui lòng thử lại.');
    }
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
    try {
      sessionStorage.removeItem(`st_admin_${sanitizedId}`);
      if (joinPasswordInput.trim()) {
        sessionStorage.setItem(`st_pass_${sanitizedId}`, joinPasswordInput.trim());
      } else {
        sessionStorage.removeItem(`st_pass_${sanitizedId}`);
      }
    } catch (e) {}
    onJoinRoom(sanitizedId, name.trim(), false, joinPasswordInput.trim());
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
      <main className="relative z-10 max-w-4xl mx-auto px-4 py-10 flex-1 flex flex-col justify-center items-center">
        {/* Hero title */}
        <div className="text-center max-w-2xl mb-8">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 text-xs font-semibold mb-3">
            <Sparkles className="w-3.5 h-3.5" />
            <span>Chuyên dụng Stream Màn hình & Âm thanh Hệ thống</span>
          </div>
          <h1 className="text-3xl sm:text-5xl font-extrabold tracking-tight text-white mb-3 leading-tight">
            Xem chung mượt mà <br className="hidden sm:inline" />
            <span className="bg-gradient-to-r from-indigo-400 via-purple-300 to-pink-400 bg-clip-text text-transparent">
              Việt Nam – Quốc Tế
            </span>
          </h1>
          <p className="text-xs sm:text-sm text-slate-400 leading-relaxed max-w-xl mx-auto">
            Hỗ trợ phân quyền 1 Admin duy nhất, mật khẩu bảo vệ phòng, độ phân giải thật tới 60fps không upscale và kích âm 200%.
          </p>
        </div>

        {/* Card Form */}
        <div className="w-full max-w-md bg-slate-900/90 border border-slate-800 rounded-3xl p-6 sm:p-7 shadow-2xl backdrop-blur-xl">
          {error && (
            <div className="mb-4 p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-xs font-medium">
              {error}
            </div>
          )}

          {/* Tên hiển thị chung */}
          <div className="mb-5">
            <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider mb-2">
              Tên hiển thị của bạn <span className="text-red-400">*</span>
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

          {/* Tab Switcher: Tạo phòng mới vs Vào phòng có sẵn */}
          <div className="flex p-1 bg-slate-950 rounded-2xl border border-slate-800/80 mb-5">
            <button
              onClick={() => { setTab('create'); setError(''); }}
              className={`flex-1 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-all ${
                tab === 'create'
                  ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <PlusCircle className="w-3.5 h-3.5" />
              <span>Tạo phòng mới (Admin)</span>
            </button>
            <button
              onClick={() => { setTab('join'); setError(''); }}
              className={`flex-1 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-all ${
                tab === 'join'
                  ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <LogIn className="w-3.5 h-3.5" />
              <span>Vào phòng có sẵn</span>
            </button>
          </div>

          {tab === 'create' ? (
            /* TAB TẠO PHÒNG MỚI (LÀM ADMIN) */
            <form onSubmit={handleCreateRoom} className="space-y-4">
              {/* Ô tự đặt mã phòng */}
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5 flex items-center justify-between">
                  <span>Mã phòng tự đặt</span>
                  <span className="text-[10px] text-slate-500 font-normal">Tùy chọn</span>
                </label>
                <div className="relative">
                  <span className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500 font-mono text-xs">
                    #
                  </span>
                  <input
                    type="text"
                    value={customRoomId}
                    onChange={(e) => setCustomRoomId(e.target.value)}
                    placeholder="Để trống sẽ tự sinh mã ngẫu nhiên"
                    className="w-full pl-8 pr-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all text-xs font-mono"
                  />
                </div>
              </div>

              {/* Ô đặt mật khẩu phòng */}
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5 flex items-center justify-between">
                  <span className="flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-indigo-400" />
                    <span>Mật khẩu phòng</span>
                  </span>
                  <span className="text-[10px] text-slate-500 font-normal">Tùy chọn</span>
                </label>
                <input
                  type="password"
                  value={createPassword}
                  onChange={(e) => setCreatePassword(e.target.value)}
                  placeholder="Để trống là phòng mở công khai"
                  className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all text-xs"
                />
              </div>

              {/* Nút Tạo phòng */}
              <button
                type="submit"
                disabled={isCheckingRoom}
                className="w-full py-3 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 text-white font-bold text-xs sm:text-sm shadow-lg shadow-indigo-600/30 transition-all flex items-center justify-center gap-2 group active:scale-[0.98] mt-2"
              >
                <span>{isCheckingRoom ? 'Đang kiểm tra phòng...' : 'Tạo phòng & Làm Admin'}</span>
                <ArrowRight className="w-4 h-4 group-hover:translate-x-0.5 transition-transform" />
              </button>
            </form>
          ) : (
            /* TAB VÀO PHÒNG CÓ SẴN */
            <form onSubmit={handleJoinExistingRoom} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  Mã phòng hoặc Liên kết <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  value={roomIdInput}
                  onChange={(e) => {
                    setRoomIdInput(e.target.value);
                    if (error) setError('');
                  }}
                  placeholder="Dán mã (vd: room-k8x1) hoặc link phòng"
                  className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all text-xs font-mono"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5 flex items-center justify-between">
                  <span className="flex items-center gap-1.5">
                    <Key className="w-3.5 h-3.5 text-indigo-400" />
                    <span>Mật khẩu phòng</span>
                  </span>
                  <span className="text-[10px] text-slate-500 font-normal">Nếu phòng có cài</span>
                </label>
                <input
                  type="password"
                  value={joinPasswordInput}
                  onChange={(e) => setJoinPasswordInput(e.target.value)}
                  placeholder="Nhập mật khẩu (nếu phòng yêu cầu)"
                  className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all text-xs"
                />
              </div>

              <button
                type="submit"
                className="w-full py-3 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs sm:text-sm shadow-lg shadow-indigo-600/30 transition-all flex items-center justify-center gap-2 group active:scale-[0.98] mt-2"
              >
                <span>Tham gia phòng ngay</span>
                <ArrowRight className="w-4 h-4 group-hover:translate-x-0.5 transition-transform" />
              </button>
            </form>
          )}
        </div>

        {/* 4 Feature Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4 mt-10 w-full max-w-4xl">
          <div className="bg-slate-900/50 border border-slate-800/80 rounded-2xl p-4">
            <div className="p-2 bg-indigo-500/10 text-indigo-400 rounded-xl w-fit mb-2">
              <Shield className="w-4 h-4" />
            </div>
            <h4 className="text-xs font-bold text-slate-200 mb-1">Quyền Admin & Mật khẩu</h4>
            <p className="text-[11px] text-slate-400">
              Chủ phòng có thể cài mật khẩu riêng tư, tự do đổi hoặc gỡ mật khẩu bất kỳ lúc nào.
            </p>
          </div>

          <div className="bg-slate-900/50 border border-slate-800/80 rounded-2xl p-4">
            <div className="p-2 bg-purple-500/10 text-purple-400 rounded-xl w-fit mb-2">
              <Zap className="w-4 h-4" />
            </div>
            <h4 className="text-xs font-bold text-slate-200 mb-1">4 Mức Độ phân giải thật</h4>
            <p className="text-[11px] text-slate-400">
              Từ tiết kiệm 720p tới Độ phân giải thật 60fps (12 Mbps), xử lý CPU nhẹ nhàng không tốn GPU.
            </p>
          </div>

          <div className="bg-slate-900/50 border border-slate-800/80 rounded-2xl p-4">
            <div className="p-2 bg-emerald-500/10 text-emerald-400 rounded-xl w-fit mb-2">
              <Volume2 className="w-4 h-4" />
            </div>
            <h4 className="text-xs font-bold text-slate-200 mb-1">Kích âm thanh 200%</h4>
            <p className="text-[11px] text-slate-400">
              Web Audio GainNode khuếch đại âm thanh phim, game nhỏ độc lập cho từng người xem.
            </p>
          </div>

          <div className="bg-slate-900/50 border border-slate-800/80 rounded-2xl p-4">
            <div className="p-2 bg-pink-500/10 text-pink-400 rounded-xl w-fit mb-2">
              <Users className="w-4 h-4" />
            </div>
            <h4 className="text-xs font-bold text-slate-200 mb-1">P2P Mesh Tối giản</h4>
            <p className="text-[11px] text-slate-400">
              Tự động tái đàm phán hoàn hảo không cần F5, dồn 100% diện tích màn hình cho stream.
            </p>
          </div>
        </div>
      </main>

      {/* Footer */}
      <footer className="relative z-10 border-t border-slate-800/80 bg-slate-950/80 px-6 py-4 text-center text-xs text-slate-500">
        Stream Together • Máy chủ Signaling Firebase RTDB • Tối ưu P2P Mesh
      </footer>
    </div>
  );
}
