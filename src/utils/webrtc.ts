import { CLOUDFLARE_TURN_WORKER_URL } from '../config/turn.ts';
import {
  createStunOnlyPeerConnection,
  fetchTurnIceServers,
  STUN_ONLY_SERVERS,
} from './ice.ts';

export type VideoCodecChoice = 'auto' | 'h265' | 'h264' | 'av1' | 'vp9';
export type StreamFps = 30 | 60;
export type StreamMode = 'webrtc' | 'webcodecs-av1';

export const DEFAULT_MAX_BITRATE_MBPS = 100 as const;
export const DEFAULT_MAX_BITRATE_BPS = 100_000_000 as const;
export const DEFAULT_MAX_BITRATE_KBPS = 100_000 as const;
export const GLOBAL_MAX_BITRATE_MBPS = 200 as const;
export const GLOBAL_MAX_BITRATE_BPS = 200_000_000 as const;
export const GLOBAL_MAX_BITRATE_KBPS = 200_000 as const;
export const ICE_CHECKING_TIMEOUT_MS = 9_000;

export interface ResolutionBitrateProfile {
  defaultBps: number;
  autoCapBps: number;
}

export function resolveResolutionBitrateProfile(
  width: number,
  height: number,
  codec: VideoCodecChoice | string,
): ResolutionBitrateProfile {
  const pixels = Math.max(0, width) * Math.max(0, height);
  const isHevc = String(codec).toLowerCase().includes('265') || String(codec).toLowerCase().includes('hevc');

  if (pixels <= 2_200_000) {
    return isHevc
      ? { defaultBps: 70_000_000, autoCapBps: 100_000_000 }
      : { defaultBps: 90_000_000, autoCapBps: 130_000_000 };
  }
  if (pixels <= 4_000_000) {
    return isHevc
      ? { defaultBps: 100_000_000, autoCapBps: 150_000_000 }
      : { defaultBps: 130_000_000, autoCapBps: 190_000_000 };
  }
  if (pixels <= 5_500_000) {
    return isHevc
      ? { defaultBps: 120_000_000, autoCapBps: 175_000_000 }
      : { defaultBps: 155_000_000, autoCapBps: GLOBAL_MAX_BITRATE_BPS };
  }
  return isHevc
    ? { defaultBps: 145_000_000, autoCapBps: GLOBAL_MAX_BITRATE_BPS }
    : { defaultBps: 180_000_000, autoCapBps: GLOBAL_MAX_BITRATE_BPS };
}

export function normalizeStreamFps(fps: unknown): StreamFps {
  return Number(fps) === 30 ? 30 : 60;
}

export function normalizeMaxBitrateMbps(_value?: unknown): number {
  return DEFAULT_MAX_BITRATE_MBPS;
}

export interface VideoCodecOption {
  codec: VideoCodecChoice;
  mimeType: string;
  label: string;
  note: string;
}

export const VIDEO_CODEC_OPTIONS: readonly VideoCodecOption[] = [
  {
    codec: 'auto',
    mimeType: 'auto',
    label: 'Auto',
    note: 'Tự động chọn codec tối ưu theo trình duyệt và phần cứng.',
  },
  {
    codec: 'h265',
    mimeType: 'video/H265',
    label: 'HEVC (H.265)',
    note: 'Nén hiệu quả cao bằng phần cứng (Main 8-bit), tự động fallback về H.264 nếu máy xem không hỗ trợ.',
  },
  {
    codec: 'h264',
    mimeType: 'video/H264',
    label: 'H.264',
    note: 'Tương thích 100% thiết bị (iPhone/iPad Safari, Mac, Windows, Android).',
  },
  {
    codec: 'av1',
    mimeType: 'video/AV1',
    label: 'AV1',
    note: 'Ưu tiên WebCodecs AV1 phần cứng (low-latency) nếu cả 2 máy hỗ trợ; tự chuyển WebRTC nếu thiếu điều kiện.',
  },
  {
    codec: 'vp9',
    mimeType: 'video/VP9',
    label: 'VP9',
    note: 'Cân bằng băng thông và giữ nét chữ/giao diện tốt trên Chrome, Edge, Android.',
  },
];

