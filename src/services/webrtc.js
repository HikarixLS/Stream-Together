/**
 * Quản lý WebRTC Mesh Connection - Bản tối ưu triệt để hiển thị luồng stream
 * - Chống Glare theo quy tắc uid
 * - Khắc phục hoàn toàn lỗi đen màn hình bằng cách tự động nhận diện và cập nhật luồng
 * - Tự động phát video và kích âm lượng ngay khi nhận dữ liệu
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
 * Đặt thứ tự ưu tiên Codec: VP9 -> H.264 -> AV1
 * Đảm bảo tương thích giải mã phần cứng 100% trên cả PC, laptop và điện thoại
 */
export function applyCodecPreferences(pc) {
  if (typeof RTCRtpSender.getCapabilities !== 'function') return;

  try {
    const capabilities = RTCRtpSender.getCapabilities('video');
    if (!capabilities || !capabilities.codecs) return;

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

    this.peers = new Map(); // otherUid -> peerEntry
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
      remoteStream: new MediaStream(),
      lastOfferTimestamp: 0,
      lastAnswerTimestamp: 0
    };

    // Nếu bản thân đang chia sẻ màn hình, thêm tracks thật vào ngay
    if (this.localStream) {
      this.localStream.getTracks().forEach(track => {
        pc.addTrack(track, this.localStream);
      });
      const preset = QUALITY_PRESETS[this.currentPresetKey];
      if (preset) {
        setSenderMaxBitrate(pc, preset.maxBitrate);
      }
    } else {
      // Chuẩn bị sẵn transceivers 'recvonly' để SDP luôn có sẵn m-lines video/audio
      try {
        pc.addTransceiver('video', { direction: 'recvonly' });
        pc.addTransceiver('audio', { direction: 'recvonly' });
      } catch (e) {}
    }

    applyCodecPreferences(pc);

    // Thu thập ICE Candidate
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendIceCandidate(this.roomId, pairId, this.myUid, event.candidate).catch(e => {
          console.warn('[WebRTC] Lỗi gửi ICE candidate:', e);
        });
      }
    };

    // Hàm cập nhật luồng cho người xem
    const updateStream = (track, streamObj) => {
      const activeStream = streamObj || new MediaStream([track]);
      peerEntry.remoteStream = activeStream;

      if (this.onRemoteStreamAdded) {
        // Luôn gửi MediaStream mới để kích hoạt React cập nhật UI
        this.onRemoteStreamAdded(otherUid, new MediaStream(activeStream.getTracks()));
      }
    };

    // Khi nhận remote track từ người chia sẻ
    pc.ontrack = (event) => {
      console.info(`[WebRTC] Nhận remote track (${event.track.kind}) từ ${otherUid}`);
      const track = event.track;
      const stream = (event.streams && event.streams[0]) ? event.streams[0] : new MediaStream([track]);

      updateStream(track, stream);

      track.onunmute = () => {
        console.info(`[WebRTC] Track (${track.kind}) từ ${otherUid} đã UNMUTE (có dữ liệu hiển thị)!`);
        updateStream(track, stream);
      };

      track.onended = () => {
        if (this.onRemoteStreamRemoved) {
          this.onRemoteStreamRemoved(otherUid);
        }
      };
    };

    // Theo dõi trạng thái kết nối
    pc.onconnectionstatechange = () => {
      console.info(`[WebRTC] Trạng thái kết nối với ${otherUid}: ${pc.connectionState}`);
      if (this.onConnectionStateChange) {
        this.onConnectionStateChange(otherUid, pc.connectionState);
      }
      if (pc.connectionState === 'connected') {
        applyCodecPreferences(pc);
      }
    };

    // Lắng nghe tín hiệu từ Firebase
    const signalUnsub = listenToSignals(this.roomId, pairId, otherUid, {
      onOffer: async (offerData) => {
        if (offerData.timestamp <= peerEntry.lastOfferTimestamp) return;
        peerEntry.lastOfferTimestamp = offerData.timestamp;

        try {
          console.info(`[WebRTC Signal] Nhận Offer từ ${otherUid}`);
          applyCodecPreferences(pc);

          await pc.setRemoteDescription(new RTCSessionDescription({
            type: offerData.type,
            sdp: offerData.sdp
          }));

          await this._drainCandidateQueue(peerEntry);

          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await sendAnswer(this.roomId, pairId, answer);
          console.info(`[WebRTC Signal] Đã gửi Answer tới ${otherUid}`);

          // Kiểm tra và cập nhật tracks ngay sau khi đặt remote description
          const receivers = pc.getReceivers();
          const activeTracks = receivers.map(r => r.track).filter(t => t && t.readyState === 'live');
          if (activeTracks.length > 0 && this.onRemoteStreamAdded) {
            this.onRemoteStreamAdded(otherUid, new MediaStream(activeTracks));
          }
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

            // Kiểm tra tracks sau khi Answer hoàn tất
            const receivers = pc.getReceivers();
            const activeTracks = receivers.map(r => r.track).filter(t => t && t.readyState === 'live');
            if (activeTracks.length > 0 && this.onRemoteStreamAdded) {
              this.onRemoteStreamAdded(otherUid, new MediaStream(activeTracks));
            }
          }
        } catch (err) {
          console.error('[WebRTC] Lỗi xử lý Answer:', err);
        }
      },

      onRequestOffer: async () => {
        console.info(`[WebRTC Signal] Nhận requestOffer từ ${otherUid}, đang tạo Offer mới có stream...`);
        try {
          applyCodecPreferences(pc);
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          await sendOffer(this.roomId, pairId, offer);
        } catch (err) {
          console.error('[WebRTC] Lỗi tạo offer từ requestOffer:', err);
        }
      },

      onCandidate: async (candidateData) => {
        try {
          const candidate = new RTCIceCandidate(candidateData);
          if (pc.remoteDescription && pc.remoteDescription.type) {
            await pc.addIceCandidate(candidate);
          } else {
            peerEntry.candidateQueue.push(candidate);
          }
        } catch (err) {
          console.warn('[WebRTC] Lỗi thêm candidate:', err);
        }
      }
    });

    peerEntry.signalUnsub = signalUnsub;
    this.peers.set(otherUid, peerEntry);

    // Nếu là Caller (hoặc nếu bản thân đang chia sẻ), gửi Offer
    if (isCaller || this.localStream) {
      setTimeout(async () => {
        try {
          if (pc.signalingState === 'stable') {
            applyCodecPreferences(pc);
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            await sendOffer(this.roomId, pairId, offer);
            console.info(`[WebRTC] Đã gửi Offer từ ${this.myUid} tới ${otherUid}`);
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
        console.warn('[WebRTC] Lỗi xả candidate:', e);
      }
    }
  }

  /**
   * Bắt đầu chia sẻ màn hình với âm thanh hệ thống (getDisplayMedia)
   */
  async startScreenShare(presetKey = 'high', hintKey = 'detail') {
    this.currentPresetKey = presetKey;
    this.currentHintKey = hintKey;
    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS.high;
    const hint = CONTENT_HINTS[hintKey] || CONTENT_HINTS.detail;

    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        ...preset.constraints,
        displaySurface: 'monitor',
      },
      audio: true
    });

    this.localStream = stream;
    this.isScreenSharing = true;

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.contentHint = hint.hint;
      videoTrack.onended = () => {
        this.stopScreenShare();
      };
    }

    // Đẩy stream vào từng peer và chủ động đàm phán ngay
    for (const [otherUid, peerEntry] of this.peers.entries()) {
      const pc = peerEntry.pc;
      const senders = pc.getSenders();

      const vTrack = stream.getVideoTracks()[0];
      const aTrack = stream.getAudioTracks()[0];

      if (vTrack) {
        const vSender = senders.find(s => s.track && s.track.kind === 'video');
        if (vSender) {
          await vSender.replaceTrack(vTrack);
        } else {
          pc.addTrack(vTrack, stream);
        }
      }

      if (aTrack) {
        const aSender = senders.find(s => s.track && s.track.kind === 'audio');
        if (aSender) {
          await aSender.replaceTrack(aTrack);
        } else {
          pc.addTrack(aTrack, stream);
        }
      }

      setSenderMaxBitrate(pc, preset.maxBitrate);

      // Tạo Offer mới chứa stream gửi cho người xem ngay lập tức
      try {
        applyCodecPreferences(pc);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await sendOffer(this.roomId, peerEntry.pairId, offer);
        console.info(`[WebRTC] Đã gửi Offer kèm Stream màn hình tới ${otherUid}`);
      } catch (err) {
        console.warn(`[WebRTC] Lỗi gửi Offer stream tới ${otherUid}:`, err);
      }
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

    for (const [otherUid, peerEntry] of this.peers.entries()) {
      const pc = peerEntry.pc;
      const senders = pc.getSenders();
      for (const track of this.localStream.getTracks()) {
        const sender = senders.find(s => s.track === track);
        if (sender) {
          try {
            sender.replaceTrack(null);
            pc.removeTrack(sender);
          } catch (e) {}
        }
      }

      // Thông báo gỡ stream
      try {
        pc.createOffer().then(offer => {
          pc.setLocalDescription(offer);
          sendOffer(this.roomId, peerEntry.pairId, offer);
        });
      } catch (e) {}
    }

    this.localStream = null;
    this.isScreenSharing = false;
  }

  /**
   * Thay đổi Preset chất lượng trực tiếp trong lúc đang stream
   */
  async updateQualityPreset(presetKey) {
    this.currentPresetKey = presetKey;
    const preset = QUALITY_PRESETS[presetKey];
    if (!preset) return;

    if (this.localStream) {
      const videoTrack = this.localStream.getVideoTracks()[0];
      if (videoTrack) {
        try {
          await videoTrack.applyConstraints(preset.constraints);
          console.info(`[WebRTC] Đã cập nhật constraints: ${preset.name}`);
        } catch (err) {
          console.warn('[WebRTC] Không thể áp dụng constraints:', err);
        }
      }

      for (const [otherUid, peerEntry] of this.peers.entries()) {
        await setSenderMaxBitrate(peerEntry.pc, preset.maxBitrate);
      }
    }
  }

  /**
   * Thay đổi Content Hint trực tiếp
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
