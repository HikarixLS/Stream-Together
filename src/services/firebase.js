import { initializeApp } from 'firebase/app';
import {
  getDatabase,
  ref,
  set,
  update,
  get,
  remove,
  onValue,
  onChildAdded,
  onChildRemoved,
  onDisconnect,
  push
} from 'firebase/database';
import { firebaseConfig } from '../config';

// Khởi tạo Firebase App
export const app = initializeApp(firebaseConfig);

// Khởi tạo Realtime Database
export const db = getDatabase(app);

/**
 * Lấy hoặc sinh UID duy nhất cho phiên làm việc (sessionStorage).
 * Đảm bảo khi F5 hoặc Ctrl + F5 trong cùng một tab, UID không bị thay đổi,
 * tránh tạo bản ghi trùng lặp trên Firebase Realtime Database.
 * @returns {string} uid duy nhất của phiên
 */
export function getSessionUid() {
  try {
    let uid = sessionStorage.getItem('stream_together_uid');
    if (!uid) {
      uid = `user_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      sessionStorage.setItem('stream_together_uid', uid);
    }
    return uid;
  } catch (e) {
    return `user_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }
}

/**
 * Kiểm tra trạng thái phòng hiện tại trước khi tạo hoặc tham gia
 * Đọc nhánh peers để xác định phòng đã mở hay chưa, có Admin hay chưa, có mật khẩu không
 * @param {string} roomId
 */
export async function inspectRoom(roomId) {
  try {
    const peersRef = ref(db, `rooms/${roomId}/peers`);
    const snapshot = await get(peersRef);
    const peers = snapshot.val() || {};
    const peerList = Object.values(peers).filter(p => p && p.uid);

    const adminPeers = peerList
      .filter(p => p.isAdmin === true || p.role === 'admin')
      .sort((a, b) => {
        const diff = (a.joinedAt || Number.MAX_SAFE_INTEGER) - (b.joinedAt || Number.MAX_SAFE_INTEGER);
        return diff !== 0 ? diff : String(a.uid).localeCompare(String(b.uid));
      });

    const primaryAdmin = adminPeers[0] || peerList[0] || null;
    const passwordPeer = peerList.find(p => p.roomPassword) || primaryAdmin;
    const password = passwordPeer?.roomPassword || '';

    return {
      exists: peerList.length > 0,
      hasPassword: Boolean(password),
      password,
      adminUid: primaryAdmin?.uid || null,
      hasAdmin: adminPeers.length > 0,
      peerCount: peerList.length,
      peers
    };
  } catch (err) {
    console.warn('[Firebase] Lỗi inspectRoom:', err);
    return {
      exists: false,
      hasPassword: false,
      password: '',
      adminUid: null,
      hasAdmin: false,
      peerCount: 0,
      peers: {}
    };
  }
}

export const getRoomInfo = inspectRoom;

/**
 * Tham gia phòng và ghi dữ liệu peer lên Firebase kèm cơ chế chống ghi đè Admin:
 * - Lưu thêm trường joinedAt: Date.now()
 * - Đọc danh sách peers hiện có trước khi ghi: nếu đã tồn tại peer khác có isAdmin === true (hoặc role === 'admin'),
 *   bắt buộc ghi isAdmin: false (role: 'member') cho người vào sau.
 * @param {string} roomId
 * @param {string} uid
 * @param {string} name
 * @param {boolean|string} roleOrIsAdmin true/'admin' hoặc false/'member'
 * @param {string} roomPassword Mật khẩu phòng nếu có
 */
export async function joinRoom(roomId, uid, name, roleOrIsAdmin = 'member', roomPassword = '') {
  const peerRef = ref(db, `rooms/${roomId}/peers/${uid}`);
  const peersRef = ref(db, `rooms/${roomId}/peers`);

  const wantsAdmin = roleOrIsAdmin === true || roleOrIsAdmin === 'admin';
  let finalIsAdmin = wantsAdmin;
  let effectivePassword = (roomPassword || '').trim();
  let existingJoinedAt = null;

  try {
    const snapshot = await get(peersRef);
    const existingPeers = snapshot.val() || {};
    const otherPeers = Object.values(existingPeers).filter(p => p && p.uid && p.uid !== uid);
    const myExisting = existingPeers[uid];

    if (myExisting && typeof myExisting.joinedAt === 'number') {
      existingJoinedAt = myExisting.joinedAt;
    }

    const existingAdmin = otherPeers.find(p => p.isAdmin === true || p.role === 'admin');
    if (existingAdmin) {
      // Phòng đã có Admin đang hoạt động -> bắt buộc giáng xuống Thành viên, không ghi đè mật khẩu của Admin
      finalIsAdmin = false;
      if (existingAdmin.roomPassword) {
        effectivePassword = existingAdmin.roomPassword;
      }
    } else if (otherPeers.length > 0) {
      finalIsAdmin = false;
    } else {
      finalIsAdmin = wantsAdmin || !myExisting || myExisting.isAdmin === true || myExisting.role === 'admin';
    }
  } catch (err) {
    console.warn('[Firebase] Lỗi kiểm tra peers trong joinRoom:', err);
  }

  const peerData = {
    uid,
    name: (name || 'Người dùng').trim().slice(0, 30) || 'Người dùng',
    isAdmin: Boolean(finalIsAdmin),
    role: finalIsAdmin ? 'admin' : 'member',
    roomPassword: effectivePassword,
    isSharing: false,
    joinedAt: existingJoinedAt || Date.now()
  };

  // Đặt dữ liệu peer
  await set(peerRef, peerData);

  // Bắt buộc gọi onDisconnect().remove() để tự động xóa peer khi tắt tab / rớt mạng
  await onDisconnect(peerRef).remove();

  return peerData;
}

/**
 * Alias tương thích ngược cho joinRoom
 */
export async function registerPeer(roomId, uid, name, role = 'member', roomPassword = '') {
  return joinRoom(roomId, uid, name, role, roomPassword);
}

/**
 * Cập nhật quyền Admin/Member cho một peer (dùng bởi bộ phân xử chống trùng Admin)
 */
export async function updatePeerAdminStatus(roomId, uid, isAdmin) {
  try {
    const peerRef = ref(db, `rooms/${roomId}/peers/${uid}`);
    await update(peerRef, {
      isAdmin: Boolean(isAdmin),
      role: isAdmin ? 'admin' : 'member'
    });
  } catch (err) {
    console.warn('[Firebase] Lỗi cập nhật trạng thái Admin peer:', err);
  }
}

/**
 * Cập nhật mật khẩu phòng (dành cho Admin)
 * @param {string} roomId
 * @param {string} uid
 * @param {string} newPassword
 */
export async function updateRoomPassword(roomId, uid, newPassword) {
  const passRef = ref(db, `rooms/${roomId}/peers/${uid}/roomPassword`);
  await set(passRef, (newPassword || '').trim());
}

/**
 * Cập nhật trạng thái đang chia sẻ màn hình của peer kèm thông tin độ phân giải & chế độ
 * @param {string} roomId
 * @param {string} uid
 * @param {boolean} isSharing
 * @param {string} preset
 * @param {string} hint
 */
export async function updatePeerSharingStatus(roomId, uid, isSharing, preset = 'native', hint = 'motion', extra = {}) {
  try {
    const peerRef = ref(db, `rooms/${roomId}/peers/${uid}`);
    const payload = {
      isSharing: Boolean(isSharing),
      preset: String(preset || 'native'),
      hint: String(hint || 'motion'),
      streamType: isSharing ? String(extra.streamType || 'screen') : ''
    };
    if (extra.wpFileName !== undefined) {
      payload.wpFileName = String(extra.wpFileName || '').slice(0, 100);
    }
    if (extra.wpIsPlaying !== undefined) {
      payload.wpIsPlaying = Boolean(extra.wpIsPlaying);
    }
    if (typeof extra.wpCurrentTime === 'number' && Number.isFinite(extra.wpCurrentTime)) {
      payload.wpCurrentTime = Number(extra.wpCurrentTime.toFixed(2));
    }
    if (typeof extra.wpDuration === 'number' && Number.isFinite(extra.wpDuration)) {
      payload.wpDuration = Number(extra.wpDuration.toFixed(2));
    }
    if (typeof extra.wpUpdatedAt === 'number') {
      payload.wpUpdatedAt = extra.wpUpdatedAt;
    }
    await update(peerRef, payload);
  } catch (err) {
    console.warn('[Firebase] Lỗi cập nhật trạng thái sharing:', err);
  }
}

/**
 * Đồng bộ trạng thái phát Watch Party (Play/Pause/Seek) cho phòng
 */
export async function updatePeerWatchPartyState(roomId, uid, state = {}) {
  try {
    const peerRef = ref(db, `rooms/${roomId}/peers/${uid}`);
    const payload = {
      wpUpdatedAt: Date.now()
    };
    if (state.isPlaying !== undefined) {
      payload.wpIsPlaying = Boolean(state.isPlaying);
    }
    if (typeof state.currentTime === 'number' && Number.isFinite(state.currentTime)) {
      payload.wpCurrentTime = Number(state.currentTime.toFixed(2));
    }
    if (state.fileName !== undefined) {
      payload.wpFileName = String(state.fileName || '').slice(0, 100);
    }
    if (typeof state.duration === 'number' && Number.isFinite(state.duration)) {
      payload.wpDuration = Number(state.duration.toFixed(2));
    }
    await update(peerRef, payload);
  } catch (err) {
    console.warn('[Firebase] Lỗi đồng bộ Watch Party:', err);
  }
}

/**
 * Rời phòng và dọn dẹp dữ liệu của bản thân
 * @param {string} roomId
 * @param {string} uid
 */
export async function leaveRoom(roomId, uid) {
  try {
    const peerRef = ref(db, `rooms/${roomId}/peers/${uid}`);
    await remove(peerRef);
    const onDisconnectRef = onDisconnect(peerRef);
    await onDisconnectRef.cancel();
  } catch (err) {
    console.warn('[Firebase] Lỗi khi rời phòng:', err);
  }
}

/**
 * Lắng nghe danh sách peers trong phòng
 */
export function listenToPeers(roomId, onPeerAdded, onPeerRemoved, onPeerChanged) {
  const peersRef = ref(db, `rooms/${roomId}/peers`);

  const unsubAdded = onChildAdded(peersRef, (snapshot) => {
    const peer = snapshot.val();
    if (peer && peer.uid) {
      onPeerAdded(peer);
    }
  });

  const unsubRemoved = onChildRemoved(peersRef, (snapshot) => {
    const peer = snapshot.val();
    const uid = snapshot.key || (peer && peer.uid);
    if (uid) {
      onPeerRemoved(uid);
    }
  });

  const unsubChanged = onValue(peersRef, (snapshot) => {
    const data = snapshot.val() || {};
    if (onPeerChanged) {
      onPeerChanged(data);
    }
  });

  return () => {
    unsubAdded();
    unsubRemoved();
    unsubChanged();
  };
}

/**
 * Sinh pairId duy nhất theo thứ tự bảng chữ cái để 2 peer dùng chung 1 kênh signal
 */
export function getPairId(uidA, uidB) {
  return uidA < uidB ? `${uidA}__${uidB}` : `${uidB}__${uidA}`;
}

/**
 * Gửi SDP Offer
 */
export async function sendOffer(roomId, pairId, offer, senderUid) {
  const offerRef = ref(db, `rooms/${roomId}/signals/${pairId}/offer`);
  await set(offerRef, {
    sdp: offer.sdp,
    type: offer.type,
    sender: senderUid || '',
    timestamp: Date.now()
  });
}

/**
 * Gửi SDP Answer
 */
export async function sendAnswer(roomId, pairId, answer, senderUid) {
  const answerRef = ref(db, `rooms/${roomId}/signals/${pairId}/answer`);
  await set(answerRef, {
    sdp: answer.sdp,
    type: answer.type,
    sender: senderUid || '',
    timestamp: Date.now()
  });
}

/**
 * Callee gửi yêu cầu Caller tạo Offer (cho renegotiation)
 */
export async function requestOffer(roomId, pairId, fromUid) {
  const reqRef = ref(db, `rooms/${roomId}/signals/${pairId}/requestOffer`);
  await set(reqRef, {
    from: fromUid,
    timestamp: Date.now()
  });
}

/**
 * Gửi ICE Candidate tới peer
 */
export async function sendIceCandidate(roomId, pairId, myUid, candidate) {
  const candidateRef = push(ref(db, `rooms/${roomId}/signals/${pairId}/candidates/${myUid}`));
  const data = typeof candidate.toJSON === 'function' ? candidate.toJSON() : candidate;
  await set(candidateRef, {
    ...data,
    sender: myUid,
    timestamp: Date.now()
  });
}

/**
 * Lắng nghe tín hiệu từ pairId
 * Lọc chính xác tin nhắn của chính mình để tránh xung đột Glare / tự xử lý tin nhắn của mình
 */
export function listenToSignals(roomId, pairId, myUidOrRemoteUid, remoteUidOrCallback, maybeCallbacks) {
  let myUid = '';
  let remoteUid = '';
  let callbacks = {};

  if (typeof remoteUidOrCallback === 'object') {
    // Gọi theo dạng cũ: (roomId, pairId, remoteUid, callbacks)
    remoteUid = myUidOrRemoteUid;
    callbacks = remoteUidOrCallback;
  } else {
    // Gọi theo dạng mới: (roomId, pairId, myUid, remoteUid, callbacks)
    myUid = myUidOrRemoteUid;
    remoteUid = remoteUidOrCallback;
    callbacks = maybeCallbacks || {};
  }

  const offerRef = ref(db, `rooms/${roomId}/signals/${pairId}/offer`);
  const answerRef = ref(db, `rooms/${roomId}/signals/${pairId}/answer`);
  const requestOfferRef = ref(db, `rooms/${roomId}/signals/${pairId}/requestOffer`);
  const remoteCandidatesRef = ref(db, `rooms/${roomId}/signals/${pairId}/candidates/${remoteUid}`);

  const unsubOffer = onValue(offerRef, (snapshot) => {
    const val = snapshot.val();
    if (val && callbacks.onOffer) {
      // Bỏ qua nếu là Offer do chính bản thân gửi đi
      if (myUid && val.sender === myUid) return;
      callbacks.onOffer(val);
    }
  });

  const unsubAnswer = onValue(answerRef, (snapshot) => {
    const val = snapshot.val();
    if (val && callbacks.onAnswer) {
      // Bỏ qua nếu là Answer do chính bản thân gửi đi
      if (myUid && val.sender === myUid) return;
      callbacks.onAnswer(val);
    }
  });

  const unsubReqOffer = onValue(requestOfferRef, (snapshot) => {
    const val = snapshot.val();
    if (val && val.from === remoteUid && callbacks.onRequestOffer) {
      callbacks.onRequestOffer(val);
    }
  });

  const unsubCandidates = onChildAdded(remoteCandidatesRef, (snapshot) => {
    const candidateData = snapshot.val();
    if (candidateData && callbacks.onCandidate) {
      if (myUid && candidateData.sender === myUid) return;
      callbacks.onCandidate(candidateData);
    }
  });

  return () => {
    unsubOffer();
    unsubAnswer();
    unsubReqOffer();
    unsubCandidates();
  };
}

/**
 * Dọn dẹp signal của một cặp khi ngắt kết nối
 */
export async function cleanupPairSignal(roomId, pairId) {
  try {
    const signalRef = ref(db, `rooms/${roomId}/signals/${pairId}`);
    await remove(signalRef);
  } catch (e) {
    // ignore
  }
}
