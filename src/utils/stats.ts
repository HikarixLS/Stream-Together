import { detectActiveIcePathFromReport, type ActiveIcePath } from './ice.ts';

export type AccelerationMode = 'GPU' | 'CPU' | 'GPU*' | 'CPU*' | 'Hidden' | 'Unknown';
export type QualityLimitationReason = 'none' | 'cpu' | 'bandwidth' | 'other';
export type NetworkRoute = 'Cloudflare TURN' | 'P2P Direct' | '—';

export interface WebCodecsStatsExtras {
  encodeQueueSize?: number;
  lossEvents?: number;
  kfRequests?: number;
  epoch?: number;
  decodedFps?: number;
  droppedFrames?: number;
}

export interface StreamStatsSnapshot {
  acceleration: AccelerationMode;
  implementation: string;
  powerEfficient?: boolean;
  accelerationHint?: string;
  qualityLimitationReason: QualityLimitationReason;
  qualityLimitationResolutionChanges: number;
  actualCodec: string;
  actualFps: number;
  actualBitrateMbps: number;
  actualResolution: string;
  framesDecoded?: number;
  rttMs: number | null;
  packetsSent?: number;
  packetsLost?: number;
  networkRoute: NetworkRoute;
  icePath?: ActiveIcePath;
  isTurnBitrateCapped?: boolean;
  bitrateCapMbps?: number | null;
  autoCapMbps?: number | null;
  isWebCodecs?: boolean;
  webCodecs?: WebCodecsStatsExtras;
}

export interface StatsByteSample {
  bytes: number;
  timestamp: number;
  packetsSent?: number;
  packetsLost?: number;
}

interface ExtendedRtpStats extends RTCStats {
  kind?: string;
  mediaType?: string;
  isRemote?: boolean;
  codecId?: string;
  bytesSent?: number;
  bytesReceived?: number;
  packetsSent?: number;
  packetsLost?: number;
  framesEncoded?: number;
  framesDecoded?: number;
  framesPerSecond?: number;
  frameWidth?: number;
  frameHeight?: number;
  encoderImplementation?: string;
  decoderImplementation?: string;
  powerEfficientEncoder?: boolean;
  powerEfficientDecoder?: boolean;
  powerEfficient?: boolean;
  qualityLimitationReason?: string;
  qualityLimitationResolutionChanges?: number;
  roundTripTime?: number;
}

interface ExtendedCodecStats extends RTCStats {
  mimeType?: string;
}

interface ExtendedCandidatePairStats extends RTCStats {
  state?: string;
  nominated?: boolean;
  currentRoundTripTime?: number;
  localCandidateId?: string;
  remoteCandidateId?: string;
}

interface ExtendedCandidateStats extends RTCStats {
  candidateType?: string;
}

const CPU_KEYWORDS = [
  'ffmpeg',
  'libvpx',
  'openh264',
  'dav1d',
  'software',
  'libaom',
  'aom',
  'x264',
  'x265',
  'vpx',
];
const GPU_KEYWORDS = [
  'd3d11videodecoder',
  'd3d11',
  'dxva',
  'mediafoundation',
  'nvenc',
  'nvdec',
  'cuvid',
  'qsv',
  'quicksync',
  'amf',
  'vaapi',
  'videotoolbox',
  'mediacodec',
  'vda',
  'externaldecoder',
  'hw',
  'hardware',
  'mojo',
];

export function classifyHwAccel(
  impl?: string,
  powerEfficient?: boolean,
): AccelerationMode {
  // Priority 1: explicit powerEfficient flag from browser stats
  if (powerEfficient === true) return 'GPU';

  // Priority 2: inspect decoder/encoder implementation string
  const lower = impl?.trim().toLowerCase() ?? '';
  if (lower && lower !== 'unknown') {
    if (CPU_KEYWORDS.some((kw) => lower.includes(kw)) || /\bsw\b/.test(lower)) {
      return 'CPU';
    }
    if (GPU_KEYWORDS.some((kw) => lower.includes(kw))) {
      return 'GPU';
    }
  }

  if (powerEfficient === false) return 'CPU';
  return 'Unknown';
}

function normalizeLimitation(reason: string | undefined): QualityLimitationReason {
  if (reason === 'cpu' || reason === 'bandwidth' || reason === 'other') return reason;
  return 'none';
}

