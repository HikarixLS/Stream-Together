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
import { initSilentHardwareProbe, getHardwareProbeResult, waitForHardwareProbe } from './hardwareProbe';

let cachedGpuAdapter = null;

/**
 * Nhận diện Hãng, Tầng GPU và khả năng mã hóa cứng AV1 qua WebGL WEBGL_debug_renderer_info:
 * - NVIDIA: dGPU; supportsHardwareAv1Encode chỉ true với RTX 40 / RTX 50 / Ada
 * - AMD: iGPU với Radeon(TM) Graphics, Vega, 660M/680M/760M/780M/880M/890M; dGPU với RX; AV1 chỉ true với RX 7/8/9, 880M, 890M
 * - Intel: dGPU với Arc(TM) A/B; iGPU với UHD, HD Graphics, Iris, Arc tích hợp; AV1 chỉ true với Arc
 * @returns {{ vendor: 'NVIDIA' | 'AMD' | 'Intel' | 'Unknown', tier: 'iGPU' | 'dGPU', supportsHardwareAv1Encode: boolean, renderer: string }}
 */
export function detectActiveGpuAdapter() {
  if (cachedGpuAdapter) return cachedGpuAdapter;

  let renderer = '';
  try {
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      const gl =
        canvas.getContext('webgl2', { powerPreference: 'default' }) ||
        canvas.getContext('webgl', { powerPreference: 'default' }) ||
        canvas.getContext('experimental-webgl');

      if (gl) {
        const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
        if (debugInfo) {
          renderer = String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || '');
        }
        if (!renderer) {
          renderer = String(gl.getParameter(gl.RENDERER) || '');
        }
        const loseCtx = gl.getExtension('WEBGL_lose_context');
        if (loseCtx && typeof loseCtx.loseContext === 'function') {
          loseCtx.loseContext();
        }
      }
    }
  } catch (err) {
    console.debug('[WebRTC] detectActiveGpuAdapter error:', err);
  }

  const lower = renderer.toLowerCase();
  let vendor = 'Unknown';
  let tier = 'iGPU';
  let supportsHardwareAv1Encode = false;

  if (lower.includes('nvidia') || lower.includes('geforce') || lower.includes('rtx') || lower.includes('gtx') || lower.includes('quadro')) {
    vendor = 'NVIDIA';
    tier = 'dGPU';
    supportsHardwareAv1Encode = /rtx\s*40|rtx\s*50|\bada\b/i.test(lower);
  } else if (lower.includes('amd') || lower.includes('radeon')) {
    vendor = 'AMD';
    const isIntegratedAmd =
      lower.includes('radeon(tm) graphics') ||
      lower.includes('vega') ||
      /\b(660m|680m|760m|780m|880m|890m)\b/.test(lower);
    tier = isIntegratedAmd ? 'iGPU' : 'dGPU';
    supportsHardwareAv1Encode = /\brx\s*[789]|\b(880m|890m)\b/.test(lower);
  } else if (lower.includes('intel')) {
    vendor = 'Intel';
    const isDiscreteArc = /arc\s*\(?tm\)?\s*[ab]\d*/i.test(lower) || /\barc\s+[ab]\d+/i.test(lower);
    tier = isDiscreteArc ? 'dGPU' : 'iGPU';
    supportsHardwareAv1Encode = lower.includes('arc');
  }

  cachedGpuAdapter = {
    vendor,
    tier,
    supportsHardwareAv1Encode,
    renderer: renderer || `${vendor} ${tier}`
  };
  console.info(
    `[WebRTC] Active GPU Adapter: ${cachedGpuAdapter.vendor} ${cachedGpuAdapter.tier} | AV1 HW Encode: ${cachedGpuAdapter.supportsHardwareAv1Encode} (${cachedGpuAdapter.renderer})`
  );
  return cachedGpuAdapter;
}

/**
 * Đọc định dạng Codec video thực tế đang hoạt động từ WebRTC getStats()
 * - outbound-rtp (Streamer): hiển thị nhãn phần cứng kèm tầng GPU (vd: 'AV1 • iGPU', 'AV1 • dGPU'), chỉ gắn '(CPU)' nếu rơi về phần mềm
 * - inbound-rtp (Viewer): trả về tên codec sạch ('AV1', 'VP9', 'H265', 'H264'), không gắn '(CPU)' khi giải mã bằng dav1d
 * - Dự phòng bắt buộc: nếu getStats() chưa kịp có codecId, đọc codec đứng đầu trong localDescription/remoteDescription SDP
 * @param {RTCPeerConnection|null} pc
 * @param {{ isLocal?: boolean, hardwareCodecStage?: string }} [options]
 * @returns {Promise<string>}
 */
export async function getActiveVideoCodec(pc, options = {}) {
  const isLocal = Boolean(options?.isLocal);
  const lockedSendCodec = options?.lockedSendCodec || null;
  let blockedSendMimeTypes = options?.blockedSendMimeTypes || null;
  if (!blockedSendMimeTypes) {
    blockedSendMimeTypes = new Set();
  }

  const formatCodecLabel = (rawName, asOutbound, impl = '', powerEfficientEncoder = undefined) => {
    let codecName = String(rawName || '').toUpperCase().replace(/^VIDEO\//, '');
    if (codecName === 'HEVC') codecName = 'H265';
    if (!['AV1', 'VP9', 'H265', 'H264', 'VP8'].includes(codecName)) return '';

    if (!asOutbound) {
      return codecName;
    }

    const lowerImpl = impl.toLowerCase();
    const isCpuEncoder =
      lowerImpl.includes('libaom') ||
      lowerImpl.includes('libvpx') ||
      lowerImpl.includes('openh264') ||
      lowerImpl.includes('ffmpeg') ||
      lowerImpl.includes('software');

    if (isCpuEncoder || (codecName === 'AV1' && powerEfficientEncoder === false)) {
      return `${codecName} (CPU)`;
    }

    const isHardwareGroup =
      lowerImpl.includes('mediafoundation') ||
      lowerImpl.includes('d3d12videoencodeaccelerator') ||
      lowerImpl.includes('externalencoder') ||
      lowerImpl.includes('nvenc') ||
      lowerImpl.includes('quicksync') ||
      lowerImpl.includes('amf');

    const gpuInfo = detectActiveGpuAdapter();
    if (codecName === 'AV1') {
      // Chỉ gắn 'AV1 • dGPU' khi powerEfficientEncoder === true và encoderImplementation thuộc nhóm phần cứng
      if (powerEfficientEncoder === true && isHardwareGroup && gpuInfo?.tier === 'dGPU') {
        return 'AV1 • dGPU';
      }
      if (powerEfficientEncoder === true && isHardwareGroup) {
        return `AV1 • ${gpuInfo?.tier || 'GPU'}`;
      }
      const probe = getHardwareProbeResult();
      if (!impl && probe?.av1Hardware && gpuInfo?.tier === 'dGPU') {
        return 'AV1 • dGPU';
      }
      return 'AV1';
    }

    return gpuInfo?.tier ? `${codecName} • ${gpuInfo.tier}` : codecName;
  };

  const getSdpFallbackCodec = () => {
    if (!pc) return '';
    const localSdp = pc.localDescription?.sdp;
    const remoteSdp = pc.remoteDescription?.sdp;

    for (const { sdp, preferOutbound } of [
      { sdp: localSdp, preferOutbound: true },
      { sdp: remoteSdp, preferOutbound: isLocal }
    ]) {
      if (!sdp) continue;
      const byMid = parseOfferCodecOrderByMid(sdp);
      const entries = Object.values(byMid);
      if (entries.length === 0) continue;

      const targetEntry =
        entries.find(e => (preferOutbound ? e.direction === 'sendonly' || e.direction === 'sendrecv' : e.direction === 'recvonly' || e.direction === 'sendrecv') && e.order.length > 0) ||
        entries.find(e => e.order.length > 0);

      if (targetEntry && targetEntry.order.length > 0) {
        const label = formatCodecLabel(targetEntry.order[0], isLocal || targetEntry.direction === 'sendonly');
        if (label) return label;
      }
    }
    return '';
  };

  if (pc && typeof pc.getStats === 'function') {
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
          const isOutbound = targetReport.type === 'outbound-rtp';
          const label = formatCodecLabel(
            codecReport.mimeType,
            isOutbound,
            targetReport.encoderImplementation || '',
            targetReport.powerEfficientEncoder
          );
          if (label) return label;
        }
      }

      // 4. Fallback duyệt trực tiếp codec report trong stats
      for (const report of stats.values()) {
        if (report.type === 'codec' && report.mimeType && report.mimeType.toLowerCase().startsWith('video/')) {
          const label = formatCodecLabel(report.mimeType, isLocal);
          if (label) return label;
        }
      }
    } catch (err) {
      console.debug('[WebRTC] getActiveVideoCodec error:', err);
    }

    // 5. Cơ chế dự phòng bắt buộc từ SDP (khi getStats() chưa kịp có codecId)
    const sdpCodec = getSdpFallbackCodec();
    if (sdpCodec) return sdpCodec;
  }

  // 6. Nếu là luồng phát local nhưng chưa có peer kết nối (hoặc chưa có SDP), lấy codec ưu tiên đầu tiên từ capabilities
  if (isLocal) {
    try {
      const preferred = await getStreamerCodecPreferences(blockedSendMimeTypes, lockedSendCodec);
      if (preferred && preferred.length > 0) {
        const label = formatCodecLabel(preferred[0].mimeType, true);
        if (label) return label;
      }
    } catch (e) {}
  }

  return '';
}

