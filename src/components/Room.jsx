import React, { useEffect, useState, useRef } from 'react';
import {
  joinRoom,
  registerPeer,
  listenToPeers,
  updatePeerSharingStatus,
  updatePeerWatchPartyState,
  updatePeerAdminStatus,
  leaveRoom,
  inspectRoom,
  updateRoomPassword,
  getSessionUid
} from '../services/firebase';
import { getIceServers, QUALITY_PRESETS, CONTENT_HINTS } from '../config';
import { MeshManager, getActiveConnectionMode, getActiveVideoCodec } from '../services/webrtc';
import { audioController } from '../services/audio';
import StreamPlayer from './StreamPlayer';
import ControlBar from './ControlBar';
import QualitySettingsModal from './QualitySettingsModal';
import AdminPasswordModal from './AdminPasswordModal';
import { Tv, Sparkles, AlertCircle, Info, Lock, Key, ArrowRight, Film } from 'lucide-react';

export default function Room({ roomId, userName, isCreator = false, initialPassword = '', onLeave }) {
  // Dùng chung session UID duy nhất trong cả phiên làm việc (sessionStorage)
  // Đảm bảo khi F5 / Ctrl + F5, myUid không bị đổi, chống trùng lặp node trên Firebase
  const [myUid] = useState(() => getSessionUid());

  // Khôi phục quyền Admin và Mật khẩu từ props hoặc sessionStorage
  const isSessionAdmin = isCreator || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(`st_admin_${roomId}`) === 'true');
  const storedPass = initialPassword || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(`st_pass_${roomId}`) || '' : '');

  const [isAdmin, setIsAdmin] = useState(isSessionAdmin);
  const [roomPassword, setRoomPassword] = useState(storedPass);

  // Trạng thái khóa phòng bằng mật khẩu
  const [isLockedByPassword, setIsLockedByPassword] = useState(false);
  const [expectedPassword, setExpectedPassword] = useState('');
  const [unlockInput, setUnlockInput] = useState('');
  const [unlockError, setUnlockError] = useState('');

  // Admin password modal
  const [showAdminPasswordModal, setShowAdminPasswordModal] = useState(false);

  const [peers, setPeers] = useState(() => ({
    [myUid]: {
      uid: myUid,
      name: userName,
      isAdmin: Boolean(isSessionAdmin),
      role: isSessionAdmin ? 'admin' : 'member',
      roomPassword: storedPass || '',
      isSharing: false,
      joinedAt: Date.now()
    }
  }));
  const [remoteStreams, setRemoteStreams] = useState({}); // uid -> MediaStream
  const [connectionStates, setConnectionStates] = useState({}); // uid -> string
  const [localStream, setLocalStream] = useState(null);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const isScreenSharingRef = useRef(false);

  useEffect(() => {
    isScreenSharingRef.current = isScreenSharing;
  }, [isScreenSharing]);

  // Spotlight ID (hoặc null nếu ở chế độ Grid)
  const [spotlightId, setSpotlightId] = useState(null);

  // Split View khi có đúng 2 stream (tỷ lệ % bên trái [20..80])
  const [splitRatio, setSplitRatio] = useState(50);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const splitContainerRef = useRef(null);

  // Đồng bộ ẩn thanh kéo khi đang Fullscreen và không thao tác trong 3 giây
  const [isStageFullscreen, setIsStageFullscreen] = useState(false);
  const [isStageIdleHidden, setIsStageIdleHidden] = useState(false);
  const stageIdleTimerRef = useRef(null);

  useEffect(() => {
    const handleFsChange = () => {
      const isFs = Boolean(document.fullscreenElement);
      setIsStageFullscreen(isFs);
      if (!isFs) {
        setIsStageIdleHidden(false);
      }
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFsChange);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
  }, []);

  useEffect(() => {
    if (!isStageFullscreen || isDraggingSplit) {
      setIsStageIdleHidden(false);
      if (stageIdleTimerRef.current) clearTimeout(stageIdleTimerRef.current);
      return;
    }

    const resetStageIdleTimer = () => {
      setIsStageIdleHidden(false);
      if (stageIdleTimerRef.current) clearTimeout(stageIdleTimerRef.current);
      stageIdleTimerRef.current = setTimeout(() => {
        setIsStageIdleHidden(true);
      }, 3000);
    };

    resetStageIdleTimer();
    window.addEventListener('mousemove', resetStageIdleTimer);
    window.addEventListener('pointermove', resetStageIdleTimer);
    window.addEventListener('keydown', resetStageIdleTimer);
    window.addEventListener('touchstart', resetStageIdleTimer);

    return () => {
      if (stageIdleTimerRef.current) clearTimeout(stageIdleTimerRef.current);
      window.removeEventListener('mousemove', resetStageIdleTimer);
      window.removeEventListener('pointermove', resetStageIdleTimer);
      window.removeEventListener('keydown', resetStageIdleTimer);
      window.removeEventListener('touchstart', resetStageIdleTimer);
    };
  }, [isStageFullscreen, isDraggingSplit]);

  const handleDividerPointerDown = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
    setIsDraggingSplit(true);
    setIsStageIdleHidden(false);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
  };

  const handleDividerPointerMove = (e) => {
    if (!isDraggingSplit || !splitContainerRef.current) return;
    const rect = splitContainerRef.current.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const rawPercent = ((e.clientX - rect.left) / rect.width) * 100;
    const clampedPercent = Math.min(80, Math.max(20, Number(rawPercent.toFixed(1))));
    setSplitRatio(clampedPercent);
  };

  const endDividerDrag = (e) => {
    if (!isDraggingSplit) return;
    try {
      if (e?.currentTarget?.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {}
    setIsDraggingSplit(false);
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
  };

  // Settings (Mặc định giữ đúng độ phân giải thật của màn hình)
  const [currentPreset, setCurrentPreset] = useState('native');
  const [currentHint, setCurrentHint] = useState('motion');
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [activeStats, setActiveStats] = useState(null); // { width, height, fps, codec }
  const [roomNotice, setRoomNotice] = useState(() => {
    try {
      const msg = sessionStorage.getItem(`st_notice_${roomId}`);
      if (msg) {
        sessionStorage.removeItem(`st_notice_${roomId}`);
        return msg;
      }
    } catch {}
    return '';
  });

  useEffect(() => {
    if (!roomNotice) return;
    const t = setTimeout(() => setRoomNotice(''), 7000);
    return () => clearTimeout(t);
  }, [roomNotice]);

  // Quản lý phục hồi tự động khi chuyển đổi độ phân giải (tự động restart ICE sau 6s nếu disconnected)
  const disconnectedTimersRef = useRef(new Map());

  const handlePeerConnectionStateChange = (otherUid, state) => {
    console.info(`[Room] Peer ${otherUid} state: ${state}`);
    setConnectionStates(prev => ({
      ...prev,
      [otherUid]: state
    }));

    const timers = disconnectedTimersRef.current;
    if (state === 'disconnected') {
      if (!timers.has(otherUid)) {
        const timerId = setTimeout(() => {
          timers.delete(otherUid);
          const currentMesh = meshManagerRef.current;
          const pc = currentMesh?.getPeerConnection(otherUid);
          const curState = pc ? (pc.connectionState !== 'new' ? pc.connectionState : pc.iceConnectionState) : null;
          if (curState === 'disconnected') {
            console.info(`[Room] Peer ${otherUid} vẫn disconnected sau 6s -> Tự động khởi động lại ICE restart`);
            if (typeof pc?.restartIce === 'function') {
              try { pc.restartIce(); } catch (e) {}
            } else if (currentMesh) {
              currentMesh.resetStream().catch(() => {});
            }
          }
        }, 6000);
        timers.set(otherUid, timerId);
      }
    } else if (state === 'connected' || state === 'closed' || state === 'failed') {
      if (timers.has(otherUid)) {
        clearTimeout(timers.get(otherUid));
        timers.delete(otherUid);
      }
    }
  };

  // Trạng thái tuyến kết nối mạng thực tế (IPv6 P2P, IPv4 P2P, Cloudflare TURN)
  const [connectionInfo, setConnectionInfo] = useState(null);
  const [streamCodecs, setStreamCodecs] = useState({}); // { local?: string, [uid]: string }
  const [streamConnectionTypes, setStreamConnectionTypes] = useState({}); // { local?: string, [uid]: string }
  const [localStreamType, setLocalStreamType] = useState(null); // 'screen' | 'local-file' | null
  const [localWatchParty, setLocalWatchParty] = useState(null); // { fileName, isPlaying, currentTime, duration, updatedAt }
  const [isDragOverStage, setIsDragOverStage] = useState(false);
  const [customBitrateMbps, setCustomBitrateMbps] = useState(0);
  const [lockedCodec, setLockedCodec] = useState('auto'); // 'auto' | 'video/av1' | 'video/h265' | 'video/h264' | 'video/vp9'
  const watchPartyCleanupRef = useRef(null);

  // ICE Status
  const [iceConfig, setIceConfig] = useState({
    iceServers: [],
    isCloudflareTurn: false,
    mode: 'Đang tải...'
  });
  const [isLoadingIce, setIsLoadingIce] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');

  const meshManagerRef = useRef(null);
  const unsubPeersRef = useRef(null);

  // Bộ phân xử tự động chống trùng Admin thời gian thực khi có từ 2 peer trở lên cùng giữ isAdmin === true
  const applyPeersWithAdminArbitration = (allPeers, fallbackRole, fallbackPass) => {
    const freshPeers = { ...(allPeers || {}) };
    if (!freshPeers[myUid]) {
      freshPeers[myUid] = {
        uid: myUid,
        name: userName,
        isAdmin: fallbackRole === 'admin',
        role: fallbackRole,
        roomPassword: fallbackPass,
        isSharing: isScreenSharingRef.current,
        joinedAt: Date.now()
      };
    }

    const adminPeers = Object.values(freshPeers)
      .filter(p => p && p.uid && (p.isAdmin === true || p.role === 'admin'))
      .sort((a, b) => {
        const diff = (a.joinedAt || Number.MAX_SAFE_INTEGER) - (b.joinedAt || Number.MAX_SAFE_INTEGER);
        return diff !== 0 ? diff : String(a.uid).localeCompare(String(b.uid));
      });

    if (adminPeers.length >= 2) {
      const primaryAdmin = adminPeers[0];
      const extraAdmins = adminPeers.slice(1);

      extraAdmins.forEach((extra) => {
        freshPeers[extra.uid] = {
          ...extra,
          isAdmin: false,
          role: 'member'
        };
        updatePeerAdminStatus(roomId, extra.uid, false);
      });

      const amIPrimary = primaryAdmin.uid === myUid;
      setIsAdmin(amIPrimary);
      try {
        if (amIPrimary) {
          sessionStorage.setItem(`st_admin_${roomId}`, 'true');
        } else {
          sessionStorage.removeItem(`st_admin_${roomId}`);
          setRoomNotice('Phòng này đã được mở trước đó, bạn đã tham gia với tư cách Thành viên');
        }
      } catch {}
    } else if (adminPeers.length === 1) {
      const soleAdmin = adminPeers[0];
      const amIAdmin = soleAdmin.uid === myUid;
      setIsAdmin(amIAdmin);
      try {
        if (amIAdmin) {
          sessionStorage.setItem(`st_admin_${roomId}`, 'true');
        } else {
          sessionStorage.removeItem(`st_admin_${roomId}`);
        }
      } catch {}
      if (!amIAdmin && soleAdmin.roomPassword) {
        setExpectedPassword(soleAdmin.roomPassword);
      }
    }

    setPeers(freshPeers);
  };

  // 1. Kiểm tra thông tin phòng & Quyền Admin / Mật khẩu
  useEffect(() => {
    let isMounted = true;

    async function init() {
      setIsLoadingIce(true);

      // Kiểm tra trạng thái phòng hiện tại trên Firebase (tránh cấp 2 Admin nếu phòng đã mở)
      const roomInfo = await inspectRoom(roomId);
      if (!isMounted) return;

      const userIsAdmin = !roomInfo.exists || (roomInfo.adminUid && roomInfo.adminUid === myUid);
      let effectiveRole = userIsAdmin ? 'admin' : 'member';
      let effectivePass = storedPass;

      if (userIsAdmin) {
        effectiveRole = 'admin';
        setIsAdmin(true);
        try {
          sessionStorage.setItem(`st_admin_${roomId}`, 'true');
        } catch {}
        if (!effectivePass && roomInfo.password) {
          effectivePass = roomInfo.password;
        }
        setRoomPassword(effectivePass);
        setIsLockedByPassword(false);
      } else {
        // Phòng đã có người hoạt động với Admin khác -> vào với tư cách Thành viên
        setIsAdmin(false);
        try {
          sessionStorage.removeItem(`st_admin_${roomId}`);
        } catch {}
        if (isSessionAdmin && !roomInfo.hasPassword) {
          setRoomNotice('Phòng này đã được mở trước đó, bạn đã tham gia với tư cách Thành viên');
        }
        if (roomInfo.hasPassword) {
          setExpectedPassword(roomInfo.password);
          if (effectivePass && effectivePass === roomInfo.password) {
            setIsLockedByPassword(false);
          } else {
            // Cần nhập mật khẩu mới được vào WebRTC
            setIsLockedByPassword(true);
            setIsLoadingIce(false);
            return;
          }
        } else {
          effectivePass = '';
          setRoomPassword('');
          setIsLockedByPassword(false);
        }
      }

      const config = await getIceServers();
      if (!isMounted) return;

      setIceConfig(config);
      setIsLoadingIce(false);

      // Khởi tạo Mesh Manager theo chuẩn Perfect Negotiation
      const mesh = new MeshManager({
        roomId,
        myUid,
        iceServers: config.iceServers,
        onRemoteStreamAdded: (otherUid, stream) => {
          setRemoteStreams(prev => ({
            ...prev,
            [otherUid]: new MediaStream(stream.getTracks())
          }));
        },
        onRemoteStreamRemoved: (otherUid) => {
          setRemoteStreams(prev => {
            const next = { ...prev };
            delete next[otherUid];
            return next;
          });
          setSpotlightId(current => current === otherUid ? null : current);
        },
        onConnectionStateChange: (otherUid, state) => {
          handlePeerConnectionStateChange(otherUid, state);
        },
        onCodecNegotiationError: (msg) => {
          setErrorMessage(msg);
        },
        onCodecAutoFallback: (nextCodec, msg) => {
          setLockedCodec(nextCodec);
          setRoomNotice(msg);
        },
        onHardwareCodecUnavailable: (msg) => {
          setErrorMessage(msg);
          if (watchPartyCleanupRef.current) {
            watchPartyCleanupRef.current();
            watchPartyCleanupRef.current = null;
          }
          setLocalStream(null);
          setIsScreenSharing(false);
          setLocalStreamType(null);
          setLocalWatchParty(null);
          setSpotlightId(current => current === 'local' ? null : current);
          updatePeerSharingStatus(roomId, myUid, false).catch(err => {
            console.warn('[Room] Không thể cập nhật trạng thái sau khi dừng stream:', err);
          });
        }
      });

      meshManagerRef.current = mesh;

      // Đăng ký Peer vào Firebase qua joinRoom() (chống ghi đè Admin nếu đã có Admin khác)
      try {
        const registeredPeer = await joinRoom(roomId, myUid, userName, effectiveRole, effectivePass);
        if (!isMounted) return;
        const confirmedIsAdmin = Boolean(registeredPeer?.isAdmin);
        effectiveRole = confirmedIsAdmin ? 'admin' : 'member';
        setIsAdmin(confirmedIsAdmin);
        if (!confirmedIsAdmin && isSessionAdmin) {
          setRoomNotice('Phòng này đã được mở trước đó, bạn đã tham gia với tư cách Thành viên');
        }
        try {
          if (confirmedIsAdmin) {
            sessionStorage.setItem(`st_admin_${roomId}`, 'true');
          } else {
            sessionStorage.removeItem(`st_admin_${roomId}`);
          }
        } catch {}
      } catch (err) {
        console.error('[Room] Lỗi đăng ký peer:', err);
        setErrorMessage('Không thể kết nối Firebase Realtime Database. Vui lòng kiểm tra mạng.');
      }

      // Lắng nghe danh sách peers trong phòng kèm bộ phân xử chống trùng Admin
      if (unsubPeersRef.current) {
        unsubPeersRef.current();
      }
      unsubPeersRef.current = listenToPeers(
        roomId,
        (newPeer) => {
          if (newPeer.uid !== myUid) {
            console.info(`[Room] Peer mới tham gia: ${newPeer.name} (${newPeer.uid})`);
            mesh.createPeerConnection(newPeer.uid);
          }
        },
        (removedUid) => {
          console.info(`[Room] Peer đã rời: ${removedUid}`);
          mesh.removePeer(removedUid);
          setPeers(prev => {
            const next = { ...prev };
            delete next[removedUid];
            return next;
          });

          // Tự động khôi phục nếu node của bản thân bị xóa bởi onDisconnect cũ của phiên trước chạy trễ khi F5
          if (removedUid === myUid && isMounted) {
            console.warn('[Room] Node của bản thân bị xóa bởi onDisconnect cũ. Tự động khôi phục ngay...');
            joinRoom(roomId, myUid, userName, effectiveRole, effectivePass).catch(e => {
              console.warn('[Room] Lỗi tự khôi phục peer:', e);
            });
          }
        },
        (allPeers) => {
          applyPeersWithAdminArbitration(allPeers, effectiveRole, effectivePass);
        }
      );
    }

    init();

    return () => {
      isMounted = false;
      if (unsubPeersRef.current) {
        unsubPeersRef.current();
        unsubPeersRef.current = null;
      }
      if (meshManagerRef.current) {
        meshManagerRef.current.destroy();
      }
      audioController.cleanup();
      // Chú ý: Không gọi leaveRoom(roomId, myUid) tại đây khi unmount vì khi F5 / Ctrl + F5,
      // useEffect cleanup sẽ gửi lệnh remove(peerRef) gây xung đột xóa nhầm node bản thân
      // trong lúc trang mới đang kết nối lại.
      // Việc dọn dẹp khi tắt tab thực sự đã có onDisconnect(peerRef).remove() đảm nhiệm,
      // và khi người dùng chủ động nhấn 'Rời phòng', handleLeaveRoom() sẽ xóa chuẩn xác.
    };
  }, [roomId, myUid, userName, isCreator, initialPassword]);

  // 2. Định kỳ 2 giây cập nhật trạng thái kết nối thực tế (IPv6 P2P, IPv4 P2P, Cloudflare TURN)
  useEffect(() => {
    let isCancelled = false;

    const checkConnections = async () => {
      const mesh = meshManagerRef.current;
      if (!mesh) {
        if (!isCancelled) {
          setConnectionInfo(null);
          setStreamCodecs({});
          setStreamConnectionTypes({});
        }
        return;
      }

      // Cập nhật Codec & Loại kết nối cho cả luồng của chính mình (localStream) và luồng của bạn bè (remoteStreams)
      const nextCodecs = {};
      const nextConnTypes = {};
      if (localStream) {
        const localPc = mesh.getConnectedPeerConnection();
        const [localCodec, localMode] = await Promise.all([
          getActiveVideoCodec(localPc, {
            isLocal: true,
            blockedSendMimeTypes: mesh.blockedSendMimeTypes,
            lockedSendCodec: mesh.lockedSendCodec
          }),
          localPc ? getActiveConnectionMode(localPc) : Promise.resolve(null)
        ]);
        if (localCodec) nextCodecs.local = localCodec;
        if (localMode?.label) nextConnTypes.local = localMode.label;
      }

      for (const peerUid of Object.keys(remoteStreams || {})) {
        const pc = mesh.getPeerConnection(peerUid);
        if (!pc) continue;
        const [codec, mode] = await Promise.all([
          getActiveVideoCodec(pc, { isLocal: false }),
          getActiveConnectionMode(pc)
        ]);
        if (codec) nextCodecs[peerUid] = codec;
        if (mode?.label) nextConnTypes[peerUid] = mode.label;
      }

      if (!isCancelled) {
        setStreamCodecs(nextCodecs);
        setStreamConnectionTypes(nextConnTypes);
      }

      // Lấy danh sách các peer đang có kết nối WebRTC hoạt động
      const activePeers = [];
      for (const [uid, peerEntry] of mesh.peers.entries()) {
        const pc = peerEntry.pc;
        if (!pc) continue;
        const state = pc.connectionState !== 'new' ? pc.connectionState : pc.iceConnectionState;
        if (state === 'connected') {
          activePeers.push({
            uid,
            pc,
            name: peers[uid]?.name || 'Thành viên'
          });
        }
      }

      if (activePeers.length === 0) {
        if (!isCancelled) setConnectionInfo(null);
        return;
      }

      // Nếu đang xem một streamer cụ thể (Spotlight hoặc phòng có người đang phát)
      let targetPeer = null;
      if (spotlightId && spotlightId !== 'local' && spotlightId !== myUid) {
        targetPeer = activePeers.find(p => p.uid === spotlightId);
      } else {
        const sharingPeer = activePeers.find(p => peers[p.uid]?.isSharing && p.uid !== myUid);
        if (sharingPeer) {
          targetPeer = sharingPeer;
        } else if (activePeers.length === 1) {
          targetPeer = activePeers[0];
        }
      }

      // Ưu tiên hiển thị đúng tuyến kết nối của streamer đang theo dõi
      if (targetPeer) {
        const modeInfo = await getActiveConnectionMode(targetPeer.pc);
        if (!isCancelled) {
          if (modeInfo) {
            setConnectionInfo({
              ...modeInfo,
              peerName: targetPeer.name,
              totalConnected: activePeers.length
            });
          } else {
            setConnectionInfo(null);
          }
        }
        return;
      }

      // Phòng có từ 3 người trở lên: thu thập trạng thái tất cả các tuyến kết nối
      const modes = [];
      for (const p of activePeers) {
        const m = await getActiveConnectionMode(p.pc);
        if (m) {
          modes.push({ uid: p.uid, name: p.name, ...m });
        }
      }

      if (modes.length === 0) {
        if (!isCancelled) setConnectionInfo(null);
        return;
      }

      const turnPeer = modes.find(m => m.mode === 'turn');
      const ipv6Peer = modes.find(m => m.mode === 'ipv6');

      if (!isCancelled) {
        if (turnPeer) {
          const turnNames = modes.filter(m => m.mode === 'turn').map(m => m.name).join(', ');
          setConnectionInfo({
            mode: 'turn',
            label: 'Cloudflare TURN',
            protocol: turnPeer.protocol,
            detail: `Đang qua Cloudflare TURN cho: ${turnNames}`,
            totalConnected: activePeers.length
          });
        } else if (ipv6Peer) {
          setConnectionInfo({
            mode: 'ipv6',
            label: 'IPv6 P2P',
            protocol: ipv6Peer.protocol,
            detail: 'Kết nối trực tiếp IPv6 P2P',
            totalConnected: activePeers.length
          });
        } else {
          setConnectionInfo({
            mode: 'ipv4',
            label: 'IPv4 P2P',
            protocol: modes[0].protocol,
            detail: 'Kết nối trực tiếp IPv4 P2P (STUN)',
            totalConnected: activePeers.length
          });
        }
      }
    };

    const intervalId = setInterval(checkConnections, 2000);
    checkConnections();

    return () => {
      isCancelled = true;
      clearInterval(intervalId);
    };
  }, [peers, spotlightId, myUid, localStream, remoteStreams]);

  // 3. Tự động đồng bộ lại luồng nếu peer đã bật Live (isSharing: true) trên Firebase nhưng Viewer chưa nhận được video track
  useEffect(() => {
    const sharingPeers = Object.values(peers || {}).filter(
      (p) => p && p.uid && p.uid !== myUid && p.isSharing
    );

    const missingPeers = sharingPeers.filter((p) => {
      const stream = remoteStreams[p.uid];
      const hasLiveVideo = stream && stream.getVideoTracks().some((t) => t.readyState === 'live');
      return !hasLiveVideo;
    });

    if (missingPeers.length === 0) return;

    const syncMissing = () => {
      const mesh = meshManagerRef.current;
      if (!mesh) return;
      missingPeers.forEach((p) => {
        console.info(`[Room] Peer ${p.name} (${p.uid}) đang Live trên Firebase nhưng chưa nhận được video -> Tự động đồng bộ lại`);
        mesh.syncPeerStream(p.uid);
      });
    };

    const initialTimer = setTimeout(syncMissing, 3500);
    const retryInterval = setInterval(syncMissing, 6000);

    return () => {
      clearTimeout(initialTimer);
      clearInterval(retryInterval);
    };
  }, [peers, remoteStreams, myUid]);

  // Xử lý mở khóa phòng khi nhập mật khẩu
  const handleUnlockRoom = async (e) => {
    e.preventDefault();
    if (!unlockInput.trim()) return;

    if (unlockInput.trim() === expectedPassword) {
      setIsLockedByPassword(false);
      setUnlockError('');

      // Khởi tạo phiên WebRTC ngay sau khi mở khóa thành công
      const config = await getIceServers();
      setIceConfig(config);

      const mesh = new MeshManager({
        roomId,
        myUid,
        iceServers: config.iceServers,
        onRemoteStreamAdded: (otherUid, stream) => {
          setRemoteStreams(prev => ({
            ...prev,
            [otherUid]: new MediaStream(stream.getTracks())
          }));
        },
        onRemoteStreamRemoved: (otherUid) => {
          setRemoteStreams(prev => {
            const next = { ...prev };
            delete next[otherUid];
            return next;
          });
          setSpotlightId(current => current === otherUid ? null : current);
        },
        onConnectionStateChange: (otherUid, state) => {
          handlePeerConnectionStateChange(otherUid, state);
        },
        onCodecNegotiationError: (msg) => {
          setErrorMessage(msg);
        },
        onCodecAutoFallback: (nextCodec, msg) => {
          setLockedCodec(nextCodec);
          setRoomNotice(msg);
        },
        onHardwareCodecUnavailable: (msg) => {
          setErrorMessage(msg);
          if (watchPartyCleanupRef.current) {
            watchPartyCleanupRef.current();
            watchPartyCleanupRef.current = null;
          }
          setLocalStream(null);
          setIsScreenSharing(false);
          setLocalStreamType(null);
          setLocalWatchParty(null);
          setSpotlightId(current => current === 'local' ? null : current);
          updatePeerSharingStatus(roomId, myUid, false).catch(err => {
            console.warn('[Room] Không thể cập nhật trạng thái sau khi dừng stream:', err);
          });
        }
      });
      meshManagerRef.current = mesh;

      await joinRoom(roomId, myUid, userName, 'member', unlockInput.trim());

      if (unsubPeersRef.current) {
        unsubPeersRef.current();
      }
      unsubPeersRef.current = listenToPeers(
        roomId,
        (newPeer) => {
          if (newPeer.uid !== myUid) {
            mesh.createPeerConnection(newPeer.uid);
          }
        },
        (removedUid) => {
          mesh.removePeer(removedUid);
          setPeers(prev => {
            const next = { ...prev };
            delete next[removedUid];
            return next;
          });
          if (removedUid === myUid) {
            joinRoom(roomId, myUid, userName, 'member', unlockInput.trim()).catch(() => {});
          }
        },
        (allPeers) => {
          applyPeersWithAdminArbitration(allPeers, 'member', unlockInput.trim());
        }
      );
    } else {
      setUnlockError('Mật khẩu phòng không chính xác. Vui lòng kiểm tra lại!');
    }
  };

  // Admin lưu / đổi mật khẩu phòng
  const handleSaveAdminPassword = async (newPass) => {
    setRoomPassword(newPass);
    try {
      sessionStorage.setItem(`st_pass_${roomId}`, newPass);
    } catch {}
    await updateRoomPassword(roomId, myUid, newPass);
    setPeers(prev => ({
      ...prev,
      [myUid]: { ...prev[myUid], roomPassword: newPass }
    }));
  };

  // Xử lý Bắt đầu / Dừng chia sẻ màn hình
  const handleToggleScreenShare = async () => {
    if (isScreenSharing) {
      if (watchPartyCleanupRef.current) {
        watchPartyCleanupRef.current();
        watchPartyCleanupRef.current = null;
      }
      if (meshManagerRef.current) {
        meshManagerRef.current.stopScreenShare();
      }
      setLocalStream(null);
      setIsScreenSharing(false);
      setLocalStreamType(null);
      setLocalWatchParty(null);
      await updatePeerSharingStatus(roomId, myUid, false);
      if (spotlightId === 'local') {
        setSpotlightId(null);
      }
    } else {
      try {
        setErrorMessage('');
        if (!meshManagerRef.current) return;

        const stream = await meshManagerRef.current.startScreenShare(currentPreset, currentHint);
        setLocalStream(stream);
        setIsScreenSharing(true);
        setLocalStreamType('screen');
        setLocalWatchParty(null);
        await updatePeerSharingStatus(roomId, myUid, true, currentPreset, currentHint, { streamType: 'screen' });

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

  // Phát trực tiếp file video cục bộ chuẩn gốc (Local File Watch Party)
  const handleStartLocalVideoFile = async (file) => {
    if (!file || !meshManagerRef.current) return;
    try {
      setErrorMessage('');
      if (watchPartyCleanupRef.current) {
        watchPartyCleanupRef.current();
        watchPartyCleanupRef.current = null;
      }

      const { stream, videoElement, fileName, duration } = await meshManagerRef.current.startLocalVideoStream(file);
      const initialState = {
        fileName,
        isPlaying: !videoElement.paused,
        currentTime: videoElement.currentTime || 0,
        duration: duration || 0,
        updatedAt: Date.now()
      };

      setLocalStream(stream);
      setIsScreenSharing(true);
      setLocalStreamType('local-file');
      setLocalWatchParty(initialState);
      setCurrentHint('motion');

      await updatePeerSharingStatus(roomId, myUid, true, currentPreset, 'motion', {
        streamType: 'local-file',
        wpFileName: fileName,
        wpIsPlaying: initialState.isPlaying,
        wpCurrentTime: initialState.currentTime,
        wpDuration: initialState.duration,
        wpUpdatedAt: initialState.updatedAt
      });

      let lastFirebaseSync = 0;
      const syncState = (force = false) => {
        const now = Date.now();
        const nextState = {
          fileName,
          isPlaying: !videoElement.paused,
          currentTime: videoElement.currentTime || 0,
          duration: Number.isFinite(videoElement.duration) ? videoElement.duration : duration || 0,
          updatedAt: now
        };
        setLocalWatchParty(nextState);
        if (force || now - lastFirebaseSync >= 1500) {
          lastFirebaseSync = now;
          updatePeerWatchPartyState(roomId, myUid, nextState);
        }
      };

      const onTimeUpdate = () => syncState(false);
      const onPlay = () => syncState(true);
      const onPause = () => syncState(true);
      const onSeeked = () => syncState(true);
      const onLoadedMetadata = () => syncState(true);

      videoElement.addEventListener('timeupdate', onTimeUpdate);
      videoElement.addEventListener('play', onPlay);
      videoElement.addEventListener('pause', onPause);
      videoElement.addEventListener('seeked', onSeeked);
      videoElement.addEventListener('loadedmetadata', onLoadedMetadata);

      watchPartyCleanupRef.current = () => {
        videoElement.removeEventListener('timeupdate', onTimeUpdate);
        videoElement.removeEventListener('play', onPlay);
        videoElement.removeEventListener('pause', onPause);
        videoElement.removeEventListener('seeked', onSeeked);
        videoElement.removeEventListener('loadedmetadata', onLoadedMetadata);
      };
    } catch (err) {
      console.error('Local file Watch Party error:', err);
      setErrorMessage(err.message || 'Không thể phát file video cục bộ này.');
    }
  };

  const handleStopLocalVideoFile = async () => {
    if (watchPartyCleanupRef.current) {
      watchPartyCleanupRef.current();
      watchPartyCleanupRef.current = null;
    }
    if (meshManagerRef.current) {
      meshManagerRef.current.stopScreenShare();
    }
    setLocalStream(null);
    setIsScreenSharing(false);
    setLocalStreamType(null);
    setLocalWatchParty(null);
    await updatePeerSharingStatus(roomId, myUid, false);
    if (spotlightId === 'local') {
      setSpotlightId(null);
    }
  };

  const handleWatchPartyControl = async ({ isPlaying, currentTime }) => {
    if (!meshManagerRef.current || localStreamType !== 'local-file') return;
    await meshManagerRef.current.controlLocalFile({ isPlaying, currentTime });
    const vid = meshManagerRef.current.localVideoElement;
    if (vid) {
      const nextState = {
        fileName: meshManagerRef.current.localFileName || localWatchParty?.fileName || '',
        isPlaying: !vid.paused,
        currentTime: vid.currentTime || 0,
        duration: Number.isFinite(vid.duration) ? vid.duration : (localWatchParty?.duration || 0),
        updatedAt: Date.now()
      };
      setLocalWatchParty(nextState);
      await updatePeerWatchPartyState(roomId, myUid, nextState);
    }
  };

  const handleLocalFileVolumeChange = (volumePct) => {
    if (meshManagerRef.current) {
      meshManagerRef.current.setLocalFileVolume((Number(volumePct) || 0) / 100);
    }
  };

  const handleCustomBitrateChange = async (mbps) => {
    setCustomBitrateMbps(mbps);
    if (meshManagerRef.current) {
      await meshManagerRef.current.setCustomBitrate(mbps);
    }
  };

  const handleChangeLockedCodec = async (codecVal) => {
    setErrorMessage('');
    if (meshManagerRef.current) {
      const res = await meshManagerRef.current.setLockedSendCodec(codecVal);
      if (res && !res.ok) {
        if (res.error) setErrorMessage(res.error);
        return;
      }
    }
    setLockedCodec(codecVal);
  };

  // Thay đổi Preset chất lượng trực tiếp trong lúc stream
  const handleChangePreset = async (presetKey) => {
    setCurrentPreset(presetKey);
    if (meshManagerRef.current) {
      const updatedStream = await meshManagerRef.current.updateQualityPreset(presetKey);
      if (updatedStream) {
        setLocalStream(updatedStream);
      }
    }
    if (isScreenSharing) {
      await updatePeerSharingStatus(roomId, myUid, true, presetKey, currentHint);
    }
  };

  // Thay đổi Chế độ Game / Phim trực tiếp
  const handleChangeHint = async (hintKey) => {
    setCurrentHint(hintKey);
    if (meshManagerRef.current) {
      await meshManagerRef.current.updateContentHint(hintKey);
    }
    if (isScreenSharing) {
      await updatePeerSharingStatus(roomId, myUid, true, currentPreset, hintKey);
    }
  };

  // Toggle Spotlight
  const handleToggleSpotlight = (id) => {
    setSpotlightId(prev => prev === id ? null : id);
  };

  // Khôi phục nhanh kết nối WebRTC (Reset Stream)
  const handleResetStream = async (streamId, isLocal) => {
    console.info(`[Room] Khôi phục luồng stream: ${streamId} (isLocal: ${isLocal})`);
    if (meshManagerRef.current) {
      await meshManagerRef.current.resetStream();
    }
  };

  // Rời phòng lập tức
  const handleLeaveRoom = () => {
    try {
      if (meshManagerRef.current) {
        meshManagerRef.current.destroy();
      }
      audioController.cleanup();
      leaveRoom(roomId, myUid).catch(() => {});
      try {
        sessionStorage.removeItem(`st_admin_${roomId}`);
        sessionStorage.removeItem(`st_pass_${roomId}`);
      } catch (e) {}
    } catch (e) {
      console.warn('Lỗi khi rời phòng:', e);
    }
    onLeave();
  };

  // Nếu phòng đang bị khóa bởi mật khẩu và người dùng chưa mở khóa
  if (isLockedByPassword) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center p-4 selection:bg-indigo-600 selection:text-white">
        <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-3xl p-6 sm:p-8 shadow-2xl">
          <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400 mb-4 shadow-inner">
            <Lock className="w-6 h-6" />
          </div>

          <h2 className="text-xl font-bold text-white mb-1">
            Phòng yêu cầu mật khẩu
          </h2>
          <p className="text-xs text-slate-400 mb-6 font-mono">
            Mã phòng: <span className="text-indigo-400 font-semibold">{roomId}</span>
          </p>

          {unlockError && (
            <div className="mb-4 p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-xs font-medium">
              {unlockError}
            </div>
          )}

          <form onSubmit={handleUnlockRoom} className="space-y-4">
            <div>
              <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider mb-2">
                Nhập mật khẩu phòng để vào xem
              </label>
              <div className="relative">
                <span className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
                  <Key className="w-4 h-4" />
                </span>
                <input
                  type="password"
                  autoFocus
                  value={unlockInput}
                  onChange={(e) => {
                    setUnlockInput(e.target.value);
                    if (unlockError) setUnlockError('');
                  }}
                  placeholder="Nhập mật khẩu phòng..."
                  className="w-full pl-9 pr-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all text-sm"
                />
              </div>
            </div>

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={handleLeaveRoom}
                className="py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold text-xs transition-all"
              >
                Quay lại
              </button>
              <button
                type="submit"
                disabled={!unlockInput.trim()}
                className="flex-1 py-2.5 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-bold text-xs shadow-lg shadow-indigo-600/30 transition-all flex items-center justify-center gap-2"
              >
                <span>Mở khóa phòng</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  }

  // Danh sách các luồng đang hoạt động (Local + Remotes)
  const activeStreams = [];
  if (localStream) {
    activeStreams.push({
      id: 'local',
      isLocal: true,
      name: userName,
      stream: localStream,
      streamType: localStreamType || 'screen',
      watchPartyState: localStreamType === 'local-file' ? localWatchParty : null,
      qualityLabel: QUALITY_PRESETS[currentPreset]?.badge,
      contentHintLabel: CONTENT_HINTS[currentHint]?.label,
      connectionState: 'connected'
    });
  }

  for (const [peerUid, stream] of Object.entries(remoteStreams)) {
    const peerInfo = peers[peerUid];
    if (peerInfo && peerInfo.isSharing) {
      activeStreams.push({
        id: peerUid,
        isLocal: false,
        name: peerInfo.name || 'Người dùng',
        stream: stream,
        streamType: peerInfo.streamType || 'screen',
        watchPartyState: peerInfo.streamType === 'local-file'
          ? {
              fileName: peerInfo.wpFileName || '',
              isPlaying: Boolean(peerInfo.wpIsPlaying),
              currentTime: typeof peerInfo.wpCurrentTime === 'number' ? peerInfo.wpCurrentTime : 0,
              duration: typeof peerInfo.wpDuration === 'number' ? peerInfo.wpDuration : 0,
              updatedAt: peerInfo.wpUpdatedAt || 0
            }
          : null,
        qualityLabel: peerInfo.preset && QUALITY_PRESETS[peerInfo.preset]
          ? QUALITY_PRESETS[peerInfo.preset].badge
          : QUALITY_PRESETS.native.badge,
        contentHintLabel: peerInfo.hint && CONTENT_HINTS[peerInfo.hint]
          ? CONTENT_HINTS[peerInfo.hint].label
          : null,
        connectionState: connectionStates[peerUid] || 'connected',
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

      {/* Thông báo nhẹ khi vào phòng đã mở trước đó với tư cách Thành viên */}
      {roomNotice && (
        <div className="bg-indigo-500/15 border-b border-indigo-500/30 px-4 py-2 flex items-center justify-between text-xs text-indigo-200 z-50">
          <div className="flex items-center gap-2">
            <Info className="w-4 h-4 shrink-0 text-indigo-400" />
            <span>{roomNotice}</span>
          </div>
          <button
            onClick={() => setRoomNotice('')}
            className="text-indigo-300 hover:text-white font-bold ml-4"
          >
            ✕
          </button>
        </div>
      )}

      {/* STAGE AREA (Khu vực sân khấu - Chiếm tối đa diện tích, hỗ trợ Drag & Drop file video) */}
      <main
        onDragOver={(e) => {
          e.preventDefault();
          if (!isDragOverStage) setIsDragOverStage(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget)) {
            setIsDragOverStage(false);
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragOverStage(false);
          const file = e.dataTransfer?.files?.[0];
          if (file && (file.type.startsWith('video/') || /\.(mp4|mkv|webm|mov)$/i.test(file.name))) {
            handleStartLocalVideoFile(file);
          } else if (file) {
            setErrorMessage('Vui lòng chọn file video hợp lệ (.mp4, .mkv, .webm, .mov).');
          }
        }}
        className="flex-1 relative p-3 sm:p-4 overflow-hidden flex flex-col justify-center items-center"
      >
        {isDragOverStage && (
          <div className="absolute inset-3 rounded-3xl border-2 border-dashed border-emerald-400 bg-slate-950/85 backdrop-blur-sm z-40 flex flex-col items-center justify-center gap-3 pointer-events-none">
            <div className="w-16 h-16 rounded-2xl bg-emerald-500/20 border border-emerald-400/40 flex items-center justify-center text-emerald-300">
              <Film className="w-8 h-8" />
            </div>
            <p className="text-sm font-bold text-emerald-200">
              Thả file video vào đây để phát Watch Party chuẩn gốc
            </p>
            <p className="text-xs text-slate-400">
              Hỗ trợ MP4, MKV, WebM, MOV • Đồng bộ âm thanh & phát trực tiếp qua WebRTC
            </p>
          </div>
        )}
        {activeStreams.length === 0 ? (
          /* Trạng thái chưa có ai chia sẻ */
          <div className="max-w-md w-full text-center p-8 rounded-3xl bg-slate-900/40 border border-slate-800/80 backdrop-blur-md shadow-2xl flex flex-col items-center">
            <div className="w-16 h-16 rounded-2xl bg-indigo-600/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400 mb-5 shadow-inner">
              <Tv className="w-8 h-8" />
            </div>

            <h3 className="text-lg font-bold text-slate-100 mb-2">
              Sân khấu đang chờ người phát
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed mb-4">
              Chưa có thành viên nào chia sẻ màn hình. Hãy bấm nút dưới đây để stream game, phim hoặc bài thuyết trình kèm âm thanh cho cả phòng cùng xem.
            </p>
            <div className="mb-6 px-3.5 py-2.5 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-xs text-indigo-300 max-w-sm text-left leading-relaxed">
              💡 <strong>Mẹo chia sẻ:</strong> Chọn tab <strong>Cửa sổ (Window)</strong> → tích <strong>Chia sẻ âm thanh cửa sổ</strong> → bấm <strong>Ẩn</strong> thanh nổi để Fullscreen sạch 100% và không dính tiếng Discord/app nền.
            </div>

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
                key={`${spotlightStream.id}_${spotlightStream.stream?.id}_${spotlightStream.stream?.getVideoTracks()[0]?.id || 'novid'}`}
                id={spotlightStream.id}
                stream={spotlightStream.stream}
                name={spotlightStream.name}
                isLocal={spotlightStream.isLocal}
                isSpotlight={true}
                onToggleSpotlight={() => handleToggleSpotlight(spotlightStream.id)}
                qualityLabel={spotlightStream.qualityLabel}
                contentHintLabel={spotlightStream.contentHintLabel}
                connectionState={spotlightStream.connectionState}
                videoCodec={streamCodecs[spotlightStream.id] || ''}
                lockedCodec={spotlightStream.isLocal ? lockedCodec : 'auto'}
                connectionType={streamConnectionTypes[spotlightStream.id] || ''}
                streamType={spotlightStream.streamType}
                watchPartyState={spotlightStream.watchPartyState}
                onWatchPartyControl={spotlightStream.isLocal ? handleWatchPartyControl : undefined}
                onLocalFileVolumeChange={spotlightStream.isLocal && spotlightStream.streamType === 'local-file' ? handleLocalFileVolumeChange : undefined}
                customBitrateMbps={customBitrateMbps}
                onCustomBitrateChange={spotlightStream.isLocal ? handleCustomBitrateChange : undefined}
                peerConnection={
                  spotlightStream.isLocal
                    ? meshManagerRef.current?.getConnectedPeerConnection()
                    : meshManagerRef.current?.getPeerConnection(spotlightStream.id)
                }
                onStatsUpdate={(stats) => setActiveStats(stats)}
                onResetStream={handleResetStream}
              />
            </div>

            {/* Dải thumbnail của các stream khác */}
            {otherStreams.length > 0 && (
              <div className="h-32 sm:h-36 shrink-0 flex items-center gap-3 overflow-x-auto py-1">
                {otherStreams.map(s => (
                  <div key={s.id} className="h-full aspect-video shrink-0">
                    <StreamPlayer
                      key={`${s.id}_${s.stream?.id}_${s.stream?.getVideoTracks()[0]?.id || 'novid'}`}
                      id={s.id}
                      stream={s.stream}
                      name={s.name}
                      isLocal={s.isLocal}
                      isSpotlight={false}
                      onToggleSpotlight={() => handleToggleSpotlight(s.id)}
                      qualityLabel={s.qualityLabel}
                      contentHintLabel={s.contentHintLabel}
                      connectionState={s.connectionState}
                      videoCodec={streamCodecs[s.id] || ''}
                      lockedCodec={s.isLocal ? lockedCodec : 'auto'}
                      connectionType={streamConnectionTypes[s.id] || ''}
                      streamType={s.streamType}
                      watchPartyState={s.watchPartyState}
                      onWatchPartyControl={s.isLocal ? handleWatchPartyControl : undefined}
                      onLocalFileVolumeChange={s.isLocal && s.streamType === 'local-file' ? handleLocalFileVolumeChange : undefined}
                      customBitrateMbps={customBitrateMbps}
                      onCustomBitrateChange={s.isLocal ? handleCustomBitrateChange : undefined}
                      peerConnection={
                        s.isLocal
                          ? meshManagerRef.current?.getConnectedPeerConnection()
                          : meshManagerRef.current?.getPeerConnection(s.id)
                      }
                      onResetStream={handleResetStream}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : activeStreams.length === 2 ? (
          /* Chế độ SPLIT VIEW (Đúng 2 stream: Thanh kéo chia tỷ lệ kiểu Google Chrome trên md+, xếp dọc trên mobile) */
          <div
            ref={splitContainerRef}
            style={{
              '--split-left': `calc(${splitRatio}% - 6px)`,
              '--split-right': `calc(${100 - splitRatio}% - 6px)`
            }}
            className="w-full h-full flex flex-col gap-3 md:flex-row md:gap-0 min-h-0"
          >
            {/* Khung Stream Trái */}
            <div
              className={`w-full flex-1 min-h-0 min-w-0 md:flex-none md:h-full md:w-[var(--split-left)] ${
                isDraggingSplit ? 'pointer-events-none' : 'transition-[width] duration-200 ease-out'
              }`}
            >
              <StreamPlayer
                key={`${activeStreams[0].id}_${activeStreams[0].stream?.id}_${activeStreams[0].stream?.getVideoTracks()[0]?.id || 'novid'}`}
                id={activeStreams[0].id}
                stream={activeStreams[0].stream}
                name={activeStreams[0].name}
                isLocal={activeStreams[0].isLocal}
                isSpotlight={false}
                onToggleSpotlight={() => handleToggleSpotlight(activeStreams[0].id)}
                qualityLabel={activeStreams[0].qualityLabel}
                contentHintLabel={activeStreams[0].contentHintLabel}
                connectionState={activeStreams[0].connectionState}
                videoCodec={streamCodecs[activeStreams[0].id] || ''}
                lockedCodec={activeStreams[0].isLocal ? lockedCodec : 'auto'}
                connectionType={streamConnectionTypes[activeStreams[0].id] || ''}
                streamType={activeStreams[0].streamType}
                watchPartyState={activeStreams[0].watchPartyState}
                onWatchPartyControl={activeStreams[0].isLocal ? handleWatchPartyControl : undefined}
                onLocalFileVolumeChange={activeStreams[0].isLocal && activeStreams[0].streamType === 'local-file' ? handleLocalFileVolumeChange : undefined}
                customBitrateMbps={customBitrateMbps}
                onCustomBitrateChange={activeStreams[0].isLocal ? handleCustomBitrateChange : undefined}
                peerConnection={
                  activeStreams[0].isLocal
                    ? meshManagerRef.current?.getConnectedPeerConnection()
                    : meshManagerRef.current?.getPeerConnection(activeStreams[0].id)
                }
                onStatsUpdate={(stats) => setActiveStats(stats)}
                onResetStream={handleResetStream}
              />
            </div>

            {/* Thanh kéo chia đôi ở giữa (Hit Area 12px, chỉ hiện trên md+) */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-valuenow={Math.round(splitRatio)}
              aria-valuemin={20}
              aria-valuemax={80}
              title="Kéo để chia tỷ lệ khung hình • Nhấp đúp để trả về 50% : 50%"
              onPointerDown={handleDividerPointerDown}
              onPointerMove={handleDividerPointerMove}
              onPointerUp={endDividerDrag}
              onPointerCancel={endDividerDrag}
              onPointerEnter={() => setIsStageIdleHidden(false)}
              onDoubleClick={() => setSplitRatio(50)}
              className={`w-3 hidden md:flex items-center justify-center cursor-col-resize group relative select-none shrink-0 touch-none transition-opacity duration-200 ${
                isStageFullscreen && isStageIdleHidden && !isDraggingSplit ? 'opacity-0' : 'opacity-100'
              }`}
            >
              {isDraggingSplit && (
                <div className="absolute top-3 left-1/2 -translate-x-1/2 px-2.5 py-1 rounded-full bg-slate-900/95 border border-indigo-500/60 text-[11px] font-mono font-bold text-indigo-200 shadow-lg whitespace-nowrap pointer-events-none z-30">
                  {Math.round(splitRatio)}% <span className="text-slate-500">|</span> {Math.round(100 - splitRatio)}%
                </div>
              )}
              <div
                className={`rounded-full transition-all duration-150 ${
                  isDraggingSplit
                    ? 'h-24 w-1.5 bg-indigo-500 shadow-[0_0_12px_rgba(99,102,241,0.6)]'
                    : 'w-1 h-12 bg-slate-700/80 group-hover:h-20 group-hover:w-1.5 group-hover:bg-indigo-400'
                }`}
              />
            </div>

            {/* Khung Stream Phải */}
            <div
              className={`w-full flex-1 min-h-0 min-w-0 md:flex-none md:h-full md:w-[var(--split-right)] ${
                isDraggingSplit ? 'pointer-events-none' : 'transition-[width] duration-200 ease-out'
              }`}
            >
              <StreamPlayer
                key={`${activeStreams[1].id}_${activeStreams[1].stream?.id}_${activeStreams[1].stream?.getVideoTracks()[0]?.id || 'novid'}`}
                id={activeStreams[1].id}
                stream={activeStreams[1].stream}
                name={activeStreams[1].name}
                isLocal={activeStreams[1].isLocal}
                isSpotlight={false}
                onToggleSpotlight={() => handleToggleSpotlight(activeStreams[1].id)}
                qualityLabel={activeStreams[1].qualityLabel}
                contentHintLabel={activeStreams[1].contentHintLabel}
                connectionState={activeStreams[1].connectionState}
                videoCodec={streamCodecs[activeStreams[1].id] || ''}
                lockedCodec={activeStreams[1].isLocal ? lockedCodec : 'auto'}
                connectionType={streamConnectionTypes[activeStreams[1].id] || ''}
                streamType={activeStreams[1].streamType}
                watchPartyState={activeStreams[1].watchPartyState}
                onWatchPartyControl={activeStreams[1].isLocal ? handleWatchPartyControl : undefined}
                onLocalFileVolumeChange={activeStreams[1].isLocal && activeStreams[1].streamType === 'local-file' ? handleLocalFileVolumeChange : undefined}
                customBitrateMbps={customBitrateMbps}
                onCustomBitrateChange={activeStreams[1].isLocal ? handleCustomBitrateChange : undefined}
                peerConnection={
                  activeStreams[1].isLocal
                    ? meshManagerRef.current?.getConnectedPeerConnection()
                    : meshManagerRef.current?.getPeerConnection(activeStreams[1].id)
                }
                onResetStream={handleResetStream}
              />
            </div>
          </div>
        ) : (
          /* Chế độ GRID (1 stream hoặc >= 3 streams) */
          <div
            className={`w-full h-full grid gap-3 sm:gap-4 ${
              activeStreams.length === 1
                ? 'grid-cols-1'
                : 'grid-cols-1 sm:grid-cols-2'
            }`}
          >
            {activeStreams.map((s, idx) => (
              <StreamPlayer
                key={`${s.id}_${s.stream?.id}_${s.stream?.getVideoTracks()[0]?.id || 'novid'}`}
                id={s.id}
                stream={s.stream}
                name={s.name}
                isLocal={s.isLocal}
                isSpotlight={false}
                onToggleSpotlight={() => handleToggleSpotlight(s.id)}
                qualityLabel={s.qualityLabel}
                contentHintLabel={s.contentHintLabel}
                connectionState={s.connectionState}
                videoCodec={streamCodecs[s.id] || ''}
                lockedCodec={s.isLocal ? lockedCodec : 'auto'}
                connectionType={streamConnectionTypes[s.id] || ''}
                streamType={s.streamType}
                watchPartyState={s.watchPartyState}
                onWatchPartyControl={s.isLocal ? handleWatchPartyControl : undefined}
                onLocalFileVolumeChange={s.isLocal && s.streamType === 'local-file' ? handleLocalFileVolumeChange : undefined}
                customBitrateMbps={customBitrateMbps}
                onCustomBitrateChange={s.isLocal ? handleCustomBitrateChange : undefined}
                peerConnection={
                  s.isLocal
                    ? meshManagerRef.current?.getConnectedPeerConnection()
                    : meshManagerRef.current?.getPeerConnection(s.id)
                }
                onStatsUpdate={idx === 0 ? (stats) => setActiveStats(stats) : undefined}
                onResetStream={handleResetStream}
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
        isAdmin={isAdmin}
        roomPassword={roomPassword}
        onOpenPasswordModal={() => setShowAdminPasswordModal(true)}
        isScreenSharing={isScreenSharing}
        isLocalFileSharing={localStreamType === 'local-file'}
        onToggleScreenShare={handleToggleScreenShare}
        onSelectLocalVideoFile={handleStartLocalVideoFile}
        onStopLocalVideoFile={handleStopLocalVideoFile}
        currentPreset={currentPreset}
        onChangePreset={handleChangePreset}
        currentHint={currentHint}
        onChangeHint={handleChangeHint}
        selectedCodec={lockedCodec}
        onOpenSettings={() => setIsSettingsOpen(true)}
        onLeaveRoom={handleLeaveRoom}
        connectionInfo={connectionInfo}
        iceServerMode={iceConfig.mode}
        isCloudflareTurn={iceConfig.isCloudflareTurn}
        activeStats={activeStats}
      />

      {/* Modal Cài đặt Chất lượng Stream (Đổi trực tiếp khi live) */}
      <QualitySettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        currentPreset={currentPreset}
        onChangePreset={handleChangePreset}
        currentHint={currentHint}
        onChangeHint={handleChangeHint}
        selectedCodec={lockedCodec}
        onChangeCodec={handleChangeLockedCodec}
        isStreaming={isScreenSharing}
      />

      {/* Modal Cài đặt Mật khẩu dành cho Admin */}
      <AdminPasswordModal
        isOpen={showAdminPasswordModal}
        onClose={() => setShowAdminPasswordModal(false)}
        currentPassword={roomPassword}
        onSavePassword={handleSaveAdminPassword}
      />
    </div>
  );
}
