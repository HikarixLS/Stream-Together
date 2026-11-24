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
 * Tự động kiểm tra encoderImplementation / decoderImplementation để phát hiện rơi về CPU
 * @param {RTCPeerConnection} pc
 * @returns {Promise<string>} Tên codec viết hoa (ví dụ 'H264', 'VP9', 'AV1', 'AV1 (CPU)') hoặc '' nếu chưa có
 */
export async function getActiveVideoCodec(pc) {
  if (!pc || typeof pc.getStats !== 'function') return '';
  try {
    const stats = await pc.getStats();
    let targetReport = null;

    // 1. Kiểm tra outbound-rtp (dành cho Streamer) có lưu lượng phát thực tế
    for (const report of stats.values()) {
      if (
        report.type === 'outbound-rtp' &&
        (report.kind === 'video' || report.mediaType === 'video') &&
        report.codecId &&
        (report.bytesSent > 0 || report.framesEncoded > 0)
      ) {
        targetReport = report;
        break;
      }
    }

    // 2. Kiểm tra inbound-rtp (dành cho Viewer) có lưu lượng nhận thực tế
    if (!targetReport) {
      for (const report of stats.values()) {
        if (
          report.type === 'inbound-rtp' &&
          (report.kind === 'video' || report.mediaType === 'video') &&
          report.codecId &&
          (report.bytesReceived > 0 || report.framesDecoded > 0)
        ) {
          targetReport = report;
          break;
        }
      }
    }

    // 3. Fallback: duyệt report rtp video bất kỳ có codecId
    if (!targetReport) {
      for (const report of stats.values()) {
        if (
          (report.type === 'outbound-rtp' || report.type === 'inbound-rtp') &&
          (report.kind === 'video' || report.mediaType === 'video') &&
          report.codecId
        ) {
          targetReport = report;
          break;
        }
      }
    }

    if (targetReport && targetReport.codecId && stats.has(targetReport.codecId)) {
      const codecReport = stats.get(targetReport.codecId);
      if (codecReport && codecReport.mimeType) {
        // mimeType dạng "video/H264", "video/VP9", "video/AV1", "video/VP8"
        const parts = codecReport.mimeType.split('/');
        const codecName = (parts[1] || parts[0]).toUpperCase();

        // Kiểm tra xem codec có đang chạy bằng CPU phần mềm không
        const impl = (targetReport.encoderImplementation || targetReport.decoderImplementation || '').toLowerCase();
        const isCpu = impl.includes('libaom') || impl.includes('libvpx') || impl.includes('openh264') || impl.includes('dav1d') || impl.includes('software');

        if (isCpu) {
          return `${codecName} (CPU)`;
        }
        return codecName;
      }
    }

    // 4. Fallback duyệt trực tiếp codec report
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
 * Đọc thời gian trễ mạng (Round Trip Time) theo mili-giây từ RTCPeerConnection stats
 * @param {RTCPeerConnection} pc
 * @returns {Promise<number|null>} số ms hoặc null nếu chưa có
 */
export async function getActiveLatencyMs(pc) {
  if (!pc || typeof pc.getStats !== 'function') return null;
  try {
    const stats = await pc.getStats();
    for (const report of stats.values()) {
      if (
        report.type === 'candidate-pair' &&
        (report.state === 'succeeded' || report.nominated === true)
      ) {
        if (typeof report.currentRoundTripTime === 'number') {
          return Math.round(report.currentRoundTripTime * 1000);
        }
      }
    }
  } catch (e) {
    console.debug('[WebRTC] getActiveLatencyMs error:', e);
  }
  return null;
}

/**
 * Nhận diện chính xác tuyến kết nối thực tế từ RTCPeerConnection stats
 * Phân loại cả 3 trạng thái: Cloudflare TURN, IPv6 P2P, IPv4 P2P
 * @param {RTCPeerConnection} pc
 * @returns {Promise<{ mode: 'turn' | 'ipv6' | 'ipv4', label: string, protocol: string } | null>}
 */
export async function getActiveConnectionMode(pc) {
  if (!pc || typeof pc.getStats !== 'function') return null;
  try {
    const stats = await pc.getStats();

    // 1. Tìm candidate-pair được chọn qua transport report hoặc duyệt trực tiếp
    let activePair = null;
    let selectedPairId = null;

    for (const report of stats.values()) {
      if (report.type === 'transport' && report.selectedCandidatePairId) {
        selectedPairId = report.selectedCandidatePairId;
        break;
      }
    }

    if (selectedPairId && stats.has(selectedPairId)) {
      activePair = stats.get(selectedPairId);
    }

    if (!activePair) {
      for (const report of stats.values()) {
        if (
          report.type === 'candidate-pair' &&
          (report.state === 'succeeded' || report.nominated === true || report.selected === true) &&
          (report.bytesSent > 0 || report.bytesReceived > 0 || report.currentRoundTripTime !== undefined)
        ) {
          activePair = report;
          break;
        }
      }
    }

    // Fallback: candidate-pair bất kỳ có state === 'succeeded'
    if (!activePair) {
      for (const report of stats.values()) {
        if (report.type === 'candidate-pair' && report.state === 'succeeded') {
          activePair = report;
          break;
        }
      }
    }

    if (!activePair || !activePair.localCandidateId || !activePair.remoteCandidateId) {
      return null;
    }

    const local = stats.get(activePair.localCandidateId);
    const remote = stats.get(activePair.remoteCandidateId);

    const localType = (local?.candidateType || '').toLowerCase();
    const remoteType = (remote?.candidateType || '').toLowerCase();
    const localIp = (local?.address || local?.ip || '').toLowerCase();
    const remoteIp = (remote?.address || remote?.ip || '').toLowerCase();
    const protocol = (local?.protocol || activePair?.protocol || 'udp').toLowerCase();
    const relayProtocol = (local?.relayProtocol || local?.protocol || 'udp').toLowerCase();

    // Trạng thái 1 – Cloudflare TURN (nếu local hoặc remote là relay)
    if (localType === 'relay' || remoteType === 'relay') {
      return {
        mode: 'turn',
        label: 'Cloudflare TURN',
        protocol: relayProtocol || protocol
      };
    }

    // Trạng thái 2 – IPv6 P2P (direct host / srflx / prflx với địa chỉ chứa ':')
    if (localIp.includes(':') || remoteIp.includes(':')) {
      return {
        mode: 'ipv6',
        label: 'IPv6 P2P',
        protocol
      };
    }

    // Trạng thái 3 – IPv4 P2P (direct host / srflx / prflx qua IPv4)
    if (localIp || remoteIp || localType === 'host' || localType === 'srflx' || localType === 'prflx') {
      return {
        mode: 'ipv4',
        label: 'IPv4 P2P',
        protocol
      };
    }

    return null;
  } catch (err) {
    console.debug('[WebRTC] getActiveConnectionMode error:', err);
    return null;
  }
}

// Cache kiểm tra hỗ trợ phần cứng AV1 encoder (RTX 40/50 Series)
let cachedHasHardwareAV1 = null;
// Cache kiểm tra hỗ trợ phần cứng AV1 decoder (RTX 30/40/50 Series, Intel Arc, etc.)
let cachedHasHardwareAV1Decode = null;

/**
 * Kiểm tra xem máy có nhân cứng mã hóa AV1 (RTX 40/50 Series) qua navigator.mediaCapabilities
 * Không truyền scalabilityMode để tránh lỗi Chrome báo sai powerEfficient: false trên RTX 40 Series
 * @returns {Promise<boolean>}
 */
export async function checkHardwareAV1Encoding() {
  if (cachedHasHardwareAV1 !== null) return cachedHasHardwareAV1;

  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaCapabilities ||
    typeof navigator.mediaCapabilities.encodingInfo !== 'function'
  ) {
    cachedHasHardwareAV1 = false;
    return false;
  }

  try {
    const av1Check = await navigator.mediaCapabilities.encodingInfo({
      type: 'webrtc',
      video: {
        contentType: 'video/AV1',
        width: 1920,
        height: 1080,
        bitrate: 6000000,
        framerate: 60,
      },
    });
    cachedHasHardwareAV1 = Boolean(av1Check.supported && av1Check.powerEfficient);
  } catch (e) {
    try {
      const fallbackCheck = await navigator.mediaCapabilities.encodingInfo({
        type: 'webrtc',
        video: {
          contentType: 'video/AV1; codecs="av01.0.08M.10"',
          width: 1920,
          height: 1080,
          bitrate: 6000000,
          framerate: 60,
        },
      });
      cachedHasHardwareAV1 = Boolean(fallbackCheck.supported && fallbackCheck.powerEfficient);
    } catch {
      cachedHasHardwareAV1 = false;
    }
  }

  console.info(`[WebRTC] Hardware AV1 Encoder (RTX 40/50 Series): ${cachedHasHardwareAV1 ? 'Có (GPU NVENC)' : 'Không (CPU / GTX 16 / RTX 20/30)'}`);
  return cachedHasHardwareAV1;
}

/**
 * Kiểm tra xem máy có nhân cứng giải mã AV1 (GPU NVDEC) cho video 2K/4K 60fps hay không
 * Nếu máy không có nhân cứng (như NVIDIA GTX 16 Series, RTX 20 Series), giải mã phần mềm (dav1d)
 * sẽ chiếm 100% CPU và tụt khung hình xuống 1 FPS!
 * @returns {Promise<boolean>}
 */
export async function checkHardwareAV1Decoding() {
  if (cachedHasHardwareAV1Decode !== null) return cachedHasHardwareAV1Decode;

  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaCapabilities ||
    typeof navigator.mediaCapabilities.decodingInfo !== 'function'
  ) {
    cachedHasHardwareAV1Decode = false;
    return false;
  }

  try {
    const av1DecodeCheck = await navigator.mediaCapabilities.decodingInfo({
      type: 'webrtc',
      video: {
        contentType: 'video/AV1',
        width: 2560,
        height: 1440,
        bitrate: 16000000,
        framerate: 60,
      },
    });
    cachedHasHardwareAV1Decode = Boolean(av1DecodeCheck.supported && av1DecodeCheck.powerEfficient);
  } catch (e) {
    try {
      const fallbackDecodeCheck = await navigator.mediaCapabilities.decodingInfo({
        type: 'webrtc',
        video: {
          contentType: 'video/AV1; codecs="av01.0.08M.10"',
          width: 2560,
          height: 1440,
          bitrate: 16000000,
          framerate: 60,
        },
      });
      cachedHasHardwareAV1Decode = Boolean(fallbackDecodeCheck.supported && fallbackDecodeCheck.powerEfficient);
    } catch {
      cachedHasHardwareAV1Decode = false;
    }
  }

  console.info(`[WebRTC] Hardware AV1 Decoder (NVDEC): ${cachedHasHardwareAV1Decode ? 'Có (GPU NVDEC)' : 'Không (CPU dav1d - hạ AV1 xuống để chống tụt 1 FPS)'}`);
  return cachedHasHardwareAV1Decode;
}