export const getConnectionType = async (pc) => {
  const info = await getActiveConnectionMode(pc);
  return info?.label || '';
};

const telemetryPrevBytesMap = new WeakMap();

/**
 * Đọc Telemetry chi tiết (Bitrate Mbps, Packet Loss %, RTT ms) từ RTCPeerConnection
 * @param {RTCPeerConnection|null} pc
 * @returns {Promise<{ bitrateMbps: number|null, packetLossPct: number|null, rttMs: number|null }>}
 */
export async function getDetailedTelemetry(pc) {
  if (!pc || typeof pc.getStats !== 'function') {
    return { bitrateMbps: null, packetLossPct: null, rttMs: null };
  }
  try {
    const stats = await pc.getStats();
    const now = performance.now();
    let totalBytes = 0;
    let foundRtp = false;
    let packetsLost = 0;
    let packetsTotal = 0;
    let rttMs = null;

    for (const report of stats.values()) {
      if (
        (report.type === 'outbound-rtp' || report.type === 'inbound-rtp') &&
        (report.kind === 'video' || report.mediaType === 'video')
      ) {
        const bytes = report.type === 'outbound-rtp' ? (report.bytesSent || 0) : (report.bytesReceived || 0);
        if (bytes > 0) {
          totalBytes += bytes;
          foundRtp = true;
        }
        if (report.type === 'inbound-rtp') {
          packetsLost += report.packetsLost || 0;
          packetsTotal += (report.packetsReceived || 0) + (report.packetsLost || 0);
        }
      } else if (report.type === 'remote-inbound-rtp' && (report.kind === 'video' || report.mediaType === 'video')) {
        packetsLost += report.packetsLost || 0;
        if (typeof report.fractionLost === 'number') {
          packetsTotal = packetsTotal || 100;
        }
        if (typeof report.roundTripTime === 'number' && rttMs === null) {
          rttMs = Math.round(report.roundTripTime * 1000);
        }
      } else if (
        report.type === 'candidate-pair' &&
        (report.state === 'succeeded' || report.nominated === true) &&
        typeof report.currentRoundTripTime === 'number'
      ) {
        rttMs = Math.round(report.currentRoundTripTime * 1000);
      }
    }

    let bitrateMbps = null;
    if (foundRtp) {
      const prev = telemetryPrevBytesMap.get(pc);
      if (prev && now > prev.time) {
        const deltaSec = (now - prev.time) / 1000;
        const deltaBytes = Math.max(0, totalBytes - prev.bytes);
        if (deltaSec >= 0.2) {
          bitrateMbps = Number(((deltaBytes * 8) / deltaSec / 1_000_000).toFixed(2));
        }
      }
      telemetryPrevBytesMap.set(pc, { bytes: totalBytes, time: now });
    }

    const packetLossPct = packetsTotal > 0
      ? Number(Math.max(0, (packetsLost / packetsTotal) * 100).toFixed(2))
      : 0;

    return { bitrateMbps, packetLossPct, rttMs };
  } catch (e) {
    return { bitrateMbps: null, packetLossPct: null, rttMs: null };
  }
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

/**
 * Trả về kết quả kiểm tra phần cứng AV1 từ bài test loopback ngầm (hardwareProbe.js).
 * Không dùng MediaCapabilities.encodingInfo() để chặn trước khi người dùng tự chọn AV1.
 * @returns {Promise<boolean>}
 */
export async function verifyHardwareAv1Encode() {
  const probe = await waitForHardwareProbe();
  return Boolean(probe?.av1Hardware);
}

/**
 * Alias tương thích ngược -> sử dụng trực tiếp verifyHardwareAv1Encode()
 * @returns {Promise<boolean>}
 */
export async function detectHardwareAv1Encode() {
  return verifyHardwareAv1Encode();
}

// Alias tương thích ngược
export const checkHardwareAV1Encoding = detectHardwareAv1Encode;

/**
 * Xếp hạng profile của codec video/AV1:
 * - profile-id=0 (Main Profile 8-bit, hỗ trợ NVENC phần cứng trên RTX 4070) -> hạng 0
 * - Không khai báo profile-id -> hạng 1
 * - profile-id=1 / profile-id=2 -> hạng 2
 * @param {RTCRtpCodecCapability} codec
 * @returns {number}
 */
function getAv1ProfileRank(codec) {
  const fmtp = (codec.sdpFmtpLine || '').toLowerCase();
  if (/(?:^|;|\s)profile-id=0(?:;|\s|$)/.test(fmtp)) return 0;
  if (!/profile-id=/i.test(fmtp)) return 1;
  return 2;
}

/**
 * Xếp hạng profile của video/H264: ưu tiên High Profile (profile-level-id=640032 -> 64xxxx) lên đầu
 */
function getH264ProfileRank(codec) {
  const fmtp = (codec.sdpFmtpLine || '').toLowerCase();
  if (fmtp.includes('profile-level-id=640032')) return 0;
  if (/profile-level-id=64/i.test(fmtp)) return 1;
  if (/profile-level-id=42e0/i.test(fmtp)) return 2;
  return 3;
}

/**
 * Xếp hạng profile của video/H265 (HEVC): ưu tiên profile-id=1 lên đầu
 */
function getH265ProfileRank(codec) {
  const fmtp = (codec.sdpFmtpLine || '').toLowerCase();
  if (/(?:^|;|\s)profile-id=1(?:;|\s|$)/.test(fmtp)) return 0;
  if (!/profile-id=/i.test(fmtp)) return 1;
  return 2;
}

/**
 * Sắp xếp danh sách codec theo thứ tự ưu tiên (chỉ giữ codec trình duyệt thực sự hỗ trợ)
 * - Trong nhóm video/AV1: ưu tiên profile-id=0 (hoặc không khai báo profile-id) lên đầu, đẩy profile-id=1/2 xuống sau.
 * - Trong nhóm video/H264: ưu tiên profile-level-id=640032 (High Profile) lên đầu.
 * - Trong nhóm video/H265: ưu tiên profile-id=1 lên đầu.
 * - Giữ lại đầy đủ codec phụ trợ phục hồi gói tin (video/rtx, video/red, video/ulpfec) ở cuối danh sách.
 * @param {RTCRtpCodecCapability[]} codecs
 * @param {string[]} primaryOrder
 * @returns {RTCRtpCodecCapability[]}
 */
function sortCodecsByPriority(codecs, primaryOrder) {
  if (!codecs || codecs.length === 0) return [];
  const sorted = [];
  for (const mime of primaryOrder) {
    const mimeLower = mime.toLowerCase();
    const matching = codecs.filter(c => c.mimeType && c.mimeType.toLowerCase() === mimeLower);
    if (matching.length > 1) {
      if (mimeLower === 'video/av1') {
        matching.sort((a, b) => getAv1ProfileRank(a) - getAv1ProfileRank(b));
      } else if (mimeLower === 'video/h264') {
        matching.sort((a, b) => getH264ProfileRank(a) - getH264ProfileRank(b));
      } else if (mimeLower === 'video/h265' || mimeLower === 'video/hevc') {
        matching.sort((a, b) => getH265ProfileRank(a) - getH265ProfileRank(b));
      }
    }
    sorted.push(...matching);
  }
  const primarySet = new Set(primaryOrder.map(m => m.toLowerCase()));
  const otherCodecs = codecs.filter(
    c => !c.mimeType || !primarySet.has(c.mimeType.toLowerCase())
  );
  sorted.push(...otherCodecs);
  return sorted;
}

const KNOWN_VIDEO_CODECS = ['video/AV1', 'video/H265', 'video/VP9', 'video/H264', 'video/VP8'];
// Thứ tự này chỉ sắp xếp codec đã được loopback probe xác nhận encode bằng phần cứng.
const STREAMER_HARDWARE_CODEC_ORDER = ['video/AV1', 'video/H265', 'video/HEVC', 'video/H264', 'video/VP9', 'video/VP8'];
// Chiều nhận (Viewer): luôn ưu tiên nhận trực tiếp AV1 (NVDEC/QuickSync/VCN hoặc dav1d)
const VIEWER_CODEC_ORDER = ['video/AV1', 'video/H265', 'video/HEVC', 'video/VP9', 'video/H264', 'video/VP8'];

/**
 * Phân tích thứ tự codec trong từng m=video của Offer SDP theo mid,
 * nhận diện đầy đủ 5 chuẩn: AV1, VP9, H265 (HEVC), H264, VP8.
 * @param {string} sdp
 * @returns {Record<string, { direction: string, order: string[] }>}
 */
export function parseOfferCodecOrderByMid(sdp) {
  const result = {};
  if (!sdp || typeof sdp !== 'string') return result;

  const sections = sdp.split(/(?=^m=)/m);
  for (const sec of sections) {
    if (!sec.startsWith('m=video ')) continue;
    const lines = sec.split(/\r?\n/);
    const mParts = lines[0].trim().split(/\s+/);
    const payloads = mParts.slice(3);
    let mid = null;
    let direction = 'sendrecv';
    const ptToMime = {};

    for (const line of lines) {
      if (line.startsWith('a=mid:')) {
        mid = line.slice(6).trim();
      } else if (line === 'a=sendonly' || line === 'a=recvonly' || line === 'a=sendrecv' || line === 'a=inactive') {
        direction = line.slice(2);
      } else if (line.startsWith('a=rtpmap:')) {
        const match = line.match(/^a=rtpmap:(\d+)\s+([^/\s]+)/i);
        if (match) {
          let codecUpper = match[2].toUpperCase();
          if (codecUpper === 'HEVC') codecUpper = 'H265';
          ptToMime[match[1]] = `video/${codecUpper}`;
        }
      }
    }

    const order = [];
    for (const pt of payloads) {
      const mime = ptToMime[pt];
      if (mime && KNOWN_VIDEO_CODECS.includes(mime) && !order.includes(mime)) {
        order.push(mime);
      }
    }

    if (mid !== null) {
      result[mid] = { direction, order };
    }
  }
  return result;
}

/**
 * Thứ tự ưu tiên nhận cho Người xem (Viewer):
 * video/AV1 (profile-id=0) -> video/AV1 -> video/H265 -> video/VP9 -> video/H264 -> video/VP8 (+ rtx/red/ulpfec ở cuối).
 * Tự động lọc theo RTCRtpReceiver.getCapabilities thực tế của trình duyệt.
 * @returns {RTCRtpCodecCapability[]}
 */
export function getViewerCodecPreferences() {
  let codecs = null;
  if (typeof RTCRtpReceiver !== 'undefined' && typeof RTCRtpReceiver.getCapabilities === 'function') {
    codecs = RTCRtpReceiver.getCapabilities('video')?.codecs;
  }
  if (!codecs && typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.getCapabilities === 'function') {
    codecs = RTCRtpSender.getCapabilities('video')?.codecs;
  }
  if (!codecs || codecs.length === 0) return [];

  return sortCodecsByPriority(codecs, VIEWER_CODEC_ORDER);
}

/**
 * Kiểm tra danh sách codec video trình duyệt hiện tại hỗ trợ phát (RTCRtpSender.getCapabilities)
 * @returns {{ 'video/av1': boolean, 'video/h265': boolean, 'video/h264': boolean, 'video/vp9': boolean, 'video/vp8': boolean }}
 */
export function getSupportedSendVideoCodecs() {
  let codecs = [];
  if (typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.getCapabilities === 'function') {
    codecs = RTCRtpSender.getCapabilities('video')?.codecs || [];
  } else if (typeof RTCRtpReceiver !== 'undefined' && typeof RTCRtpReceiver.getCapabilities === 'function') {
    codecs = RTCRtpReceiver.getCapabilities('video')?.codecs || [];
  }
  const mimeSet = new Set(codecs.map(c => (c.mimeType || '').toLowerCase()));
  return {
    'video/av1': mimeSet.has('video/av1'),
    'video/h265': mimeSet.has('video/h265') || mimeSet.has('video/hevc'),
    'video/h264': mimeSet.has('video/h264'),
    'video/vp9': mimeSet.has('video/vp9'),
    'video/vp8': mimeSet.has('video/vp8')
  };
}

/**
 * Thứ tự ưu tiên phát cho Người phát (Streamer) tuân thủ RFC 3264:
 * - Nếu lockedSendCodec được đặt (khác null / 'auto'):
 *   CHỈ giữ lại duy nhất codec có mimeType trùng khớp (kèm video/rtx, video/red, video/ulpfec) và xóa 100% các codec video còn lại.
 * - Nếu không khóa: lọc bỏ mọi codec trong blockedSendMimeTypes và sắp xếp theo phần cứng GPU.
 * @param {Set<string>|string[]|null} blockedSendMimeTypes
 * @param {string|null} lockedSendCodec
 * @returns {Promise<RTCRtpCodecCapability[]>}
 */
export async function getStreamerCodecPreferences(blockedSendMimeTypes = null, lockedSendCodec = null) {
  let codecs = null;
  if (typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.getCapabilities === 'function') {
    codecs = RTCRtpSender.getCapabilities('video')?.codecs;
  }
  if (!codecs && typeof RTCRtpReceiver !== 'undefined' && typeof RTCRtpReceiver.getCapabilities === 'function') {
    codecs = RTCRtpReceiver.getCapabilities('video')?.codecs;
  }
  if (!codecs || codecs.length === 0) return [];

  const normalizedLock = lockedSendCodec && lockedSendCodec !== 'auto'
    ? String(lockedSendCodec).toLowerCase()
    : null;

  const probe = await initSilentHardwareProbe();
  const hwOrder = [];
  for (const mime of probe?.hwCodecPriority || []) {
    const lower = mime.toLowerCase();
    if (lower === 'video/av1') hwOrder.push('video/AV1');
    else if (lower === 'video/h265') hwOrder.push('video/H265', 'video/HEVC');
    else if (lower === 'video/h264') hwOrder.push('video/H264');
    else if (lower === 'video/vp9') hwOrder.push('video/VP9');
    else if (lower === 'video/vp8') hwOrder.push('video/VP8');
  }

  let blockedSet;
  if (blockedSendMimeTypes instanceof Set) {
    blockedSet = new Set(Array.from(blockedSendMimeTypes, m => String(m).toLowerCase()));
  } else if (Array.isArray(blockedSendMimeTypes)) {
    blockedSet = new Set(blockedSendMimeTypes.map(m => String(m).toLowerCase()));
  } else {
    blockedSet = new Set();
  }

  // A manually selected codec must also pass the hardware-encoder probe.
  if (normalizedLock) {
    const isHardwareCodec = hwOrder.some(mime => mime.toLowerCase() === normalizedLock);
    const h265AliasBlocked =
      (normalizedLock === 'video/h265' && blockedSet.has('video/hevc')) ||
      (normalizedLock === 'video/hevc' && blockedSet.has('video/h265'));
    if (
      (!isHardwareCodec && !(normalizedLock === 'video/hevc' && hwOrder.includes('video/H265'))) ||
      blockedSet.has(normalizedLock) ||
      h265AliasBlocked
    ) {
      return [];
    }

    const primaryMatches = codecs.filter(c => {
      const m = (c.mimeType || '').toLowerCase();
      return m === normalizedLock || (normalizedLock === 'video/h265' && m === 'video/hevc');
    });
    if (primaryMatches.length > 1) {
      if (normalizedLock === 'video/av1') {
        primaryMatches.sort((a, b) => getAv1ProfileRank(a) - getAv1ProfileRank(b));
      } else if (normalizedLock === 'video/h264') {
        primaryMatches.sort((a, b) => getH264ProfileRank(a) - getH264ProfileRank(b));
      } else if (normalizedLock === 'video/h265') {
        primaryMatches.sort((a, b) => getH265ProfileRank(a) - getH265ProfileRank(b));
      }
    }

    const auxCodecs = codecs.filter(c => {
      const m = (c.mimeType || '').toLowerCase();
      return m === 'video/rtx' || m === 'video/red' || m === 'video/ulpfec';
    });

    if (primaryMatches.length > 0) {
      return [...primaryMatches, ...auxCodecs];
    }
  }

  const allowedHwSet = new Set(hwOrder.map(mime => mime.toLowerCase()));
  const auxSet = new Set(['video/rtx', 'video/red', 'video/ulpfec']);
  const filteredCodecs = codecs.filter(c => {
    const mime = (c.mimeType || '').toLowerCase();
    const isH265Alias = mime === 'video/hevc' && allowedHwSet.has('video/h265');
    return ((allowedHwSet.has(mime) || isH265Alias) && !blockedSet.has(mime)) || auxSet.has(mime);
  });

  return sortCodecsByPriority(filteredCodecs, hwOrder.length ? hwOrder : STREAMER_HARDWARE_CODEC_ORDER);
}

function intersectCodecCapabilities(preferredCodecs, allowedCodecs) {
  if (!allowedCodecs || allowedCodecs.length === 0) return preferredCodecs;
  const allowedSet = new Set(
    allowedCodecs.map(c => `${c.mimeType.toLowerCase()}|${c.clockRate}|${c.sdpFmtpLine || ''}`)
  );
  return preferredCodecs.filter(c =>
    allowedSet.has(`${c.mimeType.toLowerCase()}|${c.clockRate}|${c.sdpFmtpLine || ''}`)
  );
}

function setTransceiverCodecPreferencesSafe(tr, preferredCodecs, peerCapCodecs, label) {
  if (!preferredCodecs || preferredCodecs.length === 0) return false;
  try {
    tr.setCodecPreferences(preferredCodecs);
    console.info(`[WebRTC] setCodecPreferences (${label} ${tr.direction}):`, preferredCodecs.slice(0, 5).map(c => c.mimeType));
    return true;
  } catch (e) {
    if (peerCapCodecs) {
      const intersected = intersectCodecCapabilities(preferredCodecs, peerCapCodecs);
      if (intersected.length > 0) {
        try {
          tr.setCodecPreferences(intersected);
          console.info(`[WebRTC] setCodecPreferences (${label} ${tr.direction} fallback):`, intersected.slice(0, 5).map(c => c.mimeType));
          return true;
        } catch (err2) {
          console.warn(`[WebRTC] setCodecPreferences (${tr.direction}) thất bại cả fallback:`, err2);
          return false;
        }
      }
    }
    console.warn(`[WebRTC] setCodecPreferences (${tr.direction}) thất bại:`, e);
    return false;
  }
}

/**
 * Áp dụng độc lập danh sách ưu tiên Codec (AV1 / H265 / VP9 / H264 / VP8) cho từng video Transceiver:
 * - Chiều gửi (sendonly, hoặc sendrecv đang phát track): getStreamerCodecPreferences(forceHardwareNvencFallback)
 * - Chiều nhận (recvonly, hoặc sendrecv chỉ nhận): getViewerCodecPreferences()
 * @param {RTCPeerConnection} pc
 * @param {string|boolean|{ forceHardwareNvencFallback?: boolean }|null} optionsOrFlag
 */
export async function applyVideoCodecPreferences(pc, optionsOrFlag = null) {
  if (!pc || typeof pc.getTransceivers !== 'function') return false;

  const blockedSendMimeTypes =
    optionsOrFlag && typeof optionsOrFlag === 'object' && optionsOrFlag.blockedSendMimeTypes
      ? optionsOrFlag.blockedSendMimeTypes
      : null;
  const lockedSendCodec =
    optionsOrFlag && typeof optionsOrFlag === 'object' && optionsOrFlag.lockedSendCodec
      ? optionsOrFlag.lockedSendCodec
      : null;

  try {
    const transceivers = pc.getTransceivers();
    if (!transceivers || transceivers.length === 0) return true;

    let streamerCodecs = null;
    let viewerCodecs = null;
    let sendPreferencesApplied = true;

    const senderRawCodecs =
      (typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities?.('video')?.codecs) || null;
    const receiverRawCodecs =
      (typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver.getCapabilities?.('video')?.codecs) || null;

    for (const tr of transceivers) {
      if (tr.stopped) continue;
      const kind = tr.receiver?.track?.kind || tr.sender?.track?.kind;
      if (kind !== 'video' || typeof tr.setCodecPreferences !== 'function') continue;

      const hasOutgoingTrack = Boolean(tr.sender && tr.sender.track);
      const isSendTransceiver = tr.direction === 'sendonly' || (tr.direction === 'sendrecv' && hasOutgoingTrack);
      const isRecvTransceiver = tr.direction === 'recvonly' || (tr.direction === 'sendrecv' && !hasOutgoingTrack);

      if (isSendTransceiver) {
        if (!streamerCodecs) {
          streamerCodecs = await getStreamerCodecPreferences(blockedSendMimeTypes, lockedSendCodec);
        }
        let targetSendCodecs = streamerCodecs;
        if (tr.direction === 'sendrecv' && receiverRawCodecs) {
          targetSendCodecs = intersectCodecCapabilities(targetSendCodecs, receiverRawCodecs);
        }
        if (!setTransceiverCodecPreferencesSafe(tr, targetSendCodecs, receiverRawCodecs, 'Chiều gửi')) {
          sendPreferencesApplied = false;
        }
      } else if (isRecvTransceiver) {
        if (!viewerCodecs) {
          viewerCodecs = getViewerCodecPreferences();
        }
        let targetRecvCodecs = viewerCodecs;
        if (tr.direction === 'sendrecv' && senderRawCodecs) {
          targetRecvCodecs = intersectCodecCapabilities(targetRecvCodecs, senderRawCodecs);
        }
        setTransceiverCodecPreferencesSafe(tr, targetRecvCodecs, senderRawCodecs, 'Chiều nhận');
      }
    }
    return sendPreferencesApplied;
  } catch (err) {
    console.warn('[WebRTC] Lỗi applyVideoCodecPreferences:', err);
    return false;
  }
}

// Alias tương thích ngược
export const applyCodecPreferences = applyVideoCodecPreferences;

// Theo dõi trạng thái ramp-up bitrate cho từng RTCPeerConnection để không reset về 8 Mbps lặp lại khi giữ nguyên preset
const pcRampStateMap = new WeakMap();

/**
 * Chuẩn hóa hàm áp dụng Encoding Preset cho RTCRtpSender bằng API chuẩn W3C (Không Upscale).
 * - Khi chọn 'native' hoặc actualWidth <= targetWidth: bắt buộc scaleResolutionDownBy = 1 (giữ nguyên độ phân giải gốc).
 * - Chỉ giảm scaleResolutionDownBy khi người dùng hạ xuống độ phân giải thấp hơn màn hình gốc.
 * - Bật scalabilityMode = 'L1T1' (an toàn trong try/catch) để định tuyến thẳng sang nhân cứng GPU NVENC thay vì libaom CPU,
 *   và degradationPreference = 'maintain-resolution' (hoặc 'maintain-framerate' khi xem phim).
 * @param {RTCPeerConnection} pc
 * @param {object|string} presetOrKey
 * @param {string} hintKey
 */
export async function applyEncodingPreset(pc, presetOrKey = 'native', hintKey = 'motion') {
  if (!pc || typeof pc.getSenders !== 'function') return;
  try {
    const senders = pc.getSenders();
    const sender = senders.find(s => s.track && s.track.kind === 'video');
    if (!sender || !sender.track) return;

    const preset = typeof presetOrKey === 'string'
      ? (QUALITY_PRESETS[presetOrKey] || QUALITY_PRESETS.native || QUALITY_PRESETS['1080p'])
      : (presetOrKey || QUALITY_PRESETS.native);

    const settings = typeof sender.track.getSettings === 'function' ? sender.track.getSettings() : {};
    const actualWidth = settings.width || 1920;
    const isNativePreset = preset.id === 'native' || !preset.width;
    const targetWidth = isNativePreset ? actualWidth : preset.width;
    const targetFps = preset.fps || preset.constraints?.frameRate?.ideal || 60;
    let presetBitrate = preset.bitrate || preset.maxBitrate || 6000000;

    // Giới hạn nhẹ bitrate qua Cloudflare TURN nếu vượt ngưỡng 10 Mbps để giữ độ ổn định relay
    const connMode = await getActiveConnectionMode(pc);
    if (connMode && connMode.mode === 'turn' && presetBitrate > 10000000) {
      presetBitrate = Math.min(presetBitrate, 10000000);
    }

    // Khóa chặt quy tắc không bao giờ upscale:
    // - Mức 'native' hoặc actualWidth <= targetWidth => scaleResolutionDownBy = 1
    // - Chỉ scale xuống khi thực sự chọn mức thấp hơn độ phân giải màn hình gốc (actualWidth > targetWidth)
    let scaleDown = 1;
    if (!isNativePreset && actualWidth > targetWidth) {
      scaleDown = Number((actualWidth / targetWidth).toFixed(2));
      if (scaleDown < 1.05) scaleDown = 1;
    }

    const params = sender.getParameters ? sender.getParameters() : null;
    if (!params) return;

    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }

    params.degradationPreference = 'maintain-framerate';
    params.encodings[0].scaleResolutionDownBy = scaleDown;
    params.encodings[0].maxFramerate = targetFps;
    params.encodings[0].scalabilityMode = 'L1T1';

    const applyParamsSafe = async (targetParams) => {
      try {
        await sender.setParameters(targetParams);
        return true;
      } catch (err) {
        // Fallback an toàn nếu codec đang dùng (vd H264/VP8) không nhận L1T2
        if (targetParams.encodings?.[0]?.scalabilityMode) {
          const fallbackParams = {
            ...targetParams,
            encodings: targetParams.encodings.map((enc, idx) => {
              if (idx !== 0) return enc;
              const copy = { ...enc };
              delete copy.scalabilityMode;
              return copy;
            })
          };
          try {
            await sender.setParameters(fallbackParams);
            return true;
          } catch (err2) {
            console.debug('[WebRTC] sender.setParameters chưa thể áp dụng:', err2);
            return false;
          }
        }
        console.debug('[WebRTC] sender.setParameters chưa thể áp dụng:', err);
        return false;
      }
    };

    const currentTrackId = sender.track.id;
    const prevRamp = pcRampStateMap.get(pc);
    const presetIdentity = preset.id || preset.name;
    const isSameHighPreset = Boolean(
      prevRamp &&
      prevRamp.presetName === presetIdentity &&
      prevRamp.trackId === currentTrackId
    );

    if (presetBitrate > 10000000 && !isSameHighPreset) {
      if (prevRamp?.rampTimer) {
        clearTimeout(prevRamp.rampTimer);
      }

      const rampState = {
        presetName: presetIdentity,
        trackId: currentTrackId,
        targetBitrate: presetBitrate,
        rampDone: false,
        rampTimer: null,
      };
      pcRampStateMap.set(pc, rampState);

      params.encodings[0].maxBitrate = 8000000;
      const ok = await applyParamsSafe(params);
      if (ok) {
        console.info(`[WebRTC] Bitrate khởi đầu (ramp-up): 8.0 Mbps cho ${preset.name} | scaleDown: ${scaleDown}`);
      }

      rampState.rampTimer = setTimeout(async () => {
        rampState.rampTimer = null;
        try {
          if (!pc || pc.signalingState === 'closed') return;
          if (pcRampStateMap.get(pc) !== rampState) return;
          const curSenders = pc.getSenders();
          const curSender = curSenders.find(s => s.track && s.track.kind === 'video');
          if (!curSender) return;
          const curParams = curSender.getParameters();
          if (curParams && curParams.encodings && curParams.encodings.length > 0) {
            curParams.encodings[0].maxBitrate = rampState.targetBitrate;
            await curSender.setParameters(curParams);
            rampState.rampDone = true;
            console.info(`[WebRTC] Bitrate ramp-up hoàn tất: ${(rampState.targetBitrate / 1e6).toFixed(1)} Mbps cho ${preset.name}`);
          }
        } catch (e) {}
      }, 1500);
    } else if (presetBitrate > 10000000 && isSameHighPreset && !prevRamp.rampDone) {
      prevRamp.targetBitrate = presetBitrate;
      params.encodings[0].maxBitrate = 8000000;
      await applyParamsSafe(params);
    } else {
      if (prevRamp?.rampTimer) {
        clearTimeout(prevRamp.rampTimer);
      }
      pcRampStateMap.set(pc, {
        presetName: presetIdentity,
        trackId: currentTrackId,
        targetBitrate: presetBitrate,
        rampDone: true,
        rampTimer: null,
      });

      params.encodings[0].maxBitrate = presetBitrate;
      const ok = await applyParamsSafe(params);
      if (ok) {
        console.info(`[WebRTC] applyEncodingPreset: ${preset.name} | scaleDown: ${scaleDown} (${actualWidth}px -> target ${targetWidth}px) | FPS: ${targetFps} | Bitrate: ${(presetBitrate / 1e6).toFixed(1)} Mbps`);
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
  constructor({
    roomId,
    myUid,
    iceServers,
    onRemoteStreamAdded,
    onRemoteStreamRemoved,
    onConnectionStateChange,
    onCodecNegotiationError,
    onCodecAutoFallback,
    onHardwareCodecUnavailable
  }) {
    this.roomId = roomId;
    this.myUid = myUid;
    this.iceServers = iceServers || [];
    this.onRemoteStreamAdded = onRemoteStreamAdded;
    this.onRemoteStreamRemoved = onRemoteStreamRemoved;
    this.onConnectionStateChange = onConnectionStateChange;
    this.onCodecNegotiationError = onCodecNegotiationError;
    this.onCodecAutoFallback = onCodecAutoFallback;
    this.onHardwareCodecUnavailable = onHardwareCodecUnavailable;

    this.peers = new Map(); // otherUid -> peerEntry
    this.localStream = null;
    this.rawStream = null;
    this.rawVideoTrack = null;
    this.currentPresetKey = 'native';
    this.currentHintKey = 'motion';
    this.isScreenSharing = false;
    this.streamType = null; // 'screen' | 'local-file' | null
    this.localVideoElement = null;
    this.localObjectUrl = null;
    this.localAudioCtx = null;
    this.localAudioSource = null;
    this.localGainNode = null;
    this.localMediaDest = null;
    this.localFileName = '';
    this.customBitrateMbps = 0; // 0 = Auto theo preset
    this.gpuInfo = detectActiveGpuAdapter();
    this.lockedSendCodec = null; // null = 'auto' | 'video/av1' | 'video/h265' | 'video/h264' | 'video/vp9'
    this.blockedSendMimeTypes = new Set();
    this.hardwareMonitorInterval = null;
    this.isCheckingHardwareCodec = false;
    this.av1SoftwareStrikeCount = 0;
    initSilentHardwareProbe();
  }

  getStreamerCodecPreferences() {
    return getStreamerCodecPreferences(this.blockedSendMimeTypes, this.lockedSendCodec);
  }

  _applyCodecPrefs(pc) {
    return applyVideoCodecPreferences(pc, {
      blockedSendMimeTypes: this.blockedSendMimeTypes,
      lockedSendCodec: this.lockedSendCodec
    }).then((applied) => {
      if (this.isScreenSharing && this.localStream && !applied) {
        const error = 'Không thể khóa codec encode GPU cho kết nối này. Đã dừng stream để tránh fallback sang CPU.';
        this.stopScreenShare();
        this.onCodecNegotiationError?.(error);
        this.onHardwareCodecUnavailable?.(error);
        throw new Error(error);
      }
      return applied;
    });
  }

  /**
   * Chọn codec phát hoặc trả về 'auto' và tái đàm phán SDP không rớt kết nối P2P ({ iceRestart: false }).
   * Cho phép người dùng tích chọn AV1 ngay lập tức mà không chặn trước.
   * @param {string} codecMime 'auto' | 'video/av1' | 'video/h265' | 'video/h264' | 'video/vp9'
   */
  async setLockedSendCodec(codecMime) {
    const normalized = !codecMime || codecMime === 'auto' ? null : String(codecMime).toLowerCase();

    if (!this.isScreenSharing || !this.localStream) {
      this.lockedSendCodec = normalized;
      return { ok: true };
    }

    try {
      const preferredCodecs = await getStreamerCodecPreferences(this.blockedSendMimeTypes, normalized);
      const hasVideoCodec = preferredCodecs.some(c => {
        const mime = (c.mimeType || '').toLowerCase();
        return mime.startsWith('video/') && !['video/rtx', 'video/red', 'video/ulpfec'].includes(mime);
      });
      if (!hasVideoCodec) {
        const msg = normalized
          ? 'Codec đã chọn không có bộ mã hóa GPU được xác minh trên thiết bị này. Hãy chọn codec phần cứng khác hoặc Tự động.'
          : 'Không còn codec nào có bộ mã hóa GPU khả dụng. Streamer không thể tiếp tục phát video bằng CPU.';
        if (this.onCodecNegotiationError) this.onCodecNegotiationError(msg);
        return { ok: false, error: msg };
      }

      this.lockedSendCodec = normalized;
      this.av1SoftwareStrikeCount = 0;
      for (const peerEntry of this.peers.values()) {
        const pc = peerEntry.pc;
        if (!pc || pc.signalingState === 'closed') continue;

        for (const tr of pc.getTransceivers()) {
          if (tr.stopped) continue;
          const kind = tr.receiver?.track?.kind || tr.sender?.track?.kind;
          if (kind !== 'video' || typeof tr.setCodecPreferences !== 'function') continue;
          const hasOutgoingTrack = Boolean(tr.sender && tr.sender.track);
          if (tr.direction === 'sendonly' || (tr.direction === 'sendrecv' && hasOutgoingTrack)) {
            tr.setCodecPreferences(preferredCodecs);
          }
        }

        await this._negotiatePeer(peerEntry, { iceRestart: false });
      }
      return { ok: true };
    } catch (err) {
      console.warn('[WebRTC] Lỗi chuyển đổi codec đã chọn:', err);
      const msg = 'Người xem không hỗ trợ giải mã codec đã chọn. Hãy chọn H.264 hoặc chuyển về Tự động';
      if (this.onCodecNegotiationError) this.onCodecNegotiationError(msg);
      return { ok: false, error: msg };
    }
  }

  _startHardwareMonitor() {
    if (this.hardwareMonitorInterval) return;
    this.av1SoftwareStrikeCount = 0;
    this.hardwareMonitorInterval = setInterval(() => {
      this._verifyHardwareEncoder();
    }, 1000);
  }

  _stopHardwareMonitor() {
    if (this.hardwareMonitorInterval) {
      clearInterval(this.hardwareMonitorInterval);
      this.hardwareMonitorInterval = null;
    }
    this.av1SoftwareStrikeCount = 0;
  }

  /**
   * Ngăn mọi codec đã xác định đang encode bằng phần mềm tiếp tục gửi video.
   */
  async _verifyHardwareEncoder() {
    if (!this.isScreenSharing || !this.localStream || this.isCheckingHardwareCodec) return;
    this.isCheckingHardwareCodec = true;

    try {
      for (const peerEntry of this.peers.values()) {
        const pc = peerEntry.pc;
        if (!pc || pc.signalingState === 'closed') continue;

        const stats = await pc.getStats();
        for (const report of stats.values()) {
          if (
            report.type === 'outbound-rtp' &&
            (report.kind === 'video' || report.mediaType === 'video') &&
            report.framesEncoded > 0
          ) {
            const codecReport = report.codecId ? stats.get(report.codecId) : null;
            const mime = (codecReport?.mimeType || '').toLowerCase();
            const impl = (report.encoderImplementation || '').toLowerCase();
            const isKnownSoftwareEncoder =
              impl.includes('libaom') ||
              impl.includes('libvpx') ||
              impl.includes('openh264') ||
              impl.includes('ffmpeg') ||
              impl.includes('software');
            const isKnownHardwareEncoder =
              impl.includes('mediafoundation') ||
              impl.includes('d3d12videoencodeaccelerator') ||
              impl.includes('externalencoder') ||
              impl.includes('nvenc') ||
              impl.includes('quicksync') ||
              impl.includes('amf');
            const av1NotPowerEfficient =
              mime === 'video/av1' &&
              report.powerEfficientEncoder === false &&
              !isKnownHardwareEncoder;
            if (mime === 'video/av1' && av1NotPowerEfficient && !isKnownSoftwareEncoder) {
              this.av1SoftwareStrikeCount += 1;
              if (this.av1SoftwareStrikeCount < 3) continue;
            } else if (mime === 'video/av1') {
              this.av1SoftwareStrikeCount = 0;
            }

            if ((!isKnownSoftwareEncoder && !av1NotPowerEfficient) || !mime) continue;

            console.warn(`[WebRTC] Phát hiện ${mime} encode bằng phần mềm (${report.encoderImplementation || 'powerEfficientEncoder=false'}); chuyển sang codec GPU đã xác minh.`);
            this.blockedSendMimeTypes.add(mime);
            if (mime === 'video/h265') this.blockedSendMimeTypes.add('video/hevc');
            if (mime === 'video/hevc') this.blockedSendMimeTypes.add('video/h265');
            this.lockedSendCodec = null;

            const preferredCodecs = await getStreamerCodecPreferences(this.blockedSendMimeTypes);
            const hasHardwareFallback = preferredCodecs.some(c => {
              const candidateMime = (c.mimeType || '').toLowerCase();
              return candidateMime.startsWith('video/') && !['video/rtx', 'video/red', 'video/ulpfec'].includes(candidateMime);
            });
            if (!hasHardwareFallback) {
              const error = 'Không còn codec GPU khả dụng sau khi phát hiện encoder CPU. Đã dừng stream để tránh tiếp tục encode bằng CPU.';
              this.stopScreenShare();
              this.onCodecNegotiationError?.(error);
              this.onHardwareCodecUnavailable?.(error);
              return;
            }

            for (const entry of this.peers.values()) {
              const entryPc = entry.pc;
              if (!entryPc || entryPc.signalingState === 'closed') continue;
              await this._applyCodecPrefs(entryPc);
              await this._negotiatePeer(entry, { iceRestart: false });
            }

            const notice = `Phát hiện ${mime} encode bằng CPU; đã chuyển sang codec GPU khả dụng.`;
            this.onCodecAutoFallback?.('auto', notice);
            return;
          }
        }
      }
    } catch (err) {
      console.debug('[WebRTC] _verifyHardwareEncoder error:', err);
    } finally {
      this.isCheckingHardwareCodec = false;
    }
  }

  async _ensureHardwareVideoEncoder() {
    let codecs = await this.getStreamerCodecPreferences();
    const getHardwareVideoCodec = (availableCodecs) => availableCodecs.find(c => {
      const mime = (c.mimeType || '').toLowerCase();
      return mime.startsWith('video/') && !['video/rtx', 'video/red', 'video/ulpfec'].includes(mime);
    });

    let hardwareVideoCodec = getHardwareVideoCodec(codecs);
    if (!hardwareVideoCodec && this.lockedSendCodec) {
      const requestedCodec = this.lockedSendCodec;
      this.lockedSendCodec = null;
      codecs = await getStreamerCodecPreferences(this.blockedSendMimeTypes);
      hardwareVideoCodec = getHardwareVideoCodec(codecs);

      if (hardwareVideoCodec) {
        const codecLabels = {
          'video/av1': 'AV1',
          'video/h265': 'H.265',
          'video/hevc': 'H.265',
          'video/h264': 'H.264',
          'video/vp9': 'VP9',
          'video/vp8': 'VP8'
        };
        const requestedLabel = codecLabels[requestedCodec] || requestedCodec;
        const fallbackLabel = codecLabels[(hardwareVideoCodec.mimeType || '').toLowerCase()] || hardwareVideoCodec.mimeType;
        const notice = `Codec ${requestedLabel} không được xác minh có encoder GPU trên trình duyệt này; đã chuyển sang ${fallbackLabel} bằng GPU.`;
        console.warn(`[WebRTC] ${notice}`);
        this.onCodecAutoFallback?.('auto', notice);
        return;
      }
    }

    if (!hardwareVideoCodec) {
      throw new Error('Không tìm thấy codec có bộ mã hóa GPU đã xác minh. Hãy cập nhật trình duyệt/driver hoặc dùng thiết bị có encoder phần cứng.');
    }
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
      outboundTransceivers: { video: null, audio: null },
      lastOfferTimestamp: 0,
      lastAnswerTimestamp: 0
    };

    // 1. Nếu bản thân đang chia sẻ màn hình, tạo transceiver sendonly độc lập với tracks thật
    if (this.localStream) {
      this.localStream.getTracks().forEach(track => {
        const tr = pc.addTransceiver(track, {
          direction: 'sendonly',
          streams: [this.localStream]
        });
        peerEntry.outboundTransceivers[track.kind] = tr;
      });
      this._applyCodecPrefs(pc);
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
        this._applyCodecPrefs(pc).catch(err => {
          console.warn(`[WebRTC] Không thể áp dụng codec cho peer ${otherUid}:`, err);
        });
        if (this.isScreenSharing) {
          this._startHardwareMonitor();
        }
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
          // áp dụng getViewerCodecPreferences() cho transceiver recvonly và getStreamerCodecPreferences() cho transceiver sendonly
          const isSender = Boolean(this.isScreenSharing && this.localStream);
          await this._applyCodecPrefs(pc);

          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);

          await sendAnswer(this.roomId, pairId, pc.localDescription, this.myUid);
          console.info(`[WebRTC] Đã gửi Answer tới ${otherUid} | isSender: ${isSender}`);

          if (isSender) {
            // Nếu mình đang chia sẻ màn hình mà kênh outbound sendonly chưa được đàm phán xong (chỉ có DataChannel hoặc recvonly),
            // đánh dấu pendingNegotiation = true để gửi ngay Offer mới chứa luồng sendonly của mình
            const outVideoTr = peerEntry.outboundTransceivers?.video;
            const hasOutboundVideo = Boolean(
              outVideoTr &&
              !outVideoTr.stopped &&
              outVideoTr.direction === 'sendonly' &&
              outVideoTr.currentDirection === 'sendonly'
            );
            if (!hasOutboundVideo) {
              peerEntry.pendingNegotiation = true;
            }
            await applyEncodingPreset(pc, this.currentPresetKey, this.currentHintKey);
          }

          // Chỉ thu thập tracks từ các transceiver đang nhận (recvonly / sendrecv), bỏ qua dummy receiver của sendonly
          const activeReceivingTracks = pc.getTransceivers()
            .filter(t => !t.stopped && (t.direction === 'recvonly' || t.direction === 'sendrecv') && t.receiver?.track && t.receiver.track.readyState === 'live')
            .map(t => t.receiver.track);
          if (activeReceivingTracks.length > 0 && this.onRemoteStreamAdded) {
            const currentStream = peerEntry.remoteStream || new MediaStream(activeReceivingTracks);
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
              // Kiểm tra nếu đang khóa cứng codec nhưng Answer của Viewer từ chối codec đó (m=video 0 hoặc không có payload khớp)
              if (this.lockedSendCodec !== null && answerData.sdp) {
                const outVideoTr = peerEntry.outboundTransceivers?.video;
                const videoMid = outVideoTr?.mid;
                const answerByMid = parseOfferCodecOrderByMid(answerData.sdp);
                const targetSec = videoMid && answerByMid[videoMid] ? answerByMid[videoMid] : Object.values(answerByMid).find(Boolean);
                const expectedMime = this.lockedSendCodec === 'video/h265' ? 'video/H265' : `video/${this.lockedSendCodec.split('/')[1]?.toUpperCase()}`;
                const hasRejectedPortZero = new RegExp(`^m=video\\s+0\\b`, 'm').test(answerData.sdp);
                const codecMissingInAnswer = targetSec && (
                  targetSec.direction === 'inactive' ||
                  targetSec.order.length === 0 ||
                  !targetSec.order.some(m => m.toUpperCase() === expectedMime.toUpperCase())
                );
                if (hasRejectedPortZero || codecMissingInAnswer) {
                  const errMsg = 'Người xem không hỗ trợ giải mã codec đã chọn. Hãy chọn H.264 hoặc chuyển về Tự động';
                  console.warn(`[WebRTC] ${errMsg}`);
                  if (this.onCodecNegotiationError) {
                    this.onCodecNegotiationError(errMsg);
                  }
                }
              }
              await applyEncodingPreset(pc, this.currentPresetKey, this.currentHintKey);
            }

            const activeReceivingTracks = pc.getTransceivers()
              .filter(t => !t.stopped && (t.direction === 'recvonly' || t.direction === 'sendrecv') && t.receiver?.track && t.receiver.track.readyState === 'live')
              .map(t => t.receiver.track);
            if (activeReceivingTracks.length > 0 && this.onRemoteStreamAdded) {
              const currentStream = peerEntry.remoteStream || new MediaStream(activeReceivingTracks);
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
  async _negotiatePeer(peerEntry, { iceRestart = false } = {}) {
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
      await this._applyCodecPrefs(pc);

      // Kiểm tra lại trạng thái sau khi await async codec preferences
      if (pc.signalingState !== 'stable') {
        peerEntry.pendingNegotiation = true;
        return;
      }

      const offer = await pc.createOffer({ iceRestart: Boolean(iceRestart) });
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
      peerEntry.pendingNegotiation = Boolean(this.isScreenSharing && this.localStream);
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

    const liveReceivingVideo = pc.getTransceivers()
      .filter(t => !t.stopped && (t.direction === 'recvonly' || t.direction === 'sendrecv') && t.receiver?.track?.kind === 'video' && t.receiver.track.readyState === 'live' && !t.receiver.track.muted)
      .map(t => t.receiver.track);

    if (liveReceivingVideo.length > 0 && peerEntry.remoteStream && peerEntry.remoteStream.getVideoTracks().length > 0) {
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
   * - Giữ nguyên 100% độ phân giải thật của màn hình/cửa sổ đang chọn (không ép kích thước ảo, không upscale)
   * - Tách riêng âm thanh cửa sổ (windowAudio), gợi ý Cửa sổ (displaySurface: 'window'),
   *   loại bỏ tab hiện tại (selfBrowserSurface: 'exclude'), và hỗ trợ chuyển cửa sổ linh hoạt (surfaceSwitching: 'include').
   */
  async startScreenShare(presetKey = 'native', hintKey = 'motion') {
    await this._ensureHardwareVideoEncoder();
    this.currentPresetKey = presetKey;
    this.currentHintKey = hintKey || 'motion';
    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS.native || QUALITY_PRESETS['1080p'];
    const targetFps = preset?.fps || 60;

    // Không ép ideal resolution để trình duyệt lấy đúng độ phân giải thật của màn hình/cửa sổ
    const videoConstraints = {
      width: { max: 3840 },
      height: { max: 2160 },
      frameRate: { ideal: targetFps, max: 60 },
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
          width: { max: 3840 },
          height: { max: 2160 },
          frameRate: { ideal: targetFps, max: 60 },
          displaySurface: 'window',
        },
        audio: true,
      });
    }

    this.rawStream = stream;
    this.rawVideoTrack = stream.getVideoTracks()[0];
    this.isScreenSharing = true;
    this.streamType = 'screen';

    if (this.rawVideoTrack) {
      this.rawVideoTrack.contentHint = 'motion';
      this.rawVideoTrack.onended = () => {
        this.stopScreenShare();
      };
    }

    const audioTracks = this.rawStream ? this.rawStream.getAudioTracks() : [];
    // Luôn truyền thẳng rawVideoTrack gốc vào WebRTC, tuyệt đối không upscale
    this.localStream = new MediaStream(
      this.rawVideoTrack ? [this.rawVideoTrack, ...audioTracks] : [...audioTracks]
    );

    // Thêm hoặc kích hoạt lại transceiver sendonly độc lập vào toàn bộ các peer kết nối trong phòng
    // pc.addTransceiver() / thay đổi direction đã tự động kích hoạt pc.onnegotiationneeded
    for (const [otherUid, peerEntry] of this.peers.entries()) {
      const pc = peerEntry.pc;
      if (pc.signalingState === 'closed') continue;

      for (const track of this.localStream.getTracks()) {
        const existingTr = peerEntry.outboundTransceivers?.[track.kind];
        if (existingTr && !existingTr.stopped) {
          try {
            if (existingTr.direction !== 'sendonly') {
              existingTr.direction = 'sendonly';
            }
            await existingTr.sender.replaceTrack(track);
            if (typeof existingTr.sender.setStreams === 'function') {
              existingTr.sender.setStreams(this.localStream);
            }
          } catch (e) {
            const newTr = pc.addTransceiver(track, {
              direction: 'sendonly',
              streams: [this.localStream]
            });
            peerEntry.outboundTransceivers[track.kind] = newTr;
          }
        } else {
          const tr = pc.addTransceiver(track, {
            direction: 'sendonly',
            streams: [this.localStream]
          });
          peerEntry.outboundTransceivers[track.kind] = tr;
        }
      }

      await this._applyCodecPrefs(pc);
      if (pc.signalingState === 'stable') {
        await applyEncodingPreset(pc, presetKey, hintKey);
      }

      if (pc.signalingState !== 'stable' || peerEntry.makingOffer) {
        peerEntry.pendingNegotiation = true;
      }
    }

    this._startHardwareMonitor();

    return this.localStream;
  }

  /**
   * Phát trực tiếp file video cục bộ chuẩn gốc (Local File Watch Party):
   * - Tạo <video> ẩn (không muted để Chromium vẫn xuất mẫu âm thanh)
   * - Tách AudioContext thành 2 nhánh: MediaStreamAudioDestinationNode (gửi WebRTC) và GainNode (loa máy phát)
   * - Lấy video track qua captureStream() / mozCaptureStream() và đẩy tới toàn bộ peer trong phòng
   * @param {File} file
   */
  async startLocalVideoStream(file) {
    if (!file) throw new Error('Không tìm thấy file video');

    await this._ensureHardwareVideoEncoder();
    this.stopScreenShare();

    const objectUrl = URL.createObjectURL(file);
    const sourceVideo = document.createElement('video');
    sourceVideo.playsInline = true;
    sourceVideo.preload = 'auto';
    sourceVideo.src = objectUrl;
    // Gắn vào DOM trong viewport với kích thước 16x16, opacity 0.01 để Chromium luôn giải mã khung hình
    Object.assign(sourceVideo.style, {
      position: 'fixed',
      bottom: '0',
      right: '0',
      width: '16px',
      height: '16px',
      opacity: '0.01',
      pointerEvents: 'none',
      zIndex: '-1',
    });
    if (typeof document !== 'undefined' && document.body) {
      document.body.appendChild(sourceVideo);
    }

    const cleanupTempSource = () => {
      try {
        sourceVideo.pause();
        sourceVideo.removeAttribute('src');
        sourceVideo.load();
        if (sourceVideo.parentNode) {
          sourceVideo.parentNode.removeChild(sourceVideo);
        }
      } catch (e) {}
      try {
        URL.revokeObjectURL(objectUrl);
      } catch (e) {}
    };

    const loadResult = await new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        resolve(ok);
      };
      sourceVideo.addEventListener('loadeddata', () => finish(true), { once: true });
      sourceVideo.addEventListener('error', () => finish(false), { once: true });
      setTimeout(() => finish(sourceVideo.readyState >= 2), 6000);
    });

    if (!loadResult || sourceVideo.videoWidth === 0 || sourceVideo.videoHeight === 0) {
      cleanupTempSource();
      throw new Error('Trình duyệt không hỗ trợ codec hình ảnh của file này. Vui lòng dùng file .mp4 (H.264/HEVC) hoặc .webm.');
    }

    const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
    let audioCtx = null;
    let sourceNode = null;
    let localGain = null;
    let mediaDest = null;

    if (AudioCtxClass) {
      audioCtx = new AudioCtxClass();
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {});
      }
      sourceNode = audioCtx.createMediaElementSource(sourceVideo);
      mediaDest = audioCtx.createMediaStreamDestination();
      localGain = audioCtx.createGain();
      localGain.gain.setValueAtTime(1.0, audioCtx.currentTime);

      // Nhánh 1: Gửi qua WebRTC cho người xem
      sourceNode.connect(mediaDest);
      // Nhánh 2: Phát ra loa máy người phát (tuyệt đối không đặt sourceVideo.muted = true)
      sourceNode.connect(localGain);
      localGain.connect(audioCtx.destination);
    }

    await sourceVideo.play().catch(err => {
      console.warn('[WebRTC] Local video autoplay warning:', err);
    });

    const captured =
      typeof sourceVideo.captureStream === 'function'
        ? sourceVideo.captureStream()
        : (typeof sourceVideo.mozCaptureStream === 'function' ? sourceVideo.mozCaptureStream() : null);

    const videoTrack = captured ? captured.getVideoTracks()[0] : null;
    if (!captured || !videoTrack) {
      cleanupTempSource();
      if (audioCtx) {
        try {
          sourceNode?.disconnect();
          localGain?.disconnect();
          mediaDest?.disconnect();
        } catch (e) {}
        audioCtx.close().catch(() => {});
      }
      throw new Error('Không thể trích xuất luồng hình ảnh từ file video này. Khuyên dùng file .mp4 chuẩn H.264/HEVC.');
    }

    const destAudioTracks = mediaDest?.stream ? mediaDest.stream.getAudioTracks() : captured.getAudioTracks();

    this.localVideoElement = sourceVideo;
    this.localObjectUrl = objectUrl;
    this.localAudioCtx = audioCtx;
    this.localAudioSource = sourceNode;
    this.localGainNode = localGain;
    this.localMediaDest = mediaDest;
    this.localFileName = file.name || 'video';
    this.rawStream = captured;
    this.rawVideoTrack = videoTrack;
    this.isScreenSharing = true;
    this.streamType = 'local-file';
    this.currentHintKey = 'motion';

    this.rawVideoTrack.contentHint = 'motion';

    this.localStream = new MediaStream([
      this.rawVideoTrack,
      ...destAudioTracks
    ]);

    for (const [otherUid, peerEntry] of this.peers.entries()) {
      const pc = peerEntry.pc;
      if (pc.signalingState === 'closed') continue;

      for (const track of this.localStream.getTracks()) {
        const existingTr = peerEntry.outboundTransceivers?.[track.kind];
        if (existingTr && !existingTr.stopped) {
          try {
            if (existingTr.direction !== 'sendonly') {
              existingTr.direction = 'sendonly';
            }
            await existingTr.sender.replaceTrack(track);
            if (typeof existingTr.sender.setStreams === 'function') {
              existingTr.sender.setStreams(this.localStream);
            }
          } catch (e) {
            const newTr = pc.addTransceiver(track, {
              direction: 'sendonly',
              streams: [this.localStream]
            });
            peerEntry.outboundTransceivers[track.kind] = newTr;
          }
        } else {
          const tr = pc.addTransceiver(track, {
            direction: 'sendonly',
            streams: [this.localStream]
          });
          peerEntry.outboundTransceivers[track.kind] = tr;
        }
      }

      await this._applyCodecPrefs(pc);
      if (pc.signalingState === 'stable') {
        await applyEncodingPreset(pc, this.currentPresetKey, 'motion');
        if (this.customBitrateMbps > 0) {
          await setSenderMaxBitrate(pc, this.customBitrateMbps * 1000000);
        }
      }

      await this.syncPeerStream(otherUid);
    }

    this._startHardwareMonitor();

    return {
      stream: this.localStream,
      videoElement: sourceVideo,
      fileName: this.localFileName,
      duration: Number.isFinite(sourceVideo.duration) ? sourceVideo.duration : 0
    };
  }

  /**
   * Điều chỉnh âm lượng loa cục bộ khi đang phát Watch Party (0.0 -> 4.0)
   */
  setLocalFileVolume(volumeRatio) {
    if (!this.localGainNode || !this.localAudioCtx) return;
    if (this.localAudioCtx.state === 'suspended') {
      this.localAudioCtx.resume().catch(() => {});
    }
    const clamped = Math.max(0, Math.min(4.0, Number(volumeRatio) || 0));
    this.localGainNode.gain.setValueAtTime(clamped, this.localAudioCtx.currentTime);
  }

  /**
   * Điều khiển Play / Pause / Seek trên thẻ <video> nguồn của Watch Party
   */
  async controlLocalFile({ isPlaying, currentTime } = {}) {
    const vid = this.localVideoElement;
    if (!vid) return;
    if (typeof currentTime === 'number' && Number.isFinite(currentTime)) {
      vid.currentTime = Math.max(0, Math.min(vid.duration || currentTime, currentTime));
    }
    if (typeof isPlaying === 'boolean') {
      if (isPlaying) {
        if (this.localAudioCtx && this.localAudioCtx.state === 'suspended') {
          await this.localAudioCtx.resume().catch(() => {});
        }
        await vid.play().catch(() => {});
      } else {
        vid.pause();
      }
    }
  }

  /**
   * Chỉnh trực tiếp giới hạn Bitrate (Mbps) trên mọi kết nối đang phát (0 = Auto theo preset)
   */
  async setCustomBitrate(mbps) {
    this.customBitrateMbps = Number(mbps) || 0;
    for (const peerEntry of this.peers.values()) {
      const pc = peerEntry.pc;
      if (!pc || pc.signalingState === 'closed') continue;
      if (this.customBitrateMbps > 0) {
        await setSenderMaxBitrate(pc, this.customBitrateMbps * 1000000);
      } else if (pc.signalingState === 'stable') {
        await applyEncodingPreset(pc, this.currentPresetKey, this.currentHintKey);
      }
    }
  }

  /**
   * Dừng chia sẻ màn hình / Watch Party và dọn dẹp tài nguyên
   */
  stopScreenShare() {
    this._stopHardwareMonitor();
    if (this.localVideoElement) {
      try {
        this.localVideoElement.pause();
        this.localVideoElement.removeAttribute('src');
        this.localVideoElement.load();
        if (this.localVideoElement.parentNode) {
          this.localVideoElement.parentNode.removeChild(this.localVideoElement);
        }
      } catch (e) {}
      this.localVideoElement = null;
    }
    if (this.localObjectUrl) {
      try {
        URL.revokeObjectURL(this.localObjectUrl);
      } catch (e) {}
      this.localObjectUrl = null;
    }
    if (this.localAudioCtx) {
      try {
        this.localAudioSource?.disconnect();
        this.localGainNode?.disconnect();
        this.localMediaDest?.disconnect();
      } catch (e) {}
      this.localAudioCtx.close().catch(() => {});
      this.localAudioCtx = null;
      this.localAudioSource = null;
      this.localGainNode = null;
      this.localMediaDest = null;
    }
    this.localFileName = '';
    this.streamType = null;
    if (this.rawStream) {
      this.rawStream.getTracks().forEach(track => {
        try {
          track.stop();
        } catch (e) {}
      });
    }

    for (const [otherUid, peerEntry] of this.peers.entries()) {
      const pc = peerEntry.pc;
      for (const kind of ['video', 'audio']) {
        const tr = peerEntry.outboundTransceivers?.[kind];
        if (tr && !tr.stopped) {
          try {
            if (tr.sender && tr.sender.track) {
              tr.sender.replaceTrack(null);
              pc.removeTrack(tr.sender);
            }
            if (tr.direction !== 'inactive') {
              tr.direction = 'inactive';
            }
          } catch (e) {}
        }
      }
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
    this.localStream = null;
    this.isScreenSharing = false;
  }

  /**
   * Thay đổi Preset chất lượng trực tiếp trong lúc đang stream:
   * - Tuyệt đối không gọi rawVideoTrack.applyConstraints() và không upscale
   * - Chỉ cập nhật tham số W3C trên sender qua applyEncodingPreset()
   */
  async updateQualityPreset(presetKey) {
    this.currentPresetKey = presetKey;
    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS.native || QUALITY_PRESETS['1080p'];
    if (!preset) return null;

    if (this.rawStream && this.rawVideoTrack) {
      this.rawVideoTrack.contentHint = 'motion';

      const audioTracks = this.rawStream ? this.rawStream.getAudioTracks() : [];
      this.localStream = new MediaStream(
        this.rawVideoTrack ? [this.rawVideoTrack, ...audioTracks] : [...audioTracks]
      );

      for (const [otherUid, peerEntry] of this.peers.entries()) {
        const pc = peerEntry.pc;
        await this._applyCodecPrefs(pc);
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

      await this._applyCodecPrefs(pc);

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
        videoTrack.contentHint = 'motion';
        console.info('[WebRTC] Khóa contentHint="motion" để ưu tiên mã hóa phần cứng GPU');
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
