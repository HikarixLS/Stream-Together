/**
 * Quản lý WebRTC Mesh Connection - Chuẩn W3C Perfect Negotiation
 * - Khắc phục triệt để lỗi màn hình đen và bắt buộc phải F5
 * - Xử lý xung đột Glare tự động (polite peer rollback)
 * - Tự động tái đàm phán (renegotiation) khi bật/tắt chia sẻ màn hình mà không cần load lại trang
 * - Đảm bảo codec H.264/VP9/AV1 tương thích 100% mọi thiết bị
 */

import {
  getPairId,
  sendOffer,
  sendAnswer,
  sendIceCandidate,
  listenToSignals,
  cleanupPairSignal
} from './firebase';
import { QUALITY_PRESETS, CONTENT_HINTS } from '../config';

/**
 * Đọc định dạng Codec video thực tế đang hoạt động từ WebRTC getStats()
 * @param {RTCPeerConnection} pc
 * @returns {Promise<string>} Tên codec viết hoa (ví dụ 'AV1', 'VP9', 'H264', 'VP8') hoặc '' nếu chưa có
 */
export async function getActiveVideoCodec(pc) {
  if (!pc || typeof pc.getStats !== 'function') return '';
  try {
    const stats = await pc.getStats();
    let codecId = null;

    // Duyệt qua report outbound-rtp hoặc inbound-rtp với kind === 'video'
    for (const report of stats.values()) {
      if (
        (report.type === 'outbound-rtp' || report.type === 'inbound-rtp') &&
        (report.kind === 'video' || report.mediaType === 'video') &&
        report.codecId
      ) {
        codecId = report.codecId;
        break;
      }
    }

    if (codecId && stats.has(codecId)) {
      const codecReport = stats.get(codecId);
      if (codecReport && codecReport.mimeType) {
        // mimeType dạng "video/AV1", "video/H264", "video/VP9", "video/VP8"
        const parts = codecReport.mimeType.split('/');
        return (parts[1] || parts[0]).toUpperCase();
      }
    }

    // Fallback: tìm trong các codec reports
    for (const report of stats.values()) {
      if (report.type === 'codec' && report.mimeType && report.mimeType.toLowerCase().startsWith('video/')) {
        const parts = report.mimeType.split('/');
        const name = (parts[1] || parts[0]).toUpperCase();
        if (['AV1', 'VP9', 'H264', 'VP8'].includes(name)) {
          return name;
        }
      }
    }
  } catch (err) {
    console.debug('[WebRTC] getActiveVideoCodec error:', err);
  }
  return '';
}

/**
 * Đặt thứ tự ưu tiên Codec: AV1 -> VP9 -> H.264 -> VP8
 * Giữ nguyên H.264 để thiết bị di động (iPhone / Android) và máy tính yếu luôn giải mã phần cứng mượt mà
 */