export function extractStatsFromReport(
  report: Iterable<RTCStats>,
  role: 'broadcaster' | 'viewer',
  prevSample?: StatsByteSample | null,
): { snapshot: StreamStatsSnapshot; nextSample: StatsByteSample | null } {
  const targetType = role === 'broadcaster' ? 'outbound-rtp' : 'inbound-rtp';
  let videoRtp: ExtendedRtpStats | null = null;
  let remoteInboundRtt: number | null = null;
  let remotePacketsLost: number | undefined;
  let pairRtt: number | null = null;
  let activePair: ExtendedCandidatePairStats | null = null;
  const codecById = new Map<string, ExtendedCodecStats>();
  const candidateById = new Map<string, ExtendedCandidateStats>();

  for (const raw of report) {
    const stat = raw as ExtendedRtpStats;
    const mediaKind = stat.kind ?? stat.mediaType;
    if (stat.type === 'codec') {
      codecById.set(stat.id, raw as ExtendedCodecStats);
    } else if (stat.type === 'local-candidate' || stat.type === 'remote-candidate') {
      candidateById.set(stat.id, raw as ExtendedCandidateStats);
    } else if (stat.type === targetType && mediaKind === 'video' && stat.isRemote !== true) {
      const frames =
        role === 'broadcaster' ? (stat.framesEncoded ?? 0) : (stat.framesDecoded ?? 0);
      const bytes = role === 'broadcaster' ? (stat.bytesSent ?? 0) : (stat.bytesReceived ?? 0);
      const prevFrames =
        role === 'broadcaster'
          ? (videoRtp?.framesEncoded ?? 0)
          : (videoRtp?.framesDecoded ?? 0);
      const prevBytes =
        role === 'broadcaster' ? (videoRtp?.bytesSent ?? -1) : (videoRtp?.bytesReceived ?? -1);

      if (
        !videoRtp ||
        frames > prevFrames ||
        (frames === prevFrames && bytes > prevBytes)
      ) {
        videoRtp = stat;
      }
    } else if (
      stat.type === 'remote-inbound-rtp' &&
      mediaKind === 'video'
    ) {
      if (typeof stat.roundTripTime === 'number') {
        remoteInboundRtt = Math.round(stat.roundTripTime * 1000);
      }
      if (typeof stat.packetsLost === 'number') {
        remotePacketsLost = stat.packetsLost;
      }
    } else if (stat.type === 'candidate-pair') {
      const pair = raw as ExtendedCandidatePairStats;
      if (pair.state === 'succeeded') {
        if (pair.nominated || activePair === null) {
          activePair = pair;
        }
        if (typeof pair.currentRoundTripTime === 'number') {
          const rtt = Math.round(pair.currentRoundTripTime * 1000);
          if (pair.nominated || pairRtt === null) pairRtt = rtt;
        }
      }
    }
  }

  let networkRoute: NetworkRoute = '—';
  if (activePair) {
    const localType = activePair.localCandidateId
      ? candidateById.get(activePair.localCandidateId)?.candidateType
      : undefined;
    const remoteType = activePair.remoteCandidateId
      ? candidateById.get(activePair.remoteCandidateId)?.candidateType
      : undefined;
    networkRoute =
      localType === 'relay' || remoteType === 'relay' ? 'Cloudflare TURN' : 'P2P Direct';
  }

  if (!videoRtp) {
    return {
      snapshot: {
        acceleration: 'Unknown',
        implementation: '',
        qualityLimitationReason: 'none',
        qualityLimitationResolutionChanges: 0,
        actualCodec: 'N/A',
        actualFps: 0,
        actualBitrateMbps: 0,
        actualResolution: '—',
        rttMs: pairRtt ?? remoteInboundRtt,
        networkRoute,
      },
      nextSample: prevSample ?? null,
    };
  }

  const codecMime = videoRtp.codecId ? codecById.get(videoRtp.codecId)?.mimeType?.trim() ?? '' : '';
  const rawCodec = codecMime ? codecMime.replace(/^video\//i, '').toUpperCase() : 'N/A';
  const actualCodec = rawCodec === 'H265' ? 'HEVC (H.265)' : rawCodec;

  const implementation =
    (role === 'broadcaster' ? videoRtp.encoderImplementation : videoRtp.decoderImplementation) ?? '';
  const powerEfficient =
    role === 'broadcaster'
      ? (videoRtp.powerEfficientEncoder ?? videoRtp.powerEfficient)
      : (videoRtp.powerEfficientDecoder ?? videoRtp.powerEfficient);
  const acceleration = classifyHwAccel(implementation, powerEfficient);

  const bytes = role === 'broadcaster' ? (videoRtp.bytesSent ?? 0) : (videoRtp.bytesReceived ?? 0);
  const timestamp = videoRtp.timestamp;
  let actualBitrateMbps = 0;

  if (prevSample && timestamp > prevSample.timestamp && bytes >= prevSample.bytes) {
    const deltaSec = (timestamp - prevSample.timestamp) / 1000;
    const deltaBits = (bytes - prevSample.bytes) * 8;
    actualBitrateMbps = Number((deltaBits / deltaSec / 1_000_000).toFixed(2));
  }

  const width = videoRtp.frameWidth ?? 0;
  const height = videoRtp.frameHeight ?? 0;

  const packetsSent = role === 'broadcaster' ? videoRtp.packetsSent : undefined;
  const packetsLost = role === 'broadcaster' ? remotePacketsLost : videoRtp.packetsLost;

  const nextSample: StatsByteSample = { bytes, timestamp };
  if (packetsSent !== undefined) nextSample.packetsSent = packetsSent;
  if (packetsLost !== undefined) nextSample.packetsLost = packetsLost;

  return {
    snapshot: {
      acceleration,
      implementation,
      powerEfficient,
      qualityLimitationReason:
        role === 'broadcaster' ? normalizeLimitation(videoRtp.qualityLimitationReason) : 'none',
      qualityLimitationResolutionChanges:
        role === 'broadcaster' ? (videoRtp.qualityLimitationResolutionChanges ?? 0) : 0,
      actualCodec,
      actualFps: Math.round(videoRtp.framesPerSecond ?? 0),
      actualBitrateMbps,
      actualResolution: width > 0 && height > 0 ? `${width}x${height}` : '—',
      framesDecoded: role === 'viewer' ? (videoRtp.framesDecoded ?? 0) : undefined,
      rttMs: pairRtt ?? remoteInboundRtt,
      packetsSent,
      packetsLost,
      networkRoute,
    },
    nextSample,
  };
}

const HIDDEN_HINT =
  'Trình duyệt ẩn thông tin decoder trên tab chỉ xem (không cấp mic/cam). Kiểm tra chrome://webrtc-internals hoặc Task Manager → Video Decode.';
const ESTIMATED_HW_HINT =
  'Trình duyệt ẩn decoderImplementation trên tab chỉ xem — ước tính HW qua MediaCapabilities (xem thật tại chrome://webrtc-internals).';
const ESTIMATED_SW_HINT =
  'Trình duyệt ẩn decoderImplementation trên tab chỉ xem — ước tính SW qua MediaCapabilities (xem thật tại chrome://webrtc-internals).';

const decodingAccelCache = new Map<string, Promise<{ acceleration: AccelerationMode; hint: string }>>();

function codecLabelToContentType(actualCodec: string): string | null {
  const upper = actualCodec.toUpperCase();
  if (upper.includes('H265') || upper.includes('H.265') || upper.includes('HEVC')) return 'video/H265';
  if (upper.includes('H264') || upper.includes('H.264') || upper.includes('AVC')) return 'video/H264';
  if (upper.includes('VP9')) return 'video/VP9';
  if (upper.includes('VP8')) return 'video/VP8';
  if (upper.includes('AV1')) return 'video/AV1';
  return null;
}

function probeViewerDecodingAccel(
  actualCodec: string,
  resolution: string,
  fps: number,
  bitrateMbps: number,
): Promise<{ acceleration: AccelerationMode; hint: string }> {
  const contentType = codecLabelToContentType(actualCodec);
  if (!contentType || typeof navigator === 'undefined' || !navigator.mediaCapabilities?.decodingInfo) {
    return Promise.resolve({ acceleration: 'Hidden', hint: HIDDEN_HINT });
  }

  const [wStr, hStr] = resolution.split('x');
  const width = Number(wStr) || 1920;
  const height = Number(hStr) || 1080;
  const framerate = fps > 0 ? fps : 60;
  const bitrate = Math.max(2_000_000, Math.round((bitrateMbps > 0 ? bitrateMbps : 20) * 1_000_000));
  const cacheKey = `${contentType}|${width}x${height}|${framerate}`;

  let cached = decodingAccelCache.get(cacheKey);
  if (!cached) {
    cached = navigator.mediaCapabilities
      .decodingInfo({
        type: 'webrtc',
        video: { contentType, width, height, bitrate, framerate },
      })
      .then((info) => {
        if (!info.supported) return { acceleration: 'Hidden' as const, hint: HIDDEN_HINT };
        return info.powerEfficient
          ? { acceleration: 'GPU*' as const, hint: ESTIMATED_HW_HINT }
          : { acceleration: 'CPU*' as const, hint: ESTIMATED_SW_HINT };
      })
      .catch(() => ({ acceleration: 'Hidden' as const, hint: HIDDEN_HINT }));
    decodingAccelCache.set(cacheKey, cached);
  }
  return cached;
}

export async function collectPeerStats(
  pc: RTCPeerConnection,
  role: 'broadcaster' | 'viewer',
  prevSample?: StatsByteSample | null,
  options?: { allowAccelProbe?: boolean },
): Promise<{ snapshot: StreamStatsSnapshot; nextSample: StatsByteSample | null }> {
  const report = await pc.getStats();
  const { snapshot, nextSample } = extractStatsFromReport(report.values(), role, prevSample);
  snapshot.icePath = detectActiveIcePathFromReport(report.values());

  // Chromium hides decoderImplementation/powerEfficientDecoder on receive-only tabs without mic/cam permission.
  // Wait until actual video frames have been decoded before probing MediaCapabilities.
  const canProbe = options?.allowAccelProbe !== false;
  if (
    canProbe &&
    role === 'viewer' &&
    snapshot.acceleration === 'Unknown' &&
    !snapshot.implementation &&
    snapshot.powerEfficient === undefined &&
    snapshot.actualCodec !== 'N/A'
  ) {
    const est = await probeViewerDecodingAccel(
      snapshot.actualCodec,
      snapshot.actualResolution,
      snapshot.actualFps,
      snapshot.actualBitrateMbps,
    );
    snapshot.acceleration = est.acceleration;
    snapshot.accelerationHint = est.hint;
  }

  return { snapshot, nextSample };
}