/**
 * Đặt thứ tự ưu tiên Codec cho RTCPeerConnection phân tách rõ giữa Sender và Receiver:
 * - Phía Người phát (isSender === true):
 *   + RTX 40/50 Series (hasHardwareAV1 === true): AV1 -> VP9 -> H264 -> VP8
 *   + GTX 16 / RTX 20 / RTX 30 Series (hasHardwareAV1 === false): VP9 -> H264 -> VP8 -> AV1 (đẩy AV1 phần mềm xuống cuối)
 * - Phía Người xem (isSender === false):
 *   + Nếu máy Viewer có nhân cứng giải mã AV1 (RTX 30/40/50 Series): AV1 -> VP9 -> H264 -> VP8
 *   + Nếu máy Viewer KHÔNG có nhân cứng giải mã AV1 (GTX 16 Series): VP9 -> H264 -> VP8 -> AV1
 *     (Tránh ép Viewer dùng dav1d CPU ăn 100% làm tụt xuống 1 FPS, tận dụng NVDEC giải mã VP9/H264 60fps mượt mà)
 * @param {RTCPeerConnection} pc
 * @param {boolean} isSender
 */
export async function applyVideoCodecPreferences(pc, isSender = false) {
  if (!pc) return;

  try {
    let codecs = null;
    if (typeof RTCRtpReceiver.getCapabilities === 'function') {
      codecs = RTCRtpReceiver.getCapabilities('video')?.codecs;
    }
    if (!codecs && typeof RTCRtpSender.getCapabilities === 'function') {
      codecs = RTCRtpSender.getCapabilities('video')?.codecs;
    }
    if (!codecs || codecs.length === 0) return;

    let primaryOrder = ['video/av1', 'video/vp9', 'video/h264', 'video/vp8'];

    if (isSender) {
      const hasHardwareAV1 = await checkHardwareAV1Encoding();
      if (hasHardwareAV1) {
        primaryOrder = ['video/av1', 'video/vp9', 'video/h264', 'video/vp8'];
      } else {
        primaryOrder = ['video/vp9', 'video/h264', 'video/vp8', 'video/av1'];
      }
    } else {
      // Phía Người xem (Viewer): Kiểm tra khả năng giải mã phần cứng AV1
      const hasHardwareAV1Decode = await checkHardwareAV1Decoding();
      if (hasHardwareAV1Decode) {
        primaryOrder = ['video/av1', 'video/vp9', 'video/h264', 'video/vp8'];
      } else {
        // GTX 16 Series / card không có AV1 decode: ưu tiên VP9 và H264 chạy bằng NVDEC
        primaryOrder = ['video/vp9', 'video/h264', 'video/vp8', 'video/av1'];
      }
    }

    // Sắp xếp các codec theo thứ tự primaryOrder, giữ lại đầy đủ video/rtx, video/red, video/ulpfec
    const sortedCodecs = [];
    for (const mime of primaryOrder) {
      const matching = codecs.filter(c => c.mimeType.toLowerCase() === mime.toLowerCase());
      sortedCodecs.push(...matching);
    }
    const otherCodecs = codecs.filter(
      c => !primaryOrder.some(mime => mime.toLowerCase() === c.mimeType.toLowerCase())
    );
    sortedCodecs.push(...otherCodecs);

    const transceivers = pc.getTransceivers ? pc.getTransceivers() : [];
    for (const tr of transceivers) {
      const isVideo =
        (tr.receiver && tr.receiver.track && tr.receiver.track.kind === 'video') ||
        (tr.sender && tr.sender.track && tr.sender.track.kind === 'video');

      if (isVideo && typeof tr.setCodecPreferences === 'function') {
        try {
          tr.setCodecPreferences(sortedCodecs);
        } catch (e) {
          console.debug('[WebRTC] setCodecPreferences failed on transceiver:', e);
        }
      }
    }
  } catch (err) {
    console.warn('[WebRTC] Lỗi applyVideoCodecPreferences:', err);
  }
}