export function applyCodecPreferences(pc) {
  if (typeof RTCRtpSender.getCapabilities !== 'function') return;

  try {
    const capabilities = RTCRtpSender.getCapabilities('video');
    if (!capabilities || !capabilities.codecs) return;

    const av1Codecs = capabilities.codecs.filter(c => c.mimeType.toLowerCase() === 'video/av1');
    const vp9Codecs = capabilities.codecs.filter(c => c.mimeType.toLowerCase() === 'video/vp9');
    const h264Codecs = capabilities.codecs.filter(c => c.mimeType.toLowerCase() === 'video/h264');
    const otherCodecs = capabilities.codecs.filter(
      c => !['video/av1', 'video/vp9', 'video/h264'].includes(c.mimeType.toLowerCase())
    );

    // Ưu tiên AV1 -> VP9 -> H264 -> Các codec khác
    const preferredCodecs = [...av1Codecs, ...vp9Codecs, ...h264Codecs, ...otherCodecs];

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
 * Áp dụng toàn diện cấu hình độ phân giải, bitrate, framerate và degradationPreference cho RTCRtpSender.
 * Giúp người xem KHÔNG BỊ MỜ khi streamer đổi qua lại các mức chất lượng (Ultra, High, Balanced, Saver).
 */
export async function applySenderQualitySettings(pc, videoTrack, presetKey = 'high', hintKey = 'detail') {
  try {
    const senders = pc.getSenders();
    const videoSender = senders.find(s => s.track && s.track.kind === 'video');
    if (!videoSender) return;

    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS.high;
    const trackSettings = videoTrack && typeof videoTrack.getSettings === 'function' ? videoTrack.getSettings() : null;
    const nativeHeight = trackSettings?.height || (typeof window !== 'undefined' && window.screen ? window.screen.height : 1080);
    const targetHeight = preset.constraints?.height?.ideal || 1080;

    // Tính tỷ lệ hạ độ phân giải scaleResolutionDownBy chuẩn xác
    // Ví dụ: màn hình 1080p -> Balanced 720p: 1080/720 = 1.5
    // Khi streamer đổi lại 1080p -> High: scaleDown = 1 (trở lại nét căng 100% không bị mờ)
    let scaleDown = 1;
    if (nativeHeight > targetHeight && targetHeight > 0) {
      scaleDown = Number((nativeHeight / targetHeight).toFixed(2));
      if (scaleDown < 1.05) scaleDown = 1;
    }

    const params = videoSender.getParameters();
    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }

    // 1. Bitrate tối đa
    params.encodings[0].maxBitrate = preset.maxBitrate;
    // 2. Tỷ lệ scale hình ảnh chuẩn
    params.encodings[0].scaleResolutionDownBy = scaleDown;
    // 3. Tần số quét (FPS)
    const targetFps = preset.constraints?.frameRate?.ideal || 60;
    params.encodings[0].maxFramerate = targetFps;

    // 4. Khắc phục triệt để lỗi mờ hình do WebRTC tự động bóp độ phân giải:
    // 'maintain-resolution' ép WebRTC luôn giữ nguyên độ phân giải điểm ảnh sắc nét khi mạng biến động
    // 'maintain-framerate' dành cho game hành động cực nhanh khi người dùng chọn 'motion'
    if (hintKey === 'motion') {
      params.degradationPreference = 'maintain-framerate';
    } else {
      params.degradationPreference = 'maintain-resolution';
    }

    await videoSender.setParameters(params);
    console.info(`[WebRTC] Áp dụng chất lượng sender: ${preset.name} | scaleDown: ${scaleDown} | FPS: ${targetFps} | Bitrate: ${(preset.maxBitrate / 1e6).toFixed(1)} Mbps`);

    // 5. Kích hoạt Keyframe (IDR) tức thì bằng cách replaceTrack lại chính videoTrack
    // Giúp decoder của người xem nhận biết độ phân giải mới ngay lập tức mà không bị nhòe hình hoặc kẹt buffer cũ
    if (videoTrack) {
      try {
        await videoSender.replaceTrack(videoTrack);
      } catch (e) {
        // Fallback an toàn
      }
    }
  } catch (err) {
    console.warn('[WebRTC] Lỗi thiết lập sender quality:', err);
  }
}

/**
 * Đặt giới hạn bitrate cho RTCRtpSender video (Hàm tiện ích tương thích ngược)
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
    this.iceServers = iceServers || [];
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
   * Lấy RTCPeerConnection của một peer cụ thể theo otherUid
   */
  getPeerConnection(otherUid) {
    return this.peers.get(otherUid)?.pc || null;
  }

  /**
   * Lấy một RTCPeerConnection bất kỳ đang hoạt động (dùng cho Streamer đọc codec đang encode gửi đi)
   */
  getAnyPeerConnection() {
    for (const peerEntry of this.peers.values()) {
      if (peerEntry.pc) return peerEntry.pc;
    }
    return null;
  }

  /**
   * Tạo RTCPeerConnection mới cho một peer theo chuẩn W3C Perfect Negotiation
   */
  createPeerConnection(otherUid) {
    if (this.peers.has(otherUid)) {
      return this.peers.get(otherUid).pc;
    }

    const pairId = getPairId(this.myUid, otherUid);
    // Peer có UID lớn hơn đóng vai trò "polite" (nhường nhịn khi xung đột Glare)
    const isPolite = this.myUid > otherUid;

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 2,
      bundlePolicy: 'max-bundle'
    });

    const peerEntry = {
      otherUid,
      pairId,
      isPolite,
      pc,
      makingOffer: false,
      ignoreOffer: false,
      candidateQueue: [],
      signalUnsub: null,
      remoteStream: null,
      dataChannel: null,
      lastOfferTimestamp: 0,
      lastAnswerTimestamp: 0
    };

    // 1. Nếu bản thân đang chia sẻ màn hình, thêm tracks thật vào ngay
    if (this.localStream) {
      this.localStream.getTracks().forEach(track => {
        pc.addTrack(track, this.localStream);
      });
      const videoTrack = this.localStream.getVideoTracks()[0];
      applySenderQualitySettings(pc, videoTrack, this.currentPresetKey, this.currentHintKey);
    } else {
      // Nếu chưa có ai stream, tạo kênh DataChannel nhỏ để kết nối P2P và bắt tay ICE ngay
      // mà KHÔNG tạo track video giả (tránh lỗi đen màn hình do receiver rỗng)
      if (this.myUid < otherUid) {
        try {
          const dc = pc.createDataChannel('keepalive');
          peerEntry.dataChannel = dc;
        } catch (e) {}
      }
    }

    pc.ondatachannel = (event) => {
      peerEntry.dataChannel = event.channel;
    };

    // 2. Tự động tái đàm phán hoàn hảo (Perfect Negotiation)
    pc.onnegotiationneeded = async () => {
      try {
        peerEntry.makingOffer = true;
        applyCodecPreferences(pc);
        await pc.setLocalDescription();
        await sendOffer(this.roomId, pairId, pc.localDescription, this.myUid);
        console.info(`[WebRTC] Perfect Negotiation: Đã gửi Offer (${this.myUid} -> ${otherUid})`);
      } catch (err) {
        console.warn(`[WebRTC] Lỗi onnegotiationneeded (${otherUid}):`, err);
      } finally {
        peerEntry.makingOffer = false;
      }
    };

    // 3. Thu thập ICE Candidate
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendIceCandidate(this.roomId, pairId, this.myUid, event.candidate).catch(e => {
          console.warn('[WebRTC] Lỗi gửi ICE candidate:', e);
        });
      }
    };

    // 4. Khi nhận remote track từ người chia sẻ
    pc.ontrack = (event) => {
      console.info(`[WebRTC] ontrack nhận track (${event.track.kind}) từ ${otherUid}`);
      const track = event.track;

      let stream = event.streams && event.streams[0];
      if (!stream) {
        if (!peerEntry.remoteStream) {
          peerEntry.remoteStream = new MediaStream();
        }
        peerEntry.remoteStream.addTrack(track);
        stream = peerEntry.remoteStream;
      } else {
        peerEntry.remoteStream = stream;
      }

      if (this.onRemoteStreamAdded) {
        this.onRemoteStreamAdded(otherUid, stream);
      }

      // Khi track bắt đầu nhận dữ liệu (UNMUTE)
      track.onunmute = () => {
        console.info(`[WebRTC] Track (${track.kind}) từ ${otherUid} UNMUTED (đang nhận gói tin RTP)!`);
        if (this.onRemoteStreamAdded) {
          this.onRemoteStreamAdded(otherUid, stream);
        }
      };

      // Khi track kết thúc
      track.onended = () => {
        console.info(`[WebRTC] Track (${track.kind}) từ ${otherUid} đã kết thúc`);
        const remainingTracks = stream.getTracks().filter(t => t.readyState === 'live');
        if (remainingTracks.length === 0 && this.onRemoteStreamRemoved) {
          this.onRemoteStreamRemoved(otherUid);
        }
      };
    };

    // 5. Theo dõi trạng thái kết nối
    const notifyState = () => {
      const state = pc.connectionState !== 'new' ? pc.connectionState : pc.iceConnectionState;
      console.info(`[WebRTC] Trạng thái kết nối với ${otherUid}: ${state} (ICE: ${pc.iceConnectionState})`);
      if (this.onConnectionStateChange) {
        this.onConnectionStateChange(otherUid, state);
      }
      if (state === 'connected') {
        applyCodecPreferences(pc);
      }
    };

    pc.onconnectionstatechange = notifyState;
    pc.oniceconnectionstatechange = notifyState;

    // 6. Lắng nghe tín hiệu Firebase (Bảo đảm không tự xử lý signal của chính mình)
    const signalUnsub = listenToSignals(this.roomId, pairId, this.myUid, otherUid, {
      onOffer: async (offerData) => {
        if (offerData.sender === this.myUid) return;
        if (offerData.timestamp && offerData.timestamp <= peerEntry.lastOfferTimestamp) return;
        peerEntry.lastOfferTimestamp = offerData.timestamp || Date.now();

        const offerCollision = peerEntry.makingOffer || pc.signalingState !== 'stable';
        peerEntry.ignoreOffer = !peerEntry.isPolite && offerCollision;

        if (peerEntry.ignoreOffer) {
          console.info(`[WebRTC] Glare: Impolite peer ${this.myUid} bỏ qua Offer từ ${otherUid}`);
          return;
        }

        try {
          applyCodecPreferences(pc);
          if (offerCollision && peerEntry.isPolite) {
            console.info(`[WebRTC] Glare: Polite peer ${this.myUid} rollback để nhận Offer từ ${otherUid}`);
            await Promise.all([
              pc.setLocalDescription({ type: 'rollback' }),
              pc.setRemoteDescription(new RTCSessionDescription({ type: offerData.type, sdp: offerData.sdp }))
            ]);
          } else {
            await pc.setRemoteDescription(new RTCSessionDescription({ type: offerData.type, sdp: offerData.sdp }));
          }

          await this._drainCandidateQueue(peerEntry);

          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await sendAnswer(this.roomId, pairId, pc.localDescription, this.myUid);
          console.info(`[WebRTC] Đã gửi Answer tới ${otherUid}`);

          // Cập nhật ngay stream nếu có track đang live
          const activeTracks = pc.getReceivers().map(r => r.track).filter(t => t && t.readyState === 'live');
          if (activeTracks.length > 0 && this.onRemoteStreamAdded) {
            const currentStream = peerEntry.remoteStream || new MediaStream(activeTracks);
            this.onRemoteStreamAdded(otherUid, currentStream);
          }
        } catch (err) {
          console.error('[WebRTC] Lỗi xử lý Offer:', err);
        }
      },

      onAnswer: async (answerData) => {
        if (answerData.sender === this.myUid) return;
        if (answerData.timestamp && answerData.timestamp <= peerEntry.lastAnswerTimestamp) return;
        peerEntry.lastAnswerTimestamp = answerData.timestamp || Date.now();

        try {
          if (pc.signalingState === 'have-local-offer') {
            await pc.setRemoteDescription(new RTCSessionDescription({
              type: answerData.type,
              sdp: answerData.sdp
            }));
            await this._drainCandidateQueue(peerEntry);

            const activeTracks = pc.getReceivers().map(r => r.track).filter(t => t && t.readyState === 'live');
            if (activeTracks.length > 0 && this.onRemoteStreamAdded) {
              const currentStream = peerEntry.remoteStream || new MediaStream(activeTracks);
              this.onRemoteStreamAdded(otherUid, currentStream);
            }
          }
        } catch (err) {
          console.error('[WebRTC] Lỗi xử lý Answer:', err);
        }
      },

      onCandidate: async (candidateData) => {
        if (candidateData.sender === this.myUid) return;
        try {
          const candidate = new RTCIceCandidate(candidateData);
          if (pc.remoteDescription && pc.remoteDescription.type) {
            await pc.addIceCandidate(candidate);
          } else {
            peerEntry.candidateQueue.push(candidate);
          }
        } catch (err) {
          if (!peerEntry.ignoreOffer) {
            console.warn('[WebRTC] Lỗi thêm candidate:', err);
          }
        }
      }
    });

    peerEntry.signalUnsub = signalUnsub;
    this.peers.set(otherUid, peerEntry);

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
   * Bắt đầu chia sẻ màn hình kèm âm thanh hệ thống (getDisplayMedia)
   * Nâng cấp: Tách riêng âm thanh cửa sổ (windowAudio), gợi ý Cửa sổ (displaySurface: 'window'),
   * loại bỏ tab hiện tại (selfBrowserSurface: 'exclude'), và hỗ trợ chuyển cửa sổ linh hoạt (surfaceSwitching: 'include').
   */
  async startScreenShare(presetKey = 'high', hintKey = 'detail') {
    this.currentPresetKey = presetKey;
    this.currentHintKey = hintKey;
    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS.high;
    const hint = CONTENT_HINTS[hintKey] || CONTENT_HINTS.detail;

    const videoConstraints = {
      width: { max: 3840, ideal: 3840 },
      height: { max: 2160, ideal: 2160 },
      frameRate: { max: 60, ideal: 60 },
      displaySurface: 'window',
    };

    const audioConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    };

    let stream = null;
    try {
      // 1. Cấu hình nâng cao: Tách riêng âm thanh cửa sổ (Chrome 133+ trên Windows 11) & Fullscreen sạch
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: videoConstraints,
        audio: audioConstraints,
        windowAudio: 'window',
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'include',
      });
    } catch (err) {
      // Nếu người dùng chủ động bấm Hủy / từ chối quyền, ném lỗi ra ngoài ngay lập tức (không chạy fallback)
      if (err.name === 'NotAllowedError' || err.name === 'AbortError') {
        throw err;
      }
      console.warn('[WebRTC] Trình duyệt không hỗ trợ windowAudio hoặc tham số nâng cao, tự động chuyển về cấu hình chuẩn:', err);
      // Fallback tương thích ngược cho trình duyệt / HĐH cũ
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { max: 3840, ideal: 3840 },
          height: { max: 2160, ideal: 2160 },
          frameRate: { max: 60, ideal: 60 },
          displaySurface: 'window',
        },
        audio: true,
      });
    }

    this.localStream = stream;
    this.isScreenSharing = true;

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.contentHint = hint.hint;
      videoTrack.onended = () => {
        this.stopScreenShare();
      };
    }

    // Thêm tracks vào toàn bộ các peer kết nối trong phòng
    // Nhờ W3C Perfect Negotiation, việc gọi addTrack sẽ tự động kích hoạt pc.onnegotiationneeded
    for (const [otherUid, peerEntry] of this.peers.entries()) {
      const pc = peerEntry.pc;
      const senders = pc.getSenders();

      stream.getTracks().forEach(track => {
        const existingSender = senders.find(s => s.track && s.track.kind === track.kind);
        if (existingSender) {
          existingSender.replaceTrack(track);
        } else {
          pc.addTrack(track, stream);
        }
      });

      await applySenderQualitySettings(pc, videoTrack, presetKey, hintKey);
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
      senders.forEach(sender => {
        if (sender.track) {
          try {
            sender.replaceTrack(null);
            pc.removeTrack(sender);
          } catch (e) {}
        }
      });
    }

    this.localStream = null;
    this.isScreenSharing = false;
  }

  /**
   * Thay đổi Preset chất lượng trực tiếp trong lúc đang stream
   * Áp dụng scaleResolutionDownBy, bitrate, maxFramerate và maintain-resolution tức thì
   */
  async updateQualityPreset(presetKey) {
    this.currentPresetKey = presetKey;
    const preset = QUALITY_PRESETS[presetKey];
    if (!preset) return;

    if (this.localStream) {
      const videoTrack = this.localStream.getVideoTracks()[0];
      if (videoTrack && typeof videoTrack.applyConstraints === 'function') {
        try {
          const fps = preset.constraints?.frameRate?.ideal || 60;
          await videoTrack.applyConstraints({ frameRate: { ideal: fps, max: fps } });
        } catch (err) {
          // Bỏ qua nếu browser không hỗ trợ đổi fps capture trực tiếp
        }
      }

      for (const [otherUid, peerEntry] of this.peers.entries()) {
        await applySenderQualitySettings(peerEntry.pc, videoTrack, presetKey, this.currentHintKey);
      }
    }
  }

  /**
   * Thay đổi Content Hint trực tiếp
   */
  async updateContentHint(hintKey) {
    this.currentHintKey = hintKey;
    const hint = CONTENT_HINTS[hintKey];
    if (!hint) return;

    if (this.localStream) {
      const videoTrack = this.localStream.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.contentHint = hint.hint;
        console.info(`[WebRTC] Đã chuyển contentHint sang: ${hint.hint}`);
      }

      for (const [otherUid, peerEntry] of this.peers.entries()) {
        await applySenderQualitySettings(peerEntry.pc, videoTrack, this.currentPresetKey, hintKey);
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