export function supportsScreenCapture(): boolean {
  return typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getDisplayMedia);
}

export async function fetchIceServers(
  workerUrl: string = CLOUDFLARE_TURN_WORKER_URL,
): Promise<RTCIceServer[]> {
  const iceServers: RTCIceServer[] = STUN_ONLY_SERVERS.map((s) => ({ ...s }));
  const turnServers = await fetchTurnIceServers(workerUrl);
  iceServers.push(...turnServers);
  return iceServers;
}

export function createPeerConnection(iceServers?: RTCIceServer[]): RTCPeerConnection {
  if (!iceServers) {
    return createStunOnlyPeerConnection();
  }
  return new RTCPeerConnection({
    iceServers,
    iceCandidatePoolSize: 2,
    iceTransportPolicy: 'all',
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  });
}

const CUSTOM_ROOM_ID_PATTERN = /^[a-z0-9-]{4,20}$/;

export function sanitizeCustomRoomId(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 20);
}

export function isValidCustomRoomId(roomId: string): boolean {
  return CUSTOM_ROOM_ID_PATTERN.test(roomId);
}

export function getAvailableVideoCodecs(): VideoCodecOption[] {
  return [...VIDEO_CODEC_OPTIONS];
}

export interface CodecCapabilityLike {
  mimeType: string;
  sdpFmtpLine?: string;
}

/**
 * Sorts all capabilities so the preferred codec is first, H264 follows as fallback,
 * and no fallback codecs are ever removed.
 */
export function sortCodecPreferences<T extends CodecCapabilityLike>(
  capabilities: readonly T[],
  selectedCodec: VideoCodecChoice,
): T[] {
  if (capabilities.length === 0 || selectedCodec === 'auto') {
    return [...capabilities];
  }

  const isH265 = (c: T) => c.mimeType.toLowerCase() === 'video/h265';
  const isH264 = (c: T) => c.mimeType.toLowerCase() === 'video/h264';
  const targetMime = `video/${selectedCodec}`;

  const primary: T[] = [];
  const secondary: T[] = [];
  const h264Fallback: T[] = [];
  const rest: T[] = [];

  for (const cap of capabilities) {
    const mime = cap.mimeType.toLowerCase();
    if (selectedCodec === 'h265') {
      if (isH265(cap)) {
        if (/\bprofile-id=1\b/i.test(cap.sdpFmtpLine ?? '')) {
          primary.push(cap);
        } else {
          secondary.push(cap);
        }
      } else if (isH264(cap)) {
        h264Fallback.push(cap);
      } else {
        rest.push(cap);
      }
    } else if (mime === targetMime) {
      primary.push(cap);
    } else if (selectedCodec !== 'h264' && isH264(cap)) {
      h264Fallback.push(cap);
    } else {
      rest.push(cap);
    }
  }

  return [...primary, ...secondary, ...h264Fallback, ...rest];
}

export function applyVideoCodecPreferences(
  pc: RTCPeerConnection,
  selectedCodec: VideoCodecChoice,
): boolean {
  if (selectedCodec === 'auto') return false;
  const videoTransceiver = pc
    .getTransceivers()
    .find((t) => t.sender.track?.kind === 'video' || t.receiver.track?.kind === 'video');

  if (!videoTransceiver || typeof videoTransceiver.setCodecPreferences !== 'function') {
    return false;
  }

  const capabilities = RTCRtpSender.getCapabilities?.('video')?.codecs ?? [];
  if (capabilities.length === 0) return false;

  const sorted = sortCodecPreferences(capabilities, selectedCodec);
  try {
    videoTransceiver.setCodecPreferences(sorted);
    return true;
  } catch {
    return false;
  }
}

export interface VideoBitrateSdpParams {
  minKbps: number;
  startKbps: number;
  maxKbps: number;
}

