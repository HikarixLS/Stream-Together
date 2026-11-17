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

    // Ưu tiên VP9 -> H.264 -> AV1 -> các codec khác để đảm bảo tương thích giải mã phần cứng tối đa
    const vp9Codecs = capabilities.codecs.filter(c => c.mimeType.toLowerCase() === 'video/vp9');
    const h264Codecs = capabilities.codecs.filter(c => c.mimeType.toLowerCase() === 'video/h264');
    const av1Codecs = capabilities.codecs.filter(c => c.mimeType.toLowerCase() === 'video/av1');
    const otherCodecs = capabilities.codecs.filter(
      c => !['video/vp9', 'video/h264', 'video/av1'].includes(c.mimeType.toLowerCase())
    );

    const preferredCodecs = [...vp9Codecs, ...h264Codecs, ...av1Codecs, ...otherCodecs];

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

    // Nếu bản thân đang chia sẻ màn hình, thêm tracks vào pc ngay
    if (this.localStream) {
      this.localStream.getTracks().forEach(track => {
        pc.addTrack(track, this.localStream);
      });
      const preset = QUALITY_PRESETS[this.currentPresetKey];
      if (preset) {
        setSenderMaxBitrate(pc, preset.maxBitrate);
      }
    } else {
      // Chỉ nhận (recvonly) để không tạo track rỗng gây đen màn hình
      try {
        pc.addTransceiver('video', { direction: 'recvonly' });
        pc.addTransceiver('audio', { direction: 'recvonly' });
      } catch (e) {
        console.warn('[WebRTC] addTransceiver warning:', e);
      }
    }
    applyCodecPreferences(pc);

    // ICE Candidate local -> gửi qua Firebase
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendIceCandidate(this.roomId, pairId, this.myUid, event.candidate).catch(e => {
          console.warn('[WebRTC] Lỗi gửi ICE candidate:', e);
        });
      }
    };

    // Khi nhận remote track thực sự từ người chia sẻ
    pc.ontrack = (event) => {
      console.info(`[WebRTC] Nhận remote track (${event.track.kind}) từ ${otherUid}`, event);
      const track = event.track;
      const stream = event.streams && event.streams[0] ? event.streams[0] : peerEntry.remoteStream;
      
      if (!stream.getTracks().includes(track)) {
        stream.addTrack(track);
      }
      peerEntry.remoteStream = stream;

      track.onended = () => {
        try {
          stream.removeTrack(track);
        } catch (e) {}
        if (stream.getTracks().length === 0) {
          if (this.onRemoteStreamRemoved) {
            this.onRemoteStreamRemoved(otherUid);
          }
        }
      };

      if (this.onRemoteStreamAdded) {
        this.onRemoteStreamAdded(otherUid, stream);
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
          await sendOffer(this.roomId, pairId, offer);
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
          await sendAnswer(this.roomId, pairId, answer);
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
            await sendOffer(this.roomId, pairId, offer);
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
            await sendOffer(this.roomId, pairId, offer);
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
      const transceivers = pc.getTransceivers();

      const vTrack = stream.getVideoTracks()[0];
      const aTrack = stream.getAudioTracks()[0];

      if (vTrack) {
        const vTransceiver = transceivers.find(t => t.receiver && t.receiver.track && t.receiver.track.kind === 'video');
        if (vTransceiver) {
          vTransceiver.direction = 'sendrecv';
          if (vTransceiver.sender) {
            vTransceiver.sender.replaceTrack(vTrack);
          }
        } else {
          pc.addTrack(vTrack, stream);
        }
      }

      if (aTrack) {
        const aTransceiver = transceivers.find(t => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio');
        if (aTransceiver) {
          aTransceiver.direction = 'sendrecv';
          if (aTransceiver.sender) {
            aTransceiver.sender.replaceTrack(aTrack);
          }
        } else {
          pc.addTrack(aTrack, stream);
        }
      }

      // Đặt giới hạn bitrate
      setSenderMaxBitrate(pc, preset.maxBitrate);

      // Kích hoạt renegotiate để bên nhận cập nhật SDP nhận hình ảnh ngay
      this.renegotiatePeer(otherUid);
    }

    return stream;
  }

  /**
   * Tái thương lượng SDP (Renegotiate)
   */
  async renegotiatePeer(otherUid) {
    const peerEntry = this.peers.get(otherUid);
    if (!peerEntry) return;
    const { pc, pairId, isCaller } = peerEntry;

    try {
      if (isCaller) {
        console.info(`[WebRTC] Caller (${this.myUid}) chủ động tạo Offer mới cho ${otherUid}`);
        applyCodecPreferences(pc);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await sendOffer(this.roomId, pairId, offer);
      } else {
        console.info(`[WebRTC] Callee (${this.myUid}) gửi requestOffer tới Caller (${otherUid})`);
        await requestOffer(this.roomId, pairId, this.myUid);
      }
    } catch (err) {
      console.error('[WebRTC] Lỗi trong renegotiatePeer:', err);
    }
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

    // Chuyển transceiver về recvonly và gỡ track
    for (const [otherUid, peerEntry] of this.peers.entries()) {
      const pc = peerEntry.pc;
      const transceivers = pc.getTransceivers();
      
      const vTransceiver = transceivers.find(t => t.receiver && t.receiver.track && t.receiver.track.kind === 'video');
      if (vTransceiver) {
        vTransceiver.direction = 'recvonly';
        if (vTransceiver.sender) {
          try { vTransceiver.sender.replaceTrack(null); } catch (e) {}
        }
      }

      const aTransceiver = transceivers.find(t => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio');
      if (aTransceiver) {
        aTransceiver.direction = 'recvonly';
        if (aTransceiver.sender) {
          try { aTransceiver.sender.replaceTrack(null); } catch (e) {}
        }
      }

      this.renegotiatePeer(otherUid);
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
