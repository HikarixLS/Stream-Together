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
 * Đăng ký người dùng vào phòng và cài đặt dọn dẹp tự động khi disconnect
 * Hỗ trợ quyền role: 'admin' | 'member' và roomPassword
 * @param {string} roomId
 * @param {string} uid
 * @param {string} name
 * @param {string} role 'admin' | 'member'
 * @param {string} roomPassword Mật khẩu phòng nếu có
 */
export async function registerPeer(roomId, uid, name, role = 'member', roomPassword = '') {
  const peerRef = ref(db, `rooms/${roomId}/peers/${uid}`);
  const peerData = {
    uid,
    name: (name || 'Người dùng').trim().slice(0, 30) || 'Người dùng',
    role: role || 'member',
    roomPassword: (roomPassword || '').trim(),
    isSharing: false,
    joinedAt: Date.now()
  };

  // Đặt dữ liệu peer
  await set(peerRef, peerData);

  // Bắt buộc gọi onDisconnect().remove() để tự động xóa peer khi tắt tab / rớt mạng
  await onDisconnect(peerRef).remove();

  return peerRef;
}

/**
 * Lấy thông tin phòng hiện tại (kiểm tra mật khẩu & quyền admin)
 * @param {string} roomId
 */
export async function getRoomInfo(roomId) {
  try {
    const peersRef = ref(db, `rooms/${roomId}/peers`);
    const snapshot = await get(peersRef);
    const peers = snapshot.val() || {};
    const peerList = Object.values(peers);

    const adminPeer = peerList.find(p => p.role === 'admin' || Boolean(p.roomPassword)) || peerList[0];
    const password = adminPeer?.roomPassword || '';

    return {
      exists: peerList.length > 0,
      hasPassword: Boolean(password),
      password: password,
      adminUid: adminPeer?.uid || null,
      peerCount: peerList.length
    };
  } catch (err) {
    console.warn('[Firebase] Lỗi getRoomInfo:', err);
    return { exists: false, hasPassword: false, password: '', adminUid: null, peerCount: 0 };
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
export async function updatePeerSharingStatus(roomId, uid, isSharing, preset = 'high', hint = 'detail') {
  try {
    const peerRef = ref(db, `rooms/${roomId}/peers/${uid}`);
    await update(peerRef, {
      isSharing: Boolean(isSharing),
      preset: String(preset || 'high'),
      hint: String(hint || 'detail')
    });
  } catch (err) {
    console.warn('[Firebase] Lỗi cập nhật trạng thái sharing:', err);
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
