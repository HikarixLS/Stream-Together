/**
 * Quản lý WebRTC Mesh Connection
 * - Chống Glare theo thứ tự bảng chữ cái uid (uid nhỏ hơn là Caller, lớn hơn là Callee)
 * - Tự động ưu tiên Codec AV1 -> VP9 qua setCodecPreferences
 * - Renegotiation mượt mà khi bật/tắt chia sẻ màn hình
 * - Cập nhật thông số bitrate & constraints động ngay trong lúc đang stream
 */

import {
  getPairId,
  sendOffer,
  sendAnswer,
  requestOffer,
  sendIceCandidate,
  listenToSignals,
  cleanupPairSignal
} from './firebase';
import { QUALITY_PRESETS, CONTENT_HINTS } from '../config';

/**
 * Áp dụng thứ tự ưu tiên Codec: AV1 -> VP9 -> các codec khác
 */
export function applyCodecPreferences(pc) {
  if (typeof RTCRtpSender.getCapabilities !== 'function') return;

  try {
    const capabilities = RTCRtpSender.getCapabilities('video');
    if (!capabilities || !capabilities.codecs) return;

    const av1Codecs = capabilities.codecs.filter(c => c.mimeType.toLowerCase() === 'video/av1');
    const vp9Codecs = capabilities.codecs.filter(c => c.mimeType.toLowerCase() === 'video/vp9');
    const otherCodecs = capabilities.codecs.filter(
      c => !['video/av1', 'video/vp9'].includes(c.mimeType.toLowerCase())
    );

    const preferredCodecs = [...av1Codecs, ...vp9Codecs, ...otherCodecs];

    const transceivers = pc.getTransceivers ? pc.getTransceivers() : [];
    for (const tr of transceivers) {
      if (tr.receiver && tr.receiver.track && tr.receiver.track.kind === 'video') {
        if (typeof tr.setCodecPreferences === 'function') {
          tr.setCodecPreferences(preferredCodecs);
        }
      }
    }
  } catch (err) {
    console.warn('[WebRTC] Không thể đặt codec preferences:', err);
  }
}

/**
 * Đặt giới hạn bitrate cho RTCRtpSender video
 */
export async function setSenderMaxBitrate(pc, maxBitrate) {
  try {
    const senders = pc.getSenders();
    const videoSender = senders.find(s => s.track && s.track.kind === 'video');
    if (!videoSender) return;

    const params = videoSender.getParameters();
    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }
    params.encodings[0].maxBitrate = maxBitrate;
    await videoSender.setParameters(params);
    console.info(`[WebRTC] Đã cập nhật maxBitrate: ${(maxBitrate / 1000000).toFixed(1)} Mbps`);
  } catch (err) {
    console.warn('[WebRTC] Lỗi cập nhật bitrate sender:', err);
  }
}

export class MeshManager {
  constructor({ roomId, myUid, iceServers, onRemoteStreamAdded, onRemoteStreamRemoved, onConnectionStateChange }) {
    this.roomId = roomId;
    this.myUid = myUid;
    this.iceServers = iceServers;
    this.onRemoteStreamAdded = onRemoteStreamAdded;
    this.onRemoteStreamRemoved = onRemoteStreamRemoved;
    this.onConnectionStateChange = onConnectionStateChange;

    this.peers = new Map(); // otherUid -> { pc, signalUnsub, candidateQueue, isNegotiating, currentPreset, currentHint }
    this.localStream = null;
    this.currentPresetKey = 'high';
    this.currentHintKey = 'detail';
    this.isScreenSharing = false;
  }

  updateIceServers(iceServers) {
    this.iceServers = iceServers;
  }

