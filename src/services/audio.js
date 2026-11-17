/**
 * Quản lý âm thanh Web Audio API (GainNode) cho phép kích âm từ 0% đến 200%
 */

class StreamAudioController {
  constructor() {
    this.audioCtx = null;
    this.streamNodes = new Map(); // key: streamId -> { source, gainNode, isMuted, volume }
  }

  getAudioContext() {
    if (!this.audioCtx) {
      const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
      if (AudioCtxClass) {
        this.audioCtx = new AudioCtxClass();
      }
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  /**
   * Khởi tạo node khuếch đại âm lượng cho một MediaStream
   * @param {string} id Unique stream ID / peer ID
   * @param {MediaStream} stream
   * @param {number} initialVolume Gián trị từ 0 đến 2 (tương đương 0% đến 200%)
   */
  attachStream(id, stream, initialVolume = 1.0) {
    this.detachStream(id);

    if (!stream) return;
    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) {
      // Không có âm thanh trong stream
      return;
    }

    try {
      const ctx = this.getAudioContext();
      if (!ctx) return;

      // Tạo AudioSource từ stream
      const source = ctx.createMediaStreamSource(stream);
      const gainNode = ctx.createGain();

      // Đặt gain (1.0 = 100%, 2.0 = 200%)
      gainNode.gain.setValueAtTime(initialVolume, ctx.currentTime);

      // Kết nối source -> gainNode -> loa máy tính
      source.connect(gainNode);
      gainNode.connect(ctx.destination);

      this.streamNodes.set(id, {
        source,
        gainNode,
        isMuted: false,
        volume: initialVolume,
        stream
      });
    } catch (err) {
      console.warn(`[AudioController] Lỗi gắn stream audio ${id}:`, err);
    }
  }

  /**
   * Cập nhật âm lượng (0% -> 200%)
   * @param {string} id
   * @param {number} volume Giá trị 0.0 -> 2.0
   */
  setVolume(id, volume) {
    const entry = this.streamNodes.get(id);
    if (!entry) return;

    entry.volume = Math.max(0, Math.min(2.0, volume));
    if (!entry.isMuted && this.audioCtx) {
      entry.gainNode.gain.setValueAtTime(entry.volume, this.audioCtx.currentTime);
    }
  }

  /**
   * Bật / tắt tiếng (Mute toggle)
   * @param {string} id
   * @param {boolean} muted
   */
  setMuted(id, muted) {
    const entry = this.streamNodes.get(id);
    if (!entry) return;

    entry.isMuted = muted;
    if (this.audioCtx) {
      const targetGain = muted ? 0 : entry.volume;
      entry.gainNode.gain.setValueAtTime(targetGain, this.audioCtx.currentTime);
    }
  }

  /**
   * Ngắt kết nối và giải phóng tài nguyên
   * @param {string} id
   */
  detachStream(id) {
    const entry = this.streamNodes.get(id);
    if (entry) {
      try {
        entry.source.disconnect();
        entry.gainNode.disconnect();
      } catch (e) {
        // ignore
      }
      this.streamNodes.delete(id);
    }
  }

  /**
   * Dọn dẹp toàn bộ
   */
  cleanup() {
    for (const id of this.streamNodes.keys()) {
      this.detachStream(id);
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}

export const audioController = new StreamAudioController();