export function getVideoBitrateSdpParams(
  _targetFps: number,
  maxBitrateMbps: number = GLOBAL_MAX_BITRATE_MBPS,
): VideoBitrateSdpParams {
  const maxKbps = Math.min(GLOBAL_MAX_BITRATE_KBPS, Math.max(300, Math.round(maxBitrateMbps * 1000)));
  const minKbps = Math.min(20_000, Math.round(maxKbps * 0.15));
  const startKbps = Math.round(maxKbps * 0.45);
  return { minKbps, startKbps, maxKbps };
}

const NON_VIDEO_CODEC_NAMES = new Set(['rtx', 'red', 'ulpfec', 'flexfec-03', 'telephone-event']);

export function injectVideoBitrateSdp(sdp: string, params: VideoBitrateSdpParams): string {
  if (!sdp || params.maxKbps <= 0) return sdp;

  const maxKbps = Math.min(GLOBAL_MAX_BITRATE_KBPS, Math.max(300, Math.round(params.maxKbps)));
  const startKbps = Math.min(maxKbps, Math.max(300, Math.round(params.startKbps)));
  const minKbps = Math.min(startKbps, Math.max(300, Math.round(params.minKbps)));

  const lineEnding = sdp.includes('\r\n') ? '\r\n' : '\n';
  const rawLines = sdp.split(/\r?\n/);

  const videoPts = new Set<string>();
  const excludedPts = new Set<string>();
  const fmtpSeen = new Set<string>();
  const rtpmapIndex = new Map<string, number>();

  const bitrateParams = [
    `x-google-min-bitrate=${minKbps}`,
    `x-google-start-bitrate=${startKbps}`,
    `x-google-max-bitrate=${maxKbps}`,
  ];

  // Strip old b=AS / b=TIAS inside m=video and re-insert right after c=IN
  const lines: string[] = [];
  let inVideo = false;
  let insertedBandwidth = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video ');
      insertedBandwidth = false;
      lines.push(line);
      if (inVideo) {
        const parts = line.trim().split(/\s+/);
        for (const pt of parts.slice(3)) videoPts.add(pt);
      }
      continue;
    }
    if (inVideo) {
      if (/^b=(?:AS|TIAS):/i.test(line)) {
        continue;
      }
      lines.push(line);
      if (!insertedBandwidth && /^c=IN\b/i.test(line)) {
        lines.push(`b=AS:${maxKbps}`);
        lines.push(`b=TIAS:${maxKbps * 1000}`);
        insertedBandwidth = true;
      }
      continue;
    }
    lines.push(line);
  }

  inVideo = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video ');
      continue;
    }
    if (!inVideo) continue;

    const rtpmapMatch = /^a=rtpmap:(\d+)\s+([^/\s]+)/i.exec(line);
    if (rtpmapMatch && videoPts.has(rtpmapMatch[1])) {
      const pt = rtpmapMatch[1];
      const codecName = rtpmapMatch[2].toLowerCase();
      if (NON_VIDEO_CODEC_NAMES.has(codecName)) {
        excludedPts.add(pt);
      } else {
        rtpmapIndex.set(pt, i);
      }
      continue;
    }

    const fmtpMatch = /^a=fmtp:(\d+)\s+(.*)$/i.exec(line);
    if (fmtpMatch && videoPts.has(fmtpMatch[1]) && !excludedPts.has(fmtpMatch[1])) {
      const pt = fmtpMatch[1];
      fmtpSeen.add(pt);
      const cleaned = fmtpMatch[2]
        .split(';')
        .map((p) => p.trim())
        .filter(
          (p) =>
            p &&
            !p.startsWith('x-google-min-bitrate=') &&
            !p.startsWith('x-google-start-bitrate=') &&
            !p.startsWith('x-google-max-bitrate='),
        );
      cleaned.push(...bitrateParams);
      lines[i] = `a=fmtp:${pt} ${cleaned.join(';')}`;
    }
  }

  const missingEntries = [...rtpmapIndex.entries()]
    .filter(([pt]) => !fmtpSeen.has(pt) && !excludedPts.has(pt))
    .sort((a, b) => b[1] - a[1]);

  const suffix = bitrateParams.join(';');
  for (const [pt, idx] of missingEntries) {
    lines.splice(idx + 1, 0, `a=fmtp:${pt} ${suffix}`);
  }

  return lines.join(lineEnding);
}

