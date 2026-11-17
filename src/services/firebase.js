import { initializeApp } from 'firebase/app';
import {
  getDatabase,
  ref,
  set,
  get,
  remove,
  onValue,
  onChildAdded,
  onChildRemoved,
  onDisconnect,
  push,
  serverTimestamp
} from 'firebase/database';
import { firebaseConfig } from '../config';

// Khởi tạo Firebase App
export const app = initializeApp(firebaseConfig);

// Khởi tạo Realtime Database
// Chú ý: nếu databaseURL trong config khác biệt, getDatabase vẫn nhận app đã config
export const db = getDatabase(app);

/**
 * Đăng ký người dùng vào phòng và cài đặt dọn dẹp tự động khi disconnect
 * @param {string} roomId
 * @param {string} uid
 * @param {string} name
 */
export async function registerPeer(roomId, uid, name) {
  const peerRef = ref(db, `rooms/${roomId}/peers/${uid}`);
  const peerData = {
    uid,
    name: name.trim() || 'Người dùng ẩn danh',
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
 * Cập nhật trạng thái đang chia sẻ màn hình của peer
 * @param {string} roomId
 * @param {string} uid
 * @param {boolean} isSharing
 */
export async function updatePeerSharingStatus(roomId, uid, isSharing) {
  const sharingRef = ref(db, `rooms/${roomId}/peers/${uid}/isSharing`);
  await set(sharingRef, isSharing);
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
    
    // Hủy bỏ onDisconnect đã đăng ký
    const onDisconnectRef = onDisconnect(peerRef);
    await onDisconnectRef.cancel();
  } catch (err) {
    console.warn('[Firebase] Lỗi khi rời phòng:', err);
  }
}

/**
 * Lắng nghe danh sách peers trong phòng
 * @param {string} roomId
 * @param {function} onPeerAdded
 * @param {function} onPeerRemoved
 * @param {function} onPeerChanged
 * @returns {function} Unsubscribe function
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
export async function sendOffer(roomId, pairId, offer, fromUid) {
  const offerRef = ref(db, `rooms/${roomId}/signals/${pairId}/offer`);
  await set(offerRef, {
    sdp: offer.sdp,
    type: offer.type,
    from: fromUid,
    timestamp: Date.now()
  });
}

/**
 * Gửi SDP Answer
 */
export async function sendAnswer(roomId, pairId, answer, fromUid) {
  const answerRef = ref(db, `rooms/${roomId}/signals/${pairId}/answer`);
  await set(answerRef, {
    sdp: answer.sdp,
    type: answer.type,
    from: fromUid,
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
  await set(candidateRef, candidate.toJSON());
}

/**
 * Lắng nghe tín hiệu từ pairId
 */
export function listenToSignals(roomId, pairId, remoteUid, callbacks) {
  const signalRef = ref(db, `rooms/${roomId}/signals/${pairId}`);
  
  const offerRef = ref(db, `rooms/${roomId}/signals/${pairId}/offer`);
  const answerRef = ref(db, `rooms/${roomId}/signals/${pairId}/answer`);
  const requestOfferRef = ref(db, `rooms/${roomId}/signals/${pairId}/requestOffer`);
  const remoteCandidatesRef = ref(db, `rooms/${roomId}/signals/${pairId}/candidates/${remoteUid}`);

  const unsubOffer = onValue(offerRef, (snapshot) => {
    const val = snapshot.val();
    if (val && val.from === remoteUid && callbacks.onOffer) {
      callbacks.onOffer(val);
    }
  });

  const unsubAnswer = onValue(answerRef, (snapshot) => {
    const val = snapshot.val();
    if (val && val.from === remoteUid && callbacks.onAnswer) {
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
