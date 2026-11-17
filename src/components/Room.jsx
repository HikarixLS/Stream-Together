import React, { useEffect, useState, useRef } from 'react';
import {
  registerPeer,
  listenToPeers,
  updatePeerSharingStatus,
  leaveRoom
} from '../services/firebase';
import { getIceServers, QUALITY_PRESETS, CONTENT_HINTS } from '../config';
import { MeshManager } from '../services/webrtc';
import { audioController } from '../services/audio';
import StreamPlayer from './StreamPlayer';
import ControlBar from './ControlBar';
import QualitySettingsModal from './QualitySettingsModal';
import { Tv, Sparkles, Loader2, AlertCircle } from 'lucide-react';

export default function Room({ roomId, userName, onLeave }) {
  // Sinh myUid ngẫu nhiên duy nhất cho phiên này
  const [myUid] = useState(() => {
    return 'u_' + Math.random().toString(36).substring(2, 9);
  });

  const [peers, setPeers] = useState(() => ({
    [myUid]: { uid: myUid, name: userName, isSharing: false, joinedAt: Date.now() }
  }));
  const [remoteStreams, setRemoteStreams] = useState({}); // uid -> MediaStream
  const [localStream, setLocalStream] = useState(null);
  const [isScreenSharing, setIsScreenSharing] = useState(false);

  // Spotlight ID (hoặc null nếu ở chế độ Grid)
  const [spotlightId, setSpotlightId] = useState(null);

  // Settings
  const [currentPreset, setCurrentPreset] = useState('high');
  const [currentHint, setCurrentHint] = useState('detail');
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  // ICE Status
  const [iceConfig, setIceConfig] = useState({
    iceServers: [],
    isCloudflareTurn: false,
    mode: 'Đang tải...'
  });
  const [isLoadingIce, setIsLoadingIce] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');

  const meshManagerRef = useRef(null);

  // 1. Khởi tạo ICE Servers & WebRTC MeshManager
  useEffect(() => {
    let isMounted = true;

    async function init() {
      setIsLoadingIce(true);
      const config = await getIceServers();
      if (!isMounted) return;

      setIceConfig(config);
      setIsLoadingIce(false);

      // Khởi tạo Mesh Manager
      const mesh = new MeshManager({
        roomId,
        myUid,
        iceServers: config.iceServers,
        onRemoteStreamAdded: (otherUid, stream) => {
          setRemoteStreams(prev => ({
            ...prev,
            [otherUid]: stream
          }));
        },
        onRemoteStreamRemoved: (otherUid) => {
          setRemoteStreams(prev => {
            const next = { ...prev };
            delete next[otherUid];
            return next;
          });
          // Nếu stream đang spotlight bị tắt, hủy spotlight
          setSpotlightId(current => current === otherUid ? null : current);
        },
        onConnectionStateChange: (otherUid, state) => {
          console.info(`[Room] Peer ${otherUid} state: ${state}`);
        }
      });

      meshManagerRef.current = mesh;

      // 2. Đăng ký Peer vào Firebase Realtime Database
      try {
        await registerPeer(roomId, myUid, userName);
      } catch (err) {
        console.error('[Room] Lỗi đăng ký peer:', err);
        setErrorMessage('Không thể kết nối Firebase Realtime Database. Vui lòng kiểm tra cấu hình mạng.');
      }

      const lastSharingMap = {};

      // 3. Lắng nghe danh sách peers trong phòng
      const unsubPeers = listenToPeers(
        roomId,
        (newPeer) => {
          if (newPeer.uid !== myUid) {
            console.info(`[Room] Peer mới tham gia: ${newPeer.name} (${newPeer.uid})`);
            lastSharingMap[newPeer.uid] = Boolean(newPeer.isSharing);
            mesh.createPeerConnection(newPeer.uid);
          }
        },
        (removedUid) => {
          console.info(`[Room] Peer đã rời: ${removedUid}`);
          delete lastSharingMap[removedUid];
          mesh.removePeer(removedUid);
        },
        (allPeers) => {
          setPeers(prev => ({
            ...prev,
            [myUid]: { uid: myUid, name: userName, isSharing: false, joinedAt: Date.now() },
            ...(allPeers || {})
          }));

          // Tự động đồng bộ kết nối khi có peer bắt đầu hoặc ngừng stream (tương đương tự động F5)
          if (allPeers) {
            for (const [pUid, pData] of Object.entries(allPeers)) {
              if (pUid !== myUid) {
                const prevSharing = lastSharingMap[pUid];
                const currSharing = Boolean(pData.isSharing);

                if (prevSharing !== undefined && prevSharing !== currSharing) {
                  console.info(`[Room] Peer ${pUid} đổi trạng thái sharing -> ${currSharing}`);
                  lastSharingMap[pUid] = currSharing;
                  if (currSharing) {
                    mesh.restartPeerConnection(pUid);
                  } else {
                    setRemoteStreams(prev => {
                      const next = { ...prev };
                      delete next[pUid];
                      return next;
                    });
                  }
                } else if (prevSharing === undefined) {
                  lastSharingMap[pUid] = currSharing;
                }
              }
            }
          }
        }
      );

      return () => {
        unsubPeers();
      };
    }

    const cleanupInit = init();

    return () => {
      isMounted = false;
      if (meshManagerRef.current) {
        meshManagerRef.current.destroy();
      }
      audioController.cleanup();
      leaveRoom(roomId, myUid);
    };
  }, [roomId, myUid, userName]);

  // Xử lý Bắt đầu / Dừng chia sẻ màn hình
  const handleToggleScreenShare = async () => {
    if (isScreenSharing) {
      // Dừng chia sẻ
      if (meshManagerRef.current) {
        meshManagerRef.current.stopScreenShare();
      }
      setLocalStream(null);
      setIsScreenSharing(false);
      await updatePeerSharingStatus(roomId, myUid, false);
      if (spotlightId === 'local') {
        setSpotlightId(null);
      }
    } else {
      // Bắt đầu chia sẻ
      try {
        setErrorMessage('');
        if (!meshManagerRef.current) return;

        const stream = await meshManagerRef.current.startScreenShare(currentPreset, currentHint);
        setLocalStream(stream);
        setIsScreenSharing(true);
        await updatePeerSharingStatus(roomId, myUid, true);

        // Lắng nghe khi người dùng bấm "Stop sharing" trên thanh browser
        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack) {
          videoTrack.onended = async () => {
            setLocalStream(null);
            setIsScreenSharing(false);
            await updatePeerSharingStatus(roomId, myUid, false);
            setSpotlightId(curr => curr === 'local' ? null : curr);
          };
        }
      } catch (err) {
        if (err.name !== 'NotAllowedError') {
          console.error('[Room] Lỗi chia sẻ màn hình:', err);
          setErrorMessage('Không thể khởi chạy chia sẻ màn hình: ' + err.message);
        }
      }
    }
  };

  // Thay đổi Preset chất lượng trực tiếp trong lúc stream
  const handleChangePreset = async (presetKey) => {
    setCurrentPreset(presetKey);
    if (meshManagerRef.current) {
      await meshManagerRef.current.updateQualityPreset(presetKey);
    }
  };

  // Thay đổi Chế độ Game / Phim trực tiếp
  const handleChangeHint = (hintKey) => {
    setCurrentHint(hintKey);
    if (meshManagerRef.current) {
      meshManagerRef.current.updateContentHint(hintKey);
    }
  };

  // Toggle Spotlight
  const handleToggleSpotlight = (id) => {
    setSpotlightId(prev => prev === id ? null : id);
  };

  // Rời phòng lập tức không để mạng làm treo UI
  const handleLeaveRoom = () => {
    try {
      if (meshManagerRef.current) {
        meshManagerRef.current.destroy();
      }
      audioController.cleanup();
      leaveRoom(roomId, myUid).catch(() => {});
    } catch (e) {
      console.warn('Lỗi khi rời phòng:', e);
    }
    onLeave();
  };

  // Danh sách các luồng đang hoạt động (Local + Remotes)
  const activeStreams = [];
  if (localStream) {
    activeStreams.push({
      id: 'local',
      isLocal: true,
      name: userName,
      stream: localStream,
      qualityLabel: QUALITY_PRESETS[currentPreset]?.badge,
      contentHintLabel: CONTENT_HINTS[currentHint]?.label,
    });
  }

  for (const [peerUid, stream] of Object.entries(remoteStreams)) {
    const peerInfo = peers[peerUid];
    // Chỉ hiển thị khung stream trên sân khấu nếu thành viên đó thực sự đang chia sẻ (isSharing === true)
    if (peerInfo && peerInfo.isSharing) {
      activeStreams.push({
        id: peerUid,
        isLocal: false,
        name: peerInfo.name || 'Người dùng',
        stream: stream,
        qualityLabel: null,
        contentHintLabel: null,
      });
    }
  }

  const spotlightStream = activeStreams.find(s => s.id === spotlightId);
  const otherStreams = activeStreams.filter(s => s.id !== spotlightId);

  return (
    <div className="flex flex-col h-screen w-screen bg-slate-950 text-slate-100 overflow-hidden select-none">
      {/* Alert Error nếu có */}
      {errorMessage && (
        <div className="bg-red-500/20 border-b border-red-500/30 px-4 py-2 flex items-center justify-between text-xs text-red-300 z-50">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button
            onClick={() => setErrorMessage('')}
            className="text-red-300 hover:text-white font-bold ml-4"
          >
            ✕
          </button>
        </div>
      )}

      {/* STAGE AREA (Khu vực sân khấu - Chiếm tối đa diện tích) */}
      <main className="flex-1 relative p-3 sm:p-4 overflow-hidden flex flex-col justify-center items-center">
        {activeStreams.length === 0 ? (
          /* Trạng thái chưa có ai chia sẻ */
          <div className="max-w-md w-full text-center p-8 rounded-3xl bg-slate-900/40 border border-slate-800/80 backdrop-blur-md shadow-2xl flex flex-col items-center">
            <div className="w-16 h-16 rounded-2xl bg-indigo-600/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400 mb-5 shadow-inner">
              <Tv className="w-8 h-8" />
            </div>

            <h3 className="text-lg font-bold text-slate-100 mb-2">
              Sân khấu đang chờ người phát
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed mb-6">
              Chưa có thành viên nào chia sẻ màn hình. Hãy bấm nút dưới đây để stream game, phim hoặc bài thuyết trình kèm âm thanh cho cả phòng cùng xem.
            </p>

            <button
              onClick={handleToggleScreenShare}
              className="px-6 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold shadow-lg shadow-indigo-600/30 transition-all flex items-center gap-2 active:scale-95"
            >
              <Sparkles className="w-4 h-4" />
              <span>Bắt đầu chia sẻ màn hình</span>
            </button>
          </div>
        ) : spotlightStream ? (
          /* Chế độ SPOTLIGHT (Một màn hình làm trung tâm, các luồng còn lại làm thumbnail) */
          <div className="w-full h-full flex flex-col gap-3">
            {/* Trung tâm Spotlight */}
            <div className="flex-1 w-full min-h-0">
              <StreamPlayer
                key={spotlightStream.id}
                id={spotlightStream.id}
                stream={spotlightStream.stream}
                name={spotlightStream.name}
                isLocal={spotlightStream.isLocal}
                isSpotlight={true}
                onToggleSpotlight={() => handleToggleSpotlight(spotlightStream.id)}
                qualityLabel={spotlightStream.qualityLabel}
                contentHintLabel={spotlightStream.contentHintLabel}
              />
            </div>

            {/* Dải thumbnail của các stream khác */}
            {otherStreams.length > 0 && (
              <div className="h-32 sm:h-36 shrink-0 flex items-center gap-3 overflow-x-auto py-1">
                {otherStreams.map(s => (
                  <div key={s.id} className="h-full aspect-video shrink-0">
                    <StreamPlayer
                      id={s.id}
                      stream={s.stream}
                      name={s.name}
                      isLocal={s.isLocal}
                      isSpotlight={false}
                      onToggleSpotlight={() => handleToggleSpotlight(s.id)}
                      qualityLabel={s.qualityLabel}
                      contentHintLabel={s.contentHintLabel}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          /* Chế độ GRID (Lưới cân đối các màn hình) */
          <div
            className={`w-full h-full grid gap-3 sm:gap-4 ${
              activeStreams.length === 1
                ? 'grid-cols-1'
                : activeStreams.length === 2
                ? 'grid-cols-1 md:grid-cols-2'
                : 'grid-cols-1 sm:grid-cols-2'
            }`}
          >
            {activeStreams.map(s => (
              <StreamPlayer
                key={s.id}
                id={s.id}
                stream={s.stream}
                name={s.name}
                isLocal={s.isLocal}
                isSpotlight={false}
                onToggleSpotlight={() => handleToggleSpotlight(s.id)}
                qualityLabel={s.qualityLabel}
                contentHintLabel={s.contentHintLabel}
              />
            ))}
          </div>
        )}
      </main>

      {/* THANH ĐIỀU KHIỂN DƯỚI CÙNG (DOCK BAR) */}
      <ControlBar
        roomId={roomId}
        peers={peers}
        myUid={myUid}
        isScreenSharing={isScreenSharing}
        onToggleScreenShare={handleToggleScreenShare}
        currentPreset={currentPreset}
        onChangePreset={handleChangePreset}
        currentHint={currentHint}
        onChangeHint={handleChangeHint}
        onOpenSettings={() => setIsSettingsOpen(true)}
        onLeaveRoom={handleLeaveRoom}
        iceServerMode={iceConfig.mode}
        isCloudflareTurn={iceConfig.isCloudflareTurn}
      />

      {/* Modal Cài đặt 4 Mức Chất lượng Stream (Đổi trực tiếp khi live) */}
      <QualitySettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        currentPreset={currentPreset}
        onChangePreset={handleChangePreset}
        currentHint={currentHint}
        onChangeHint={handleChangeHint}
        isStreaming={isScreenSharing}
      />
    </div>
  );
}