// Alias tương thích ngược
export const applyCodecPreferences = applyVideoCodecPreferences;

/**
 * Trích xuất mục tiêu độ phân giải, bitrate và cờ upscale của preset (4K, 2K, 1080p, 720p)
 * @param {object|string} presetOrKey
 * @returns {{ isUpscale: boolean, targetWidth: number, targetHeight: number, bitrate: number, fps: number, name: string }}
 */
export function getPresetTarget(presetOrKey) {
  if (!presetOrKey) {
    return { isUpscale: false, targetWidth: 1920, targetHeight: 1080, bitrate: 6000000, fps: 60, name: '1080p' };
  }
  const key = typeof presetOrKey === 'string'
    ? presetOrKey.toLowerCase()
    : (presetOrKey.id || presetOrKey.key || '').toLowerCase();

  if (key === '4k' || key.includes('4k')) {
    return { isUpscale: true, targetWidth: 3840, targetHeight: 2160, bitrate: 28000000, fps: 60, name: '4K' };
  }
  if (key === '2k' || key === 'ultra' || key.includes('2k') || key.includes('ultra')) {
    return { isUpscale: true, targetWidth: 2560, targetHeight: 1440, bitrate: 16000000, fps: 60, name: '2K' };
  }
  const preset = QUALITY_PRESETS[key] || QUALITY_PRESETS['1080p'] || QUALITY_PRESETS.high;
  return {
    isUpscale: false,
    targetWidth: preset?.width || 1920,
    targetHeight: preset?.height || 1080,
    bitrate: preset?.bitrate || preset?.maxBitrate || 6000000,
    fps: preset?.fps || 60,
    name: preset?.name || '1080p'
  };
}

/**
 * Tiện ích kiểm tra xem preset có phải là mức GPU Upscale (2K hoặc 4K) hay không
 * @param {object|string} presetOrKey
 * @returns {boolean}
 */
export function isUltraPreset(presetOrKey) {
  return getPresetTarget(presetOrKey).isUpscale;
}

/**
 * Bộ phóng đại GPU Upscaler sử dụng WebGL2 và Web Worker
 * - Tự động phóng đại nguồn video lên chuẩn 2K (2560px) hoặc 4K (3840px)
 * - Sử dụng Fragment Shader làm sắc nét Unsharp Mask khử nhòe màu YUV 4:2:0
 * - Web Worker phát nhịp 60fps chống bóp 1 FPS khi streamer chuyển sang cửa sổ game/phim khác
 */
export class GpuUpscaler {
  constructor() {
    this.canvas = null;
    this.gl = null;
    this.video = null;
    this.worker = null;
    this.workerUrl = null;
    this.upscaledStream = null;
    this.upscaledTrack = null;
    this.program = null;
    this.texture = null;
    this.targetWidth = 2560;
    this.targetHeight = 1440;
    this.isRunning = false;
  }