  /**
   * Tạo RTCPeerConnection mới cho một peer
   */
  createPeerConnection(otherUid) {
    if (this.peers.has(otherUid)) {
      return this.peers.get(otherUid).pc;
    }

    const pairId = getPairId(this.myUid, otherUid);
    const isCaller = this.myUid < otherUid;

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 2,
      bundlePolicy: 'max-bundle'
    });

    const peerEntry = {
      otherUid,
      pairId,
      isCaller,
      pc,
      candidateQueue: [],
      signalUnsub: null,
      isNegotiating: false,
      remoteStream: new MediaStream(),
      lastOfferTimestamp: 0,
      lastAnswerTimestamp: 0
    };

    // Khởi tạo transceivers nhận video và audio để sẵn sàng nhận luồng
    try {
      pc.addTransceiver('video', { direction: 'sendrecv' });
      pc.addTransceiver('audio', { direction: 'sendrecv' });
      applyCodecPreferences(pc);
    } catch (e) {
      console.warn('[WebRTC] addTransceiver warning:', e);
    }

    // Nếu bản thân đang chia sẻ màn hình, thêm tracks vào pc ngay
    if (this.localStream) {
      this.localStream.getTracks().forEach(track => {
        pc.addTrack(track, this.localStream);
      });
      const preset = QUALITY_PRESETS[this.currentPresetKey];
      if (preset) {
        setSenderMaxBitrate(pc, preset.maxBitrate);
      }
    }

    // ICE Candidate local -> gửi qua Firebase
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendIceCandidate(this.roomId, pairId, this.myUid, event.candidate).catch(e => {
          console.warn('[WebRTC] Lỗi gửi ICE candidate:', e);
        });
      }
    };

    // Khi nhận remote track
    pc.ontrack = (event) => {
      console.info(`[WebRTC] Nhận remote track (${event.track.kind}) từ ${otherUid}`);
      const track = event.track;
      peerEntry.remoteStream.addTrack(track);

      track.onended = () => {
        peerEntry.remoteStream.removeTrack(track);
        if (peerEntry.remoteStream.getTracks().length === 0) {
          if (this.onRemoteStreamRemoved) {
            this.onRemoteStreamRemoved(otherUid);
          }
        }
      };

      if (this.onRemoteStreamAdded) {
        this.onRemoteStreamAdded(otherUid, peerEntry.remoteStream);
      }
    };

    // Trạng thái kết nối
    pc.onconnectionstatechange = () => {
      console.info(`[WebRTC] Kết nối với ${otherUid}: ${pc.connectionState}`);
      if (this.onConnectionStateChange) {
        this.onConnectionStateChange(otherUid, pc.connectionState);
      }
      if (pc.connectionState === 'connected') {
        applyCodecPreferences(pc);
      }
    };

    // Renegotiation: Thêm/gỡ track mượt mà
    pc.onnegotiationneeded = async () => {
      try {
        if (peerEntry.isNegotiating) return;
        peerEntry.isNegotiating = true;

        if (isCaller) {
          // Caller tạo Offer
          console.info(`[WebRTC Renegotiation] ${this.myUid} (Caller) tạo Offer tới ${otherUid}`);
          applyCodecPreferences(pc);
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          await sendOffer(this.roomId, pairId, offer, this.myUid);
        } else {
          // Callee gửi yêu cầu Caller tạo Offer
          console.info(`[WebRTC Renegotiation] ${this.myUid} (Callee) gửi requestOffer tới ${otherUid}`);
          await requestOffer(this.roomId, pairId, this.myUid);
        }
      } catch (err) {
        console.error('[WebRTC] Lỗi trong onnegotiationneeded:', err);
      } finally {
        peerEntry.isNegotiating = false;
      }
    };

    // Lắng nghe tín hiệu từ Firebase
    const signalUnsub = listenToSignals(this.roomId, pairId, otherUid, {
      onOffer: async (offerData) => {
        // Chỉ Callee xử lý Offer từ Caller (hoặc nếu Caller nhận lại theo flow hợp lệ)
        if (offerData.timestamp <= peerEntry.lastOfferTimestamp) return;
        peerEntry.lastOfferTimestamp = offerData.timestamp;

        try {
          console.info(`[WebRTC Signal] Nhận Offer từ ${otherUid}`);
          applyCodecPreferences(pc);

          await pc.setRemoteDescription(new RTCSessionDescription({
            type: offerData.type,
            sdp: offerData.sdp
          }));

          // Xả hàng đợi ICE candidates
          await this._drainCandidateQueue(peerEntry);

          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await sendAnswer(this.roomId, pairId, answer, this.myUid);
          console.info(`[WebRTC Signal] Đã gửi Answer tới ${otherUid}`);
        } catch (err) {
          console.error('[WebRTC] Lỗi xử lý Offer:', err);
        }
      },

      onAnswer: async (answerData) => {
        if (answerData.timestamp <= peerEntry.lastAnswerTimestamp) return;
        peerEntry.lastAnswerTimestamp = answerData.timestamp;

        try {
          console.info(`[WebRTC Signal] Nhận Answer từ ${otherUid}`);
          if (pc.signalingState === 'have-local-offer') {
            await pc.setRemoteDescription(new RTCSessionDescription({
              type: answerData.type,
              sdp: answerData.sdp
            }));
            await this._drainCandidateQueue(peerEntry);
          }
        } catch (err) {
          console.error('[WebRTC] Lỗi xử lý Answer:', err);
        }
      },

      onRequestOffer: async (reqData) => {
        // Caller nhận yêu cầu từ Callee để tạo Offer mới cho renegotiation
        if (isCaller) {
          console.info(`[WebRTC Signal] Caller nhận requestOffer từ ${otherUid}, đang tạo Offer mới...`);
          try {
            applyCodecPreferences(pc);
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            await sendOffer(this.roomId, pairId, offer, this.myUid);
          } catch (err) {
            console.error('[WebRTC] Lỗi tạo offer từ requestOffer:', err);
          }
        }
      },

      onCandidate: async (candidateData) => {
        try {
          const candidate = new RTCIceCandidate(candidateData);
          if (pc.remoteDescription && pc.remoteDescription.type) {
            await pc.addIceCandidate(candidate);
          } else {
            // Buffer lại cho đến khi setRemoteDescription hoàn tất
            peerEntry.candidateQueue.push(candidate);
          }
        } catch (err) {
          console.warn('[WebRTC] Lỗi thêm candidate:', err);
        }
      }
    });

    peerEntry.signalUnsub = signalUnsub;
    this.peers.set(otherUid, peerEntry);

    // Nếu là Caller, khởi tạo Offer ban đầu
    if (isCaller) {
      setTimeout(async () => {
        try {
          if (pc.signalingState === 'stable') {
            applyCodecPreferences(pc);
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            await sendOffer(this.roomId, pairId, offer, this.myUid);
            console.info(`[WebRTC] Initial Offer sent from ${this.myUid} to ${otherUid}`);
          }
        } catch (e) {
          console.warn('[WebRTC] Lỗi gửi initial offer:', e);
        }
      }, 100);
    }

    return pc;
  }

  async _drainCandidateQueue(peerEntry) {
    while (peerEntry.candidateQueue.length > 0) {
      const candidate = peerEntry.candidateQueue.shift();
      try {
        await peerEntry.pc.addIceCandidate(candidate);
      } catch (e) {
        console.warn('[WebRTC] Lỗi xả candidate từ queue:', e);
      }
    }
  }

  /**
   * Bắt đầu chia sẻ màn hình với âm thanh hệ thống (getDisplayMedia)
   * Không xin quyền micro (getUserMedia)
   */
  async startScreenShare(presetKey = 'high', hintKey = 'detail') {
    this.currentPresetKey = presetKey;
    this.currentHintKey = hintKey;
    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS.high;
    const hint = CONTENT_HINTS[hintKey] || CONTENT_HINTS.detail;

    // Yêu cầu màn hình và âm thanh hệ thống
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        ...preset.constraints,
        displaySurface: 'monitor',
      },
      audio: true // Thu âm thanh hệ thống
    });

    this.localStream = stream;
    this.isScreenSharing = true;

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      // Đặt contentHint ('detail' cho Game/Text, 'motion' cho Movie)
      videoTrack.contentHint = hint.hint;

      // Xử lý khi người dùng ấn nút "Stop sharing" của trình duyệt
      videoTrack.onended = () => {
        this.stopScreenShare();
      };
    }

    // Đẩy tracks vào tất cả các peer connection
    for (const [otherUid, peerEntry] of this.peers.entries()) {
      const pc = peerEntry.pc;
      stream.getTracks().forEach(track => {
        pc.addTrack(track, stream);
      });
      // Đặt giới hạn bitrate
      setSenderMaxBitrate(pc, preset.maxBitrate);
    }

    return stream;
  }

  /**
   * Dừng chia sẻ màn hình
   */
  stopScreenShare() {
    if (!this.localStream) return;

    this.localStream.getTracks().forEach(track => {
      try {
        track.stop();
      } catch (e) {}
    });

    // Gỡ track khỏi tất cả các peer connection
    for (const [otherUid, peerEntry] of this.peers.entries()) {
      const pc = peerEntry.pc;
      const senders = pc.getSenders();
      for (const track of this.localStream.getTracks()) {
        const sender = senders.find(s => s.track === track);
        if (sender) {
          try {
            pc.removeTrack(sender);
          } catch (e) {}
        }
      }
    }

    this.localStream = null;
    this.isScreenSharing = false;
  }

  /**
   * Thay đổi Preset chất lượng trực tiếp trong lúc đang stream
   * Không ngắt chia sẻ màn hình
   */
  async updateQualityPreset(presetKey) {
    this.currentPresetKey = presetKey;
    const preset = QUALITY_PRESETS[presetKey];
    if (!preset) return;

    if (this.localStream) {
      const videoTrack = this.localStream.getVideoTracks()[0];
      if (videoTrack) {
        try {
          // Áp dụng constraints mới trực tiếp lên video track
          await videoTrack.applyConstraints(preset.constraints);
          console.info(`[WebRTC] Đã cập nhật constraints: ${preset.name}`);
        } catch (err) {
          console.warn('[WebRTC] Không thể áp dụng constraints:', err);
        }
      }

      // Cập nhật bitrate sender trên toàn bộ peers
      for (const [otherUid, peerEntry] of this.peers.entries()) {
        await setSenderMaxBitrate(peerEntry.pc, preset.maxBitrate);
      }
    }
  }

  /**
   * Thay đổi Content Hint (Game/Đọc chữ vs Xem phim) trực tiếp
   */
  updateContentHint(hintKey) {
    this.currentHintKey = hintKey;
    const hint = CONTENT_HINTS[hintKey];
    if (!hint) return;

    if (this.localStream) {
      const videoTrack = this.localStream.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.contentHint = hint.hint;
        console.info(`[WebRTC] Đã chuyển contentHint sang: ${hint.hint}`);
      }
    }
  }

  /**
   * Đóng kết nối với một peer đã rời phòng
   */
  removePeer(otherUid) {
    const peerEntry = this.peers.get(otherUid);
    if (!peerEntry) return;

    if (peerEntry.signalUnsub) {
      peerEntry.signalUnsub();
    }
    try {
      peerEntry.pc.close();
    } catch (e) {}

    cleanupPairSignal(this.roomId, peerEntry.pairId);
    this.peers.delete(otherUid);

    if (this.onRemoteStreamRemoved) {
      this.onRemoteStreamRemoved(otherUid);
    }
  }

  /**
   * Dọn dẹp toàn bộ kết nối khi rời phòng
   */
  destroy() {
    this.stopScreenShare();
    for (const [otherUid] of this.peers.entries()) {
      this.removePeer(otherUid);
    }
    this.peers.clear();
  }
}
