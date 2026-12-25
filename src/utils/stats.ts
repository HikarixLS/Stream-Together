import { detectActiveIcePathFromReport, type ActiveIcePath } from './ice.ts';

export type AccelerationMode = 'GPU' | 'CPU' | 'Unknown';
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
  qualityLimitationReason: QualityLimitationReason;
  qualityLimitationResolutionChanges: number;
  actualCodec: string;
  actualFps: number;
  actualBitrateMbps: number;
  actualResolution: string;
  rttMs: number | null;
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
}

interface ExtendedRtpStats extends RTCStats {
  kind?: string;
  mediaType?: string;
  isRemote?: boolean;
  codecId?: string;
  bytesSent?: number;
  bytesReceived?: number;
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

let lastHwDebugLogAt = 0;
let lastHwDebugSignature = '';

function logHwBadgeDebug(payload: Record<string, unknown>): void {
  const sig = JSON.stringify([
    payload.videoReportsCount,
    payload.pickedId,
    payload.actualCodec,
    payload.rawImpl,
    payload.rawPowerEff,
    payload.outAccel,
  ]);
  const now = Date.now();
  if (sig === lastHwDebugSignature && now - lastHwDebugLogAt < 5000) return;
  lastHwDebugSignature = sig;
  lastHwDebugLogAt = now;
  console.log('[HW-Badge-Debug]', payload);
}

export function extractStatsFromReport(
  report: Iterable<RTCStats>,
  role: 'broadcaster' | 'viewer',
  prevSample?: StatsByteSample | null,
): { snapshot: StreamStatsSnapshot; nextSample: StatsByteSample | null } {
  const targetType = role === 'broadcaster' ? 'outbound-rtp' : 'inbound-rtp';
  let videoReportsCount = 0;
  let videoRtp: ExtendedRtpStats | null = null;
  let remoteInboundRtt: number | null = null;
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
      videoReportsCount++;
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
      mediaKind === 'video' &&
      typeof stat.roundTripTime === 'number'
    ) {
      remoteInboundRtt = Math.round(stat.roundTripTime * 1000);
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
    if (role === 'viewer') {
      logHwBadgeDebug({
        videoReportsCount,
        pickedId: null,
        kind: undefined,
        mediaType: undefined,
        framesDecoded: 0,
        bytesReceived: 0,
        actualCodec: 'N/A',
        rawImpl: undefined,
        rawPowerEff: undefined,
        outAccel: 'Unknown',
        outImpl: '',
        outPowerEff: undefined,
      });
    }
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

  if (role === 'viewer') {
    logHwBadgeDebug({
      videoReportsCount,
      pickedId: videoRtp.id,
      kind: videoRtp.kind,
      mediaType: videoRtp.mediaType,
      framesDecoded: videoRtp.framesDecoded ?? 0,
      bytesReceived: videoRtp.bytesReceived ?? 0,
      actualCodec,
      rawImpl: videoRtp.decoderImplementation,
      rawPowerEff: videoRtp.powerEfficientDecoder,
      outAccel: acceleration,
      outImpl: implementation,
      outPowerEff: powerEfficient,
    });
  }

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
      rttMs: pairRtt ?? remoteInboundRtt,
      networkRoute,
    },
    nextSample: { bytes, timestamp },
  };
}

export async function collectPeerStats(
  pc: RTCPeerConnection,
  role: 'broadcaster' | 'viewer',
  prevSample?: StatsByteSample | null,
): Promise<{ snapshot: StreamStatsSnapshot; nextSample: StatsByteSample | null }> {
  const report = await pc.getStats();
  const { snapshot, nextSample } = extractStatsFromReport(report.values(), role, prevSample);
  snapshot.icePath = detectActiveIcePathFromReport(report.values());
  return { snapshot, nextSample };
}