  async start(rawTrack, rawStream, requestedTargetWidth = 2560) {
    this.stop();

    if (!rawTrack || !rawStream) return null;

    // 1. Gắn rawStream vào một thẻ <video> ẩn trong DOM để Chrome không tạm dừng giải mã luồng màn hình gốc
    const hiddenVideo = document.createElement('video');
    hiddenVideo.muted = true;
    hiddenVideo.playsInline = true;
    hiddenVideo.autoplay = true;
    hiddenVideo.style.position = 'fixed';
    hiddenVideo.style.left = '-9999px';
    hiddenVideo.style.top = '0';
    hiddenVideo.style.width = '1px';
    hiddenVideo.style.height = '1px';
    hiddenVideo.style.opacity = '0';
    hiddenVideo.style.pointerEvents = 'none';
    if (typeof document !== 'undefined' && document.body) {
      document.body.appendChild(hiddenVideo);
    }
    hiddenVideo.srcObject = rawStream;

    await new Promise((resolve) => {
      if (hiddenVideo.videoWidth > 0 && hiddenVideo.videoHeight > 0) {
        resolve();
      } else {
        const onLoaded = () => {
          hiddenVideo.removeEventListener('loadedmetadata', onLoaded);
          resolve();
        };
        hiddenVideo.addEventListener('loadedmetadata', onLoaded);
        setTimeout(resolve, 800);
      }
    });

    try {
      await hiddenVideo.play();
    } catch (e) {}

    let rawWidth = hiddenVideo.videoWidth;
    let rawHeight = hiddenVideo.videoHeight;

    if (!rawWidth || !rawHeight) {
      const settings = typeof rawTrack.getSettings === 'function' ? rawTrack.getSettings() : {};
      rawWidth = settings.width || 1920;
      rawHeight = settings.height || 1080;
    }

    console.info(`[GPU Upscaler] Kích thước màn hình nguồn thực tế: ${rawWidth}×${rawHeight} (Đích yêu cầu: ${requestedTargetWidth}px)`);

    // Nếu màn hình gốc đã >= requestedTargetWidth: không cần upscale
    if (rawWidth >= requestedTargetWidth) {
      console.info(`[GPU Upscaler] Màn hình gốc (${rawWidth}px) đã >= mục tiêu (${requestedTargetWidth}px), sử dụng luồng gốc.`);
      try {
        hiddenVideo.pause();
        hiddenVideo.srcObject = null;
        hiddenVideo.remove();
      } catch {}
      return null;
    }

    // 2. Tính độ phân giải đầu ra chẵn pixel chuẩn theo targetWidth
    const targetWidth = requestedTargetWidth;
    const targetHeight = Math.round((rawHeight * (targetWidth / rawWidth)) / 2) * 2;
    this.targetWidth = targetWidth;
    this.targetHeight = targetHeight;

    console.info(`[GPU Upscaler] Bật bộ phóng đại GPU WebGL2: ${rawWidth}×${rawHeight} -> ${this.targetWidth}×${this.targetHeight} 60fps`);

    this.canvas = document.createElement('canvas');
    this.canvas.width = this.targetWidth;
    this.canvas.height = this.targetHeight;
    this.gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
    });

    if (!this.gl) {
      console.warn('[GPU Upscaler] WebGL2 không khả dụng, sử dụng luồng gốc.');
      try {
        hiddenVideo.pause();
        hiddenVideo.srcObject = null;
        hiddenVideo.remove();
      } catch {}
      return null;
    }

    const gl = this.gl;

    const vsSource = `#version 300 es
in vec2 a_position;
in vec2 a_texCoord;
out vec2 v_texCoord;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
  v_texCoord = a_texCoord;
}`;

    const fsSource = `#version 300 es
precision highp float;
in vec2 v_texCoord;
out vec4 fragColor;
uniform sampler2D u_image;
uniform vec2 u_step;

void main() {
  vec4 center = texture(u_image, v_texCoord);
  vec4 up = texture(u_image, v_texCoord + vec2(0.0, -u_step.y));
  vec4 down = texture(u_image, v_texCoord + vec2(0.0, u_step.y));
  vec4 left = texture(u_image, v_texCoord + vec2(-u_step.x, 0.0));
  vec4 right = texture(u_image, v_texCoord + vec2(u_step.x, 0.0));

  vec4 blur = (up + down + left + right) * 0.25;
  vec4 sharpened = center + (center - blur) * 0.40;
  fragColor = clamp(sharpened, 0.0, 1.0);
}`;

    const createShader = (type, source) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      return shader;
    };

    const vs = createShader(gl.VERTEX_SHADER, vsSource);
    const fs = createShader(gl.FRAGMENT_SHADER, fsSource);
    this.program = gl.createProgram();
    gl.attachShader(this.program, vs);
    gl.attachShader(this.program, fs);
    gl.linkProgram(this.program);
    gl.useProgram(this.program);

    const positionBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1,
       1, -1,
      -1,  1,
       1,  1,
    ]), gl.STATIC_DRAW);

    const posAttr = gl.getAttribLocation(this.program, 'a_position');
    gl.enableVertexAttribArray(posAttr);
    gl.vertexAttribPointer(posAttr, 2, gl.FLOAT, false, 0, 0);

    const texCoordBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, texCoordBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      0, 1,
      1, 1,
      0, 0,
      1, 0,
    ]), gl.STATIC_DRAW);

    const texAttr = gl.getAttribLocation(this.program, 'a_texCoord');
    gl.enableVertexAttribArray(texAttr);
    gl.vertexAttribPointer(texAttr, 2, gl.FLOAT, false, 0, 0);

    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    const stepLoc = gl.getUniformLocation(this.program, 'u_step');
    gl.uniform2f(stepLoc, 1.0 / this.targetWidth, 1.0 / this.targetHeight);

    this.video = hiddenVideo;

    // Web Worker phát nhịp 60 FPS
    const workerBlob = new Blob([
      `let timer = null;
      self.onmessage = function(e) {
        if (e.data === 'start') {
          if (!timer) timer = setInterval(() => self.postMessage('tick'), 16.66);
        } else if (e.data === 'stop') {
          if (timer) { clearInterval(timer); timer = null; }
        }
      };`
    ], { type: 'application/javascript' });
    this.workerUrl = URL.createObjectURL(workerBlob);
    this.worker = new Worker(this.workerUrl);

    const renderFrame = () => {
      if (!this.isRunning || !this.video || this.video.readyState < 2 || !this.gl) return;
      try {
        gl.viewport(0, 0, this.targetWidth, this.targetHeight);
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } catch (err) {}
    };

    this.isRunning = true;
    renderFrame();
    this.worker.onmessage = renderFrame;
    this.worker.postMessage('start');

    this.upscaledStream = this.canvas.captureStream(60);
    this.upscaledTrack = this.upscaledStream.getVideoTracks()[0];
    if (this.upscaledTrack) {
      this.upscaledTrack.contentHint = rawTrack.contentHint || 'detail';
    }

    return this.upscaledTrack;
  }

  stop() {
    this.isRunning = false;
    if (this.worker) {
      try {
        this.worker.postMessage('stop');
        this.worker.terminate();
      } catch {}
      this.worker = null;
    }
    if (this.workerUrl) {
      try { URL.revokeObjectURL(this.workerUrl); } catch {}
      this.workerUrl = null;
    }
    if (this.upscaledTrack) {
      try { this.upscaledTrack.stop(); } catch {}
      this.upscaledTrack = null;
    }
    this.upscaledStream = null;
    if (this.video) {
      try {
        this.video.pause();
        this.video.srcObject = null;
        this.video.remove();
      } catch {}
      this.video = null;
    }
    if (this.gl) {
      try {
        this.gl.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {}
      this.gl = null;
    }
    this.canvas = null;
  }
}