export interface VideoSenderTuningOptions {
  codec: VideoCodecChoice;
  maxFps: number;
  maxBitrateBps: number;
}

export async function applyVideoSenderTuning(
  sender: RTCRtpSender,
  options: VideoSenderTuningOptions,
): Promise<void> {
  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }

  const clampedBitrate = Math.min(
    GLOBAL_MAX_BITRATE_BPS,
    Math.max(300_000, Math.round(options.maxBitrateBps)),
  );
  const clampedFps = normalizeStreamFps(options.maxFps);
  const useL1T1 = options.codec === 'h265' || options.codec === 'av1' || options.codec === 'vp9';

  params.degradationPreference = 'maintain-resolution';
  for (const enc of params.encodings) {
    enc.maxFramerate = clampedFps;
    enc.maxBitrate = clampedBitrate;
    enc.scaleResolutionDownBy = 1;
    if (useL1T1) {
      (enc as RTCRtpEncodingParameters & { scalabilityMode?: string }).scalabilityMode = 'L1T1';
    }
  }

  try {
    await sender.setParameters(params);
  } catch {
    if (!useL1T1) throw new Error('Failed to apply video sender parameters');
    for (const enc of params.encodings) {
      delete (enc as RTCRtpEncodingParameters & { scalabilityMode?: string }).scalabilityMode;
    }
    await sender.setParameters(params);
  }
}

export interface PrewarmedTransceivers {
  video?: RTCRtpTransceiver | null;
  audio?: RTCRtpTransceiver | null;
}

/**
 * Swap media tracks in place on pre-warmed sendonly transceivers without
 * closing the RTCPeerConnection or triggering an ICE restart.
 */
export async function syncPrewarmedTracks(
  transceivers: PrewarmedTransceivers,
  stream: MediaStream | null,
  tuning?: VideoSenderTuningOptions,
): Promise<{ videoOk: boolean; audioOk: boolean }> {
  const videoTrack = stream?.getVideoTracks()[0] ?? null;
  const audioTrack = stream?.getAudioTracks()[0] ?? null;
  let videoOk = true;
  let audioOk = true;

  if (transceivers.video?.sender) {
    try {
      await transceivers.video.sender.replaceTrack(videoTrack);
      if (videoTrack && tuning) {
        await applyVideoSenderTuning(transceivers.video.sender, tuning);
      }
    } catch {
      videoOk = false;
    }
  }

  if (transceivers.audio?.sender) {
    try {
      await transceivers.audio.sender.replaceTrack(audioTrack);
    } catch {
      audioOk = false;
    }
  }

  return { videoOk, audioOk };
}

export function calculateBalancedBitrateMbps(baseMbps: number, peerCount: number): number {
  if (peerCount <= 1) return baseMbps;
  return Math.max(6, Math.min(baseMbps, Math.floor(100 / peerCount)));
}

export function createTurnFallbackIceWatchdog(
  pc: RTCPeerConnection,
  onTimeout: () => void,
  timeoutMs: number = ICE_CHECKING_TIMEOUT_MS,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let fired = false;

  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const evaluate = () => {
    if (fired || pc.signalingState === 'closed') {
      clear();
      return;
    }
    const state = pc.iceConnectionState;
    if (state === 'connected' || state === 'completed') {
      clear();
      return;
    }
    if ((state === 'checking' || state === 'new') && timer === null) {
      timer = setTimeout(() => {
        timer = null;
        if (
          !fired &&
          pc.signalingState !== 'closed' &&
          pc.iceConnectionState !== 'connected' &&
          pc.iceConnectionState !== 'completed'
        ) {
          fired = true;
          onTimeout();
        }
      }, timeoutMs);
    }
  };

  pc.addEventListener('iceconnectionstatechange', evaluate);
  evaluate();

  return () => {
    clear();
    pc.removeEventListener('iceconnectionstatechange', evaluate);
  };
}
