import React, { useState, useEffect } from 'react';
import Home from './components/Home';
import Room from './components/Room';
import { UserCheck, ArrowRight } from 'lucide-react';
import { audioController } from './services/audio';
import { getSessionUid } from './services/firebase';

export default function App() {
  // Đảm bảo session UID luôn sẵn sàng cho phiên làm việc hiện tại
  useState(() => getSessionUid());

  const [roomId, setRoomId] = useState(() => {
    const hash = window.location.hash.replace(/^#\/?/, '').trim();
    return hash || null;
  });

  const [userName, setUserName] = useState(() => {
    return localStorage.getItem('st_username') || '';
  });

  // Tự động kích hoạt AudioContext khi người dùng chạm hoặc click lần đầu
  useEffect(() => {
    const resumeAudio = () => {
      audioController.getAudioContext();
    };
    window.addEventListener('click', resumeAudio, { once: true });
    window.addEventListener('touchstart', resumeAudio, { once: true });
    return () => {
      window.removeEventListener('click', resumeAudio);
      window.removeEventListener('touchstart', resumeAudio);
    };
  }, []);

  // Nếu người dùng vào qua link mời trực tiếp và chưa có tên hiển thị
  const [needsNamePrompt, setNeedsNamePrompt] = useState(false);
  const [tempName, setTempName] = useState('');

  // Khôi phục quyền Admin và Mật khẩu từ sessionStorage khi reload F5 / Ctrl + F5
  const [isCreator, setIsCreator] = useState(() => {
    const hash = window.location.hash.replace(/^#\/?/, '').trim();
    if (!hash) return false;
    try {
      return sessionStorage.getItem(`st_admin_${hash}`) === 'true';
    } catch {
      return false;
    }
  });

  const [initialPassword, setInitialPassword] = useState(() => {
    const hash = window.location.hash.replace(/^#\/?/, '').trim();
    if (!hash) return '';
    try {
      return sessionStorage.getItem(`st_pass_${hash}`) || '';
    } catch {
      return '';
    }
  });

  // Lắng nghe thay đổi URL Hash
  useEffect(() => {
    const handleHashChange = () => {
      const hash = window.location.hash.replace(/^#\/?/, '').trim();
      setRoomId(hash || null);
      if (hash) {
        try {
          setIsCreator(sessionStorage.getItem(`st_admin_${hash}`) === 'true');
          setInitialPassword(sessionStorage.getItem(`st_pass_${hash}`) || '');
        } catch {
          setIsCreator(false);
          setInitialPassword('');
        }
      } else {
        setIsCreator(false);
        setInitialPassword('');
      }
    };

    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  // Kiểm tra xem có cần nhập tên khi vào phòng qua URL không
  useEffect(() => {
    if (roomId && !userName.trim()) {
      setNeedsNamePrompt(true);
    } else {
      setNeedsNamePrompt(false);
    }
  }, [roomId, userName]);

  const handleJoinRoom = (targetRoomId, chosenName, creator = false, pass = '') => {
    setUserName(chosenName);
    setIsCreator(creator);
    setInitialPassword(pass);
    localStorage.setItem('st_username', chosenName);
    try {
      if (creator) {
        sessionStorage.setItem(`st_admin_${targetRoomId}`, 'true');
      } else {
        sessionStorage.removeItem(`st_admin_${targetRoomId}`);
      }
      if (pass) {
        sessionStorage.setItem(`st_pass_${targetRoomId}`, pass);
      } else {
        sessionStorage.removeItem(`st_pass_${targetRoomId}`);
      }
    } catch (e) {}
    window.location.hash = targetRoomId;
    setRoomId(targetRoomId);
  };

  const handleLeaveRoom = () => {
    if (roomId) {
      try {
        sessionStorage.removeItem(`st_admin_${roomId}`);
        sessionStorage.removeItem(`st_pass_${roomId}`);
      } catch (e) {}
    }
    try {
      window.history.pushState(null, '', window.location.pathname);
    } catch (e) {
      window.location.hash = '';
    }
    setRoomId(null);
    setIsCreator(false);
    setInitialPassword('');
  };

  const handleConfirmName = (e) => {
    e.preventDefault();
    if (!tempName.trim()) return;
    const finalName = tempName.trim();
    setUserName(finalName);
    localStorage.setItem('st_username', finalName);
    setNeedsNamePrompt(false);
  };

  // 1. Popup nhập tên nếu vào thẳng qua link mời mà chưa có tên
  if (roomId && needsNamePrompt) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center p-4 selection:bg-indigo-600 selection:text-white">
        <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 sm:p-8 shadow-2xl">
          <div className="w-12 h-12 rounded-xl bg-indigo-600/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400 mb-4">
            <UserCheck className="w-6 h-6" />
          </div>

          <h2 className="text-xl font-bold text-white mb-1">
            Chào mừng bạn đến phòng stream
          </h2>
          <p className="text-xs text-slate-400 mb-6 font-mono">
            Mã phòng: <span className="text-indigo-400 font-semibold">{roomId}</span>
          </p>

          <form onSubmit={handleConfirmName} className="space-y-4">
            <div>
              <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider mb-2">
                Nhập tên của bạn để bạn bè nhận ra
              </label>
              <input
                type="text"
                autoFocus
                value={tempName}
                onChange={(e) => setTempName(e.target.value)}
                placeholder="Ví dụ: Alex, Tuấn..."
                className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all text-sm"
              />
            </div>

            <button
              type="submit"
              disabled={!tempName.trim()}
              className="w-full py-2.5 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-bold text-sm shadow-lg shadow-indigo-600/20 transition-all flex items-center justify-center gap-2"
            >
              <span>Vào xem phòng</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </form>
        </div>
      </div>
    );
  }

  // 2. Vào phòng
  if (roomId && userName) {
    return (
      <Room
        roomId={roomId}
        userName={userName}
        isCreator={isCreator}
        initialPassword={initialPassword}
        onLeave={handleLeaveRoom}
      />
    );
  }

  // 3. Trang chủ
  return <Home onJoinRoom={handleJoinRoom} />;
}