/**
 * Chuẩn hóa hàm áp dụng Encoding Preset cho RTCRtpSender bằng API chuẩn W3C (Không sửa SDP).
 * Tính scaleResolutionDownBy dựa trên kích thước thật của track so với target width,
 * giữ degradationPreference = 'maintain-resolution',
 * điều phối bitrate mượt mà (ramp-up) và áp dụng giới hạn khi qua Cloudflare TURN.
 * @param {RTCPeerConnection} pc
 * @param {object|string} presetOrKey
 * @param {string} hintKey
 */
export async function applyEncodingPreset(pc, presetOrKey = '1080p', hintKey = 'detail') {
  if (!pc || typeof pc.getSenders !== 'function') return;
  try {
    const senders = pc.getSenders();
    const sender = senders.find(s => s.track && s.track.kind === 'video');
    if (!sender || !sender.track) return;

    const target = getPresetTarget(presetOrKey);
    const isUpscale = target.isUpscale;
    const targetWidth = target.targetWidth;
    const targetFps = target.fps;
    let presetBitrate = target.bitrate;

    // Giới hạn bitrate nếu đang đi qua Cloudflare TURN để tránh quá tải relay và tiết kiệm chi phí
    const connMode = await getActiveConnectionMode(pc);
    if (connMode && connMode.mode === 'turn') {
      if (targetWidth >= 3840) {
        presetBitrate = Math.min(presetBitrate, 16000000); // 16 Mbps max qua TURN cho 4K
      } else if (targetWidth >= 2560) {
        presetBitrate = Math.min(presetBitrate, 12000000); // 12 Mbps max qua TURN cho 2K
      }
    }

    const settings = typeof sender.track.getSettings === 'function' ? sender.track.getSettings() : {};
    const actualWidth = settings.width || targetWidth;

    // Tính scaleDown:
    // - Mức 2K/4K: scaleDown = 1 (tuyệt đối không chia đôi hoặc thu nhỏ)
    // - Các mức còn lại: actualWidth > targetWidth ? actualWidth / targetWidth : 1
    let scaleDown = 1;
    if (isUpscale) {
      scaleDown = 1;
    } else if (actualWidth > targetWidth) {
      scaleDown = Number((actualWidth / targetWidth).toFixed(2));
      if (scaleDown < 1.05) scaleDown = 1;
    }

    const params = sender.getParameters ? sender.getParameters() : null;
    if (!params) return;

    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }

    params.degradationPreference = hintKey === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
    params.encodings[0].scaleResolutionDownBy = scaleDown;
    params.encodings[0].maxFramerate = targetFps;

    // Smooth bitrate ramp-up: nếu là mức chất lượng cao (> 10 Mbps), khởi đầu tại 8 Mbps trong 1.5s
    // để socket UDP không bị nghẽn làm rớt kết nối tạm thời
    if (presetBitrate > 10000000) {
      params.encodings[0].maxBitrate = 8000000;
      try {
        await sender.setParameters(params);
        console.info(`[WebRTC] Bitrate khởi đầu (ramp-up): 8.0 Mbps cho ${target.name} | scaleDown: ${scaleDown}`);
      } catch (e) {}

      setTimeout(async () => {
        try {
          if (!pc || pc.signalingState === 'closed') return;
          const curSenders = pc.getSenders();
          const curSender = curSenders.find(s => s.track && s.track.kind === 'video');
          if (!curSender) return;
          const curParams = curSender.getParameters();
          if (curParams && curParams.encodings && curParams.encodings.length > 0) {
            curParams.encodings[0].maxBitrate = presetBitrate;
            await curSender.setParameters(curParams);
            console.info(`[WebRTC] Bitrate ramp-up hoàn tất: ${(presetBitrate / 1e6).toFixed(1)} Mbps cho ${target.name}`);
          }
        } catch (e) {}
      }, 1500);
    } else {
      params.encodings[0].maxBitrate = presetBitrate;
      try {
        await sender.setParameters(params);
        console.info(`[WebRTC] applyEncodingPreset: ${target.name} | scaleDown: ${scaleDown} (${actualWidth}px -> target ${targetWidth}px) | FPS: ${targetFps} | Bitrate: ${(presetBitrate / 1e6).toFixed(1)} Mbps`);
      } catch (setParamErr) {
        console.debug('[WebRTC] sender.setParameters tạm thời chưa áp dụng (có thể đang đàm phán):', setParamErr);
      }
    }
  } catch (err) {
    console.warn('[WebRTC] Lỗi applyEncodingPreset:', err);
  }
}

// Giữ hàm tương thích ngược
export const applySenderQualitySettings = (pc, videoTrack, presetKey, hintKey) => applyEncodingPreset(pc, presetKey, hintKey);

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
    this.rawStream = null;
    this.rawVideoTrack = null;
    this.activeVideoTrack = null;
    this.gpuUpscaler = new GpuUpscaler();
    this.currentPresetKey = '1080p';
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
   * Lấy một RTCPeerConnection bất kỳ đang hoạt động
   */
  getAnyPeerConnection() {
    for (const peerEntry of this.peers.values()) {
      if (peerEntry.pc) return peerEntry.pc;
    }
    return null;
  }

  /**
   * Lấy RTCPeerConnection của một peer bất kỳ đang có trạng thái 'connected'
   * Dùng cho Streamer đọc codec và latency RTT gửi đi
   */
  getConnectedPeerConnection() {
    for (const peerEntry of this.peers.values()) {
      if (
        peerEntry.pc &&
        (peerEntry.pc.connectionState === 'connected' ||
          peerEntry.pc.iceConnectionState === 'connected')
      ) {
        return peerEntry.pc;
      }
    }
    return this.getAnyPeerConnection();
  }

  /**
   * Lấy danh sách toàn bộ các peer kết nối trong phòng kèm trạng thái
   */
  getAllPeerConnections() {
    const list = [];
    for (const [uid, peerEntry] of this.peers.entries()) {
      if (peerEntry.pc) {
        const isConnected =
          peerEntry.pc.connectionState === 'connected' ||
          peerEntry.pc.iceConnectionState === 'connected';
        list.push({ uid, pc: peerEntry.pc, isConnected });
      }
    }
    return list;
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
      iceTransportPolicy: 'all',
      iceCandidatePoolSize: 6,
      bundlePolicy: 'max-bundle'
    });

    const peerEntry = {
      otherUid,
      pairId,
      isPolite,
      pc,
      makingOffer: false,
      ignoreOffer: false,
      pendingNegotiation: false,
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
      applyVideoCodecPreferences(pc, true);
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
      await this._negotiatePeer(peerEntry);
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

    // 5. Theo dõi trạng thái kết nối & Signaling State
    const notifyState = () => {
      const state = pc.connectionState !== 'new' ? pc.connectionState : pc.iceConnectionState;
      console.info(`[WebRTC] Trạng thái kết nối với ${otherUid}: ${state} (ICE: ${pc.iceConnectionState})`);
      if (this.onConnectionStateChange) {
        this.onConnectionStateChange(otherUid, state);
      }
      if (state === 'connected') {
        const isSender = Boolean(this.isScreenSharing && this.localStream);
        applyVideoCodecPreferences(pc, isSender);
      }
    };

    pc.onconnectionstatechange = notifyState;
    pc.oniceconnectionstatechange = notifyState;

    // Khi signalingState chuyển sang 'stable', áp dụng ngay encoding preset và xả pendingNegotiation nếu có
    pc.onsignalingstatechange = async () => {
      console.info(`[WebRTC] signalingState với ${otherUid}: ${pc.signalingState}`);
      if (pc.signalingState === 'stable') {
        const isSender = Boolean(this.isScreenSharing && this.localStream);
        if (isSender) {
          await applyEncodingPreset(pc, this.currentPresetKey, this.currentHintKey);
        }
        if (peerEntry.pendingNegotiation && !peerEntry.makingOffer) {
          setTimeout(() => {
            if (peerEntry.pendingNegotiation && pc.signalingState === 'stable' && !peerEntry.makingOffer) {
              this._negotiatePeer(peerEntry);
            }
          }, 60);
        }
      }
    };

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
          if (offerCollision && peerEntry.isPolite) {
            console.info(`[WebRTC] Glare: Polite peer ${this.myUid} rollback để nhận Offer từ ${otherUid}`);
            if (this.isScreenSharing && this.localStream) {
              peerEntry.pendingNegotiation = true;
            }
            await Promise.all([
              pc.setLocalDescription({ type: 'rollback' }),
              pc.setRemoteDescription(new RTCSessionDescription({ type: offerData.type, sdp: offerData.sdp }))
            ]);
          } else {
            await pc.setRemoteDescription(new RTCSessionDescription({ type: offerData.type, sdp: offerData.sdp }));
          }

          await this._drainCandidateQueue(peerEntry);

          // Bắt buộc: Phía nhận (Callee) ngay sau pc.setRemoteDescription(offer) và TRƯỚC khi gọi pc.createAnswer()
          // đảm bảo transceiver vừa được tạo từ SDP Offer của đối phương được cập nhật ngay thứ tự ưu tiên
          const isSender = Boolean(this.isScreenSharing && this.localStream);
          await applyVideoCodecPreferences(pc, isSender);

          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);

          await sendAnswer(this.roomId, pairId, pc.localDescription, this.myUid);
          console.info(`[WebRTC] Đã gửi Answer tới ${otherUid} | isSender: ${isSender}`);

          if (isSender) {
            // Nếu Offer nhận vào chưa có m=video (chỉ có DataChannel), Streamer phải gửi Offer mới để đàm phán luồng video
            const hasVideoTransceiverInOffer = pc.getTransceivers().some(
              t => t.sender && t.sender.track && t.sender.track.kind === 'video' && (t.currentDirection === 'sendonly' || t.currentDirection === 'sendrecv' || t.direction === 'sendrecv' || t.direction === 'sendonly')
            );
            if (!hasVideoTransceiverInOffer || !pc.localDescription?.sdp?.includes('m=video')) {
              peerEntry.pendingNegotiation = true;
            }
            await applyEncodingPreset(pc, this.currentPresetKey, this.currentHintKey);
          }

          // Cập nhật ngay stream nếu có track đang live
          const activeTracks = pc.getReceivers().map(r => r.track).filter(t => t && t.readyState === 'live');
          if (activeTracks.length > 0 && this.onRemoteStreamAdded) {
            const currentStream = peerEntry.remoteStream || new MediaStream(activeTracks);
            this.onRemoteStreamAdded(otherUid, currentStream);
          }

          if (peerEntry.pendingNegotiation && pc.signalingState === 'stable' && !peerEntry.makingOffer) {
            setTimeout(() => {
              if (peerEntry.pendingNegotiation && pc.signalingState === 'stable' && !peerEntry.makingOffer) {
                this._negotiatePeer(peerEntry);
              }
            }, 80);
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

            const isSender = Boolean(this.isScreenSharing && this.localStream);
            if (isSender) {
              await applyEncodingPreset(pc, this.currentPresetKey, this.currentHintKey);
            }

            const activeTracks = pc.getReceivers().map(r => r.track).filter(t => t && t.readyState === 'live');
            if (activeTracks.length > 0 && this.onRemoteStreamAdded) {
              const currentStream = peerEntry.remoteStream || new MediaStream(activeTracks);
              this.onRemoteStreamAdded(otherUid, currentStream);
            }

            if (peerEntry.pendingNegotiation && pc.signalingState === 'stable' && !peerEntry.makingOffer) {
              setTimeout(() => {
                if (peerEntry.pendingNegotiation && pc.signalingState === 'stable' && !peerEntry.makingOffer) {
                  this._negotiatePeer(peerEntry);
                }
              }, 80);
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
   * Thực hiện đàm phán Offer an toàn theo chuẩn Perfect Negotiation:
   * - Nếu kết nối đang bận (signalingState !== 'stable' hoặc makingOffer === true), đánh dấu pendingNegotiation = true
   *   để tự động gửi lại Offer ngay khi trở về trạng thái stable (tránh rơi mất track 2K/4K khi xảy ra Glare).
   */
  async _negotiatePeer(peerEntry) {
    if (!peerEntry || !peerEntry.pc) return;
    const { pc, otherUid, pairId } = peerEntry;
    if (pc.signalingState === 'closed') return;

    if (peerEntry.makingOffer || pc.signalingState !== 'stable') {
      peerEntry.pendingNegotiation = true;
      console.info(`[WebRTC] Trì hoãn Offer cho ${otherUid} (state: ${pc.signalingState}, makingOffer: ${peerEntry.makingOffer}) -> đánh dấu pendingNegotiation`);
      return;
    }

    try {
      peerEntry.makingOffer = true;
      peerEntry.pendingNegotiation = false;

      const isSender = Boolean(this.isScreenSharing && this.localStream);
      await applyVideoCodecPreferences(pc, isSender);

      // Kiểm tra lại trạng thái sau khi await async codec preferences
      if (pc.signalingState !== 'stable') {
        peerEntry.pendingNegotiation = true;
        return;
      }

      const offer = await pc.createOffer();
      if (pc.signalingState !== 'stable') {
        peerEntry.pendingNegotiation = true;
        return;
      }

      await pc.setLocalDescription(offer);
      await sendOffer(this.roomId, pairId, pc.localDescription, this.myUid);
      console.info(`[WebRTC] Perfect Negotiation: Đã gửi Offer (${this.myUid} -> ${otherUid}) | isSender: ${isSender}`);

      if (isSender) {
        await applyEncodingPreset(pc, this.currentPresetKey, this.currentHintKey);
      }
    } catch (err) {
      console.warn(`[WebRTC] Lỗi _negotiatePeer (${otherUid}):`, err);
      peerEntry.pendingNegotiation = true;
    } finally {
      peerEntry.makingOffer = false;
    }
  }

  /**
   * Tự động đồng bộ lại luồng nếu Firebase báo peer đang Live nhưng Viewer chưa nhận được video track
   */
  async syncPeerStream(otherUid) {
    const peerEntry = this.peers.get(otherUid);
    if (!peerEntry || !peerEntry.pc) return;
    const { pc } = peerEntry;
    if (pc.signalingState === 'closed') return;

    const liveVideoTracks = pc.getReceivers()
      .map(r => r.track)
      .filter(t => t && t.kind === 'video' && t.readyState === 'live');

    if (liveVideoTracks.length > 0 && peerEntry.remoteStream && peerEntry.remoteStream.getVideoTracks().length > 0) {
      if (this.onRemoteStreamAdded) {
        this.onRemoteStreamAdded(otherUid, peerEntry.remoteStream);
      }
      return;
    }

    console.info(`[WebRTC] Tự động đồng bộ lại luồng từ peer ${otherUid} (Firebase báo Live nhưng chưa nhận được video)...`);
    if (typeof pc.restartIce === 'function') {
      try {
        pc.restartIce();
      } catch (e) {}
    }

    if (pc.signalingState === 'stable' && !peerEntry.makingOffer) {
      await this._negotiatePeer(peerEntry);
    } else {
      peerEntry.pendingNegotiation = true;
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

    this.rawStream = stream;
    this.rawVideoTrack = stream.getVideoTracks()[0];
    this.isScreenSharing = true;

    if (this.rawVideoTrack) {
      this.rawVideoTrack.contentHint = hint.hint;
      this.rawVideoTrack.onended = () => {
        this.stopScreenShare();
      };
    }

    // 2. Bộ phóng đại GPU Upscaler (WebGL2 + Web Worker) cho mức 2K hoặc 4K
    let finalVideoTrack = this.rawVideoTrack;
    const target = getPresetTarget(presetKey);
    if (target.isUpscale && this.rawVideoTrack) {
      const upscaled = await this.gpuUpscaler.start(this.rawVideoTrack, this.rawStream, target.targetWidth);
      if (upscaled) finalVideoTrack = upscaled;
    }
    this.activeVideoTrack = finalVideoTrack;

    if (this.activeVideoTrack) {
      this.activeVideoTrack.contentHint = hint.hint;
    }

    const audioTracks = this.rawStream ? this.rawStream.getAudioTracks() : [];
    this.localStream = new MediaStream(
      this.activeVideoTrack ? [this.activeVideoTrack, ...audioTracks] : [...audioTracks]
    );

    // Thêm tracks vào toàn bộ các peer kết nối trong phòng
    // Nhờ W3C Perfect Negotiation + pendingNegotiation, đảm bảo 100% peer nhận được Offer chứa track mới
    for (const [otherUid, peerEntry] of this.peers.entries()) {
      const pc = peerEntry.pc;
      const senders = pc.getSenders();
      const hadVideoSender = senders.some(s => s.track && s.track.kind === 'video');

      this.localStream.getTracks().forEach(track => {
        const existingSender = senders.find(s => s.track && s.track.kind === track.kind);
        if (existingSender) {
          existingSender.replaceTrack(track);
        } else {
          pc.addTrack(track, this.localStream);
        }
      });

      await applyVideoCodecPreferences(pc, true);
      if (pc.signalingState === 'stable') {
        await applyEncodingPreset(pc, presetKey, hintKey);
      }

      if (pc.signalingState !== 'stable' || peerEntry.makingOffer) {
        peerEntry.pendingNegotiation = true;
      } else if (!hadVideoSender) {
        setTimeout(() => {
          if (
            this.isScreenSharing &&
            pc.signalingState === 'stable' &&
            !peerEntry.makingOffer &&
            !pc.localDescription?.sdp?.includes('m=video')
          ) {
            this._negotiatePeer(peerEntry);
          }
        }, 250);
      }
    }

    return this.localStream;
  }

  /**
   * Dừng chia sẻ màn hình và giải phóng GPU Upscaler
   */
  stopScreenShare() {
    if (this.gpuUpscaler) {
      this.gpuUpscaler.stop();
    }

    if (this.rawStream) {
      this.rawStream.getTracks().forEach(track => {
        try {
          track.stop();
        } catch (e) {}
      });
    }

    if (this.activeVideoTrack && this.activeVideoTrack !== this.rawVideoTrack) {
      try {
        this.activeVideoTrack.stop();
      } catch (e) {}
    }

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

    this.rawStream = null;
    this.rawVideoTrack = null;
    this.activeVideoTrack = null;
    this.localStream = null;
    this.isScreenSharing = false;
  }

  /**
   * Thay đổi Preset chất lượng trực tiếp trong lúc đang stream:
   * - Tuyệt đối không gọi rawVideoTrack.applyConstraints() để giữ nguyên độ phân giải màn hình gốc
   * - Chỉ gọi replaceTrack() khi thực sự chuyển đổi giữa 2 track khác nhau (rawTrack <-> upscaledTrack)
   * - Khi dùng chung track (720p <-> 1080p), chỉ gọi sender.setParameters() qua applyEncodingPreset()
   */
  async updateQualityPreset(presetKey) {
    this.currentPresetKey = presetKey;
    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS['1080p'] || QUALITY_PRESETS.high;
    if (!preset) return null;

    if (this.rawStream && this.rawVideoTrack) {
      // Xử lý bật/tắt GPU Upscaler khi đổi sang hoặc thoát khỏi mức 2K / 4K
      const target = getPresetTarget(presetKey);

      let targetVideoTrack = this.rawVideoTrack;
      if (target.isUpscale) {
        // Nếu bộ upscaler chưa chạy hoặc yêu cầu targetWidth khác (ví dụ đổi giữa 2K <-> 4K)
        if (!this.gpuUpscaler.isRunning || this.gpuUpscaler.targetWidth !== target.targetWidth) {
          const upscaled = await this.gpuUpscaler.start(this.rawVideoTrack, this.rawStream, target.targetWidth);
          if (upscaled) targetVideoTrack = upscaled;
        } else {
          targetVideoTrack = this.gpuUpscaler.upscaledTrack || this.rawVideoTrack;
        }
      } else {
        if (this.gpuUpscaler.isRunning) {
          this.gpuUpscaler.stop();
        }
        targetVideoTrack = this.rawVideoTrack;
      }

      const hasTrackChanged = this.activeVideoTrack !== targetVideoTrack;
      this.activeVideoTrack = targetVideoTrack;
      if (this.activeVideoTrack) {
        this.activeVideoTrack.contentHint = CONTENT_HINTS[this.currentHintKey]?.hint || 'detail';
      }

      const audioTracks = this.rawStream ? this.rawStream.getAudioTracks() : [];
      this.localStream = new MediaStream(
        this.activeVideoTrack ? [this.activeVideoTrack, ...audioTracks] : [...audioTracks]
      );

      for (const [otherUid, peerEntry] of this.peers.entries()) {
        const pc = peerEntry.pc;
        const videoSender = pc.getSenders().find(s => s.track && s.track.kind === 'video');

        // Chỉ gọi replaceTrack khi track thật sự thay đổi giữa rawTrack và upscaledTrack
        if (hasTrackChanged && videoSender) {
          try {
            await videoSender.replaceTrack(this.activeVideoTrack);
            console.info(`[WebRTC] replaceTrack thành công sang track mới (${this.activeVideoTrack.id})`);
          } catch (e) {
            console.warn('[WebRTC] replaceTrack error:', e);
          }
        }

        await applyVideoCodecPreferences(pc, true);
        if (pc.signalingState === 'stable') {
          await applyEncodingPreset(pc, presetKey, this.currentHintKey);
        }
      }

      return this.localStream;
    }
    return null;
  }

  /**
   * Reset Stream để khôi phục nhanh kết nối WebRTC khi đứng hình hoặc nghẽn mạng
   * - Tái đàm phán ICE restart (mang theo x-google-start-bitrate mới trong SDP)
   * - Thiết lập lại encoder parameters
   */
  async resetStream() {
    console.info('[WebRTC] Resetting stream connection...');
    const isSender = Boolean(this.isScreenSharing && this.localStream);
    for (const [otherUid, peerEntry] of this.peers.entries()) {
      const pc = peerEntry.pc;
      if (!pc) continue;

      await applyVideoCodecPreferences(pc, isSender);

      if (isSender && pc.signalingState === 'stable') {
        await applyEncodingPreset(pc, this.currentPresetKey, this.currentHintKey);
      }

      if (typeof pc.restartIce === 'function') {
        try {
          pc.restartIce();
        } catch (e) {
          console.debug('[WebRTC] restartIce not supported or failed:', e);
        }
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
        if (peerEntry.pc.signalingState === 'stable') {
          await applyEncodingPreset(peerEntry.pc, this.currentPresetKey, hintKey);
        }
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
