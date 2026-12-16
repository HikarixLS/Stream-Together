import { CLOUDFLARE_TURN_WORKER_URL } from '../config/turn.ts';

export type VideoCodec = 'AV1' | 'VP9' | 'H264';
export type VideoCodecMime = 'video/AV1' | 'video/VP9' | 'video/H264';
export type StreamFps = 30 | 60;

export interface VideoCodecOption {
  codec: VideoCodec;
  mimeType: VideoCodecMime;
  label: string;
  note: string;
}

const DEFAULT_STUN_SERVERS: readonly RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

const CODEC_CATALOG: readonly VideoCodecOption[] = [
  {
    codec: 'AV1',
    mimeType: 'video/AV1',
    label: 'AV1',
    note: 'Tối ưu cho GPU đời mới có nhân nén AV1 (RTX 40/50 series, RX 7000/9000, Intel Arc).',
  },
  {
    codec: 'VP9',
    mimeType: 'video/VP9',
    label: 'VP9',
    note: 'Cân bằng băng thông và giữ nét chữ/giao diện tốt trên Chrome, Edge, Android.',
  },
  {
    codec: 'H264',
    mimeType: 'video/H264',
    label: 'H.264',
    note: 'Tương thích 100% thiết bị (bắt buộc nếu có người xem dùng iPhone/iPad Safari hoặc Mac M1/M2).',
  },
];

export function supportsScreenCapture(): boolean {
  return typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getDisplayMedia);
}

export async function fetchIceServers(
  workerUrl: string = CLOUDFLARE_TURN_WORKER_URL,
): Promise<RTCIceServer[]> {
  const iceServers: RTCIceServer[] = DEFAULT_STUN_SERVERS.map((s) => ({ ...s }));
  const url = workerUrl.trim();
  if (!url) return iceServers;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return iceServers;

    const data = (await res.json()) as { iceServers?: unknown };
    const extra = Array.isArray(data?.iceServers)
      ? data.iceServers
      : data?.iceServers && typeof data.iceServers === 'object'
        ? [data.iceServers]
        : [];
    for (const server of extra) {
      if (server && typeof server === 'object' && 'urls' in server) {
        iceServers.push(server as RTCIceServer);
      }
    }
  } catch {
    // Fallback to STUN-only list if Cloudflare TURN Worker fails or times out
  } finally {
    clearTimeout(timer);
  }

  return iceServers;
}

export function createPeerConnection(iceServers: RTCIceServer[]): RTCPeerConnection {
  return new RTCPeerConnection({
    iceServers,
    iceCandidatePoolSize: 4,
    bundlePolicy: 'max-bundle',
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
  const capabilities =
    typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.getCapabilities === 'function'
      ? RTCRtpSender.getCapabilities('video')?.codecs ?? []
      : [];

  if (capabilities.length === 0) {
    return CODEC_CATALOG.filter((c) => c.codec === 'H264');
  }

  const supportedMimes = new Set(capabilities.map((c) => c.mimeType.toLowerCase()));
  const available = CODEC_CATALOG.filter((item) => supportedMimes.has(item.mimeType.toLowerCase()));
  return available.length > 0 ? available : CODEC_CATALOG.filter((c) => c.codec === 'H264');
}

export function filterCodecCapabilities<T extends { mimeType: string }>(
  capabilities: readonly T[],
  selectedCodec: VideoCodec,
): T[] {
  const targetMime = `video/${selectedCodec.toLowerCase()}`;
  const matched = capabilities.filter((c) => c.mimeType.toLowerCase() === targetMime);
  if (matched.length === 0) return [];
  const rtx = capabilities.filter((c) => c.mimeType.toLowerCase() === 'video/rtx');
  return [...matched, ...rtx];
}

export function lockSelectedVideoCodec(pc: RTCPeerConnection, selectedCodec: VideoCodec): boolean {
  const videoTransceiver = pc
    .getTransceivers()
    .find((t) => t.sender.track?.kind === 'video' || t.receiver.track?.kind === 'video');

  if (!videoTransceiver || typeof videoTransceiver.setCodecPreferences !== 'function') {
    return false;
  }

  const capabilities = RTCRtpSender.getCapabilities?.('video')?.codecs ?? [];
  const filtered = filterCodecCapabilities(capabilities, selectedCodec);
  if (filtered.length === 0) return false;

  videoTransceiver.setCodecPreferences(filtered);
  return true;
}

export function unlockSdpVideoBitrate(sdp: string, maxBitrateMbps: number): string {
  if (!sdp || maxBitrateMbps <= 0) return sdp;

  const lineEnding = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const maxKbps = Math.round(maxBitrateMbps * 1000);
  const startKbps = Math.min(Math.round(maxKbps * 0.4), 15000);
  const bitrateSuffix = `x-google-max-bitrate=${maxKbps};x-google-start-bitrate=${startKbps}`;

  const videoPts = new Set<string>();
  const nonCodecVideoPts = new Set<string>();
  const fmtpSeen = new Set<string>();
  const rtpmapIndex = new Map<string, number>();

  let inVideo = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video ');
      if (inVideo) {
        const parts = line.trim().split(/\s+/);
        for (const pt of parts.slice(3)) videoPts.add(pt);
      }
      continue;
    }
    if (!inVideo) continue;

    const rtpmapMatch = /^a=rtpmap:(\d+)\s+([^/\s]+)/i.exec(line);
    if (rtpmapMatch && videoPts.has(rtpmapMatch[1])) {
      const pt = rtpmapMatch[1];
      const codecName = rtpmapMatch[2].toLowerCase();
      if (codecName === 'rtx' || codecName === 'red' || codecName === 'ulpfec' || codecName === 'flexfec-03') {
        nonCodecVideoPts.add(pt);
      } else {
        rtpmapIndex.set(pt, i);
      }
      continue;
    }

    const fmtpMatch = /^a=fmtp:(\d+)\s+(.*)$/i.exec(line);
    if (fmtpMatch && videoPts.has(fmtpMatch[1]) && !nonCodecVideoPts.has(fmtpMatch[1])) {
      const pt = fmtpMatch[1];
      fmtpSeen.add(pt);
      const cleaned = fmtpMatch[2]
        .split(';')
        .map((p) => p.trim())
        .filter((p) => p && !p.startsWith('x-google-max-bitrate=') && !p.startsWith('x-google-start-bitrate='));
      cleaned.push(bitrateSuffix);
      lines[i] = `a=fmtp:${pt} ${cleaned.join(';')}`;
    }
  }

  // Insert a=fmtp for video codecs (e.g. AV1) that omit an initial fmtp line
  const missingEntries = [...rtpmapIndex.entries()]
    .filter(([pt]) => !fmtpSeen.has(pt) && !nonCodecVideoPts.has(pt))
    .sort((a, b) => b[1] - a[1]);

  for (const [pt, idx] of missingEntries) {
    lines.splice(idx + 1, 0, `a=fmtp:${pt} ${bitrateSuffix}`);
  }

  return lines.join(lineEnding);
}

export async function applySenderQuality(
  pc: RTCPeerConnection,
  maxBitrateMbps: number,
  maxFramerate: StreamFps,
  codec?: VideoCodec,
): Promise<void> {
  const videoSender = pc.getSenders().find((s) => s.track?.kind === 'video');
  if (!videoSender) return;

  const params = videoSender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }

  const maxBitrateBps = Math.round(maxBitrateMbps * 1_000_000);
  const forceL1T1 = codec === 'AV1' || codec === 'VP9';
  for (const encoding of params.encodings) {
    encoding.maxBitrate = maxBitrateBps;
    encoding.maxFramerate = maxFramerate;
    if (forceL1T1) {
      // Force single-layer L1T1 so Windows MediaFoundation NVENC accepts hardware AV1/VP9
      (encoding as RTCRtpEncodingParameters & { scalabilityMode?: string }).scalabilityMode =
        'L1T1';
    }
  }
  params.degradationPreference = 'maintain-framerate';

  try {
    await videoSender.setParameters(params);
  } catch {
    if (!forceL1T1) throw new Error('Failed to set video sender parameters');
    for (const encoding of params.encodings) {
      delete (encoding as RTCRtpEncodingParameters & { scalabilityMode?: string }).scalabilityMode;
    }
    await videoSender.setParameters(params);
  }
}

export function calculateOptimalBitrateMbps(
  width: number,
  height: number,
  fps: 30 | 60,
  codec: VideoCodecMime,
): number {
  const totalPixels = width * height;
  let bitrate = 80;
  if (totalPixels <= 1920 * 1080) {
    bitrate = 35;
  } else if (totalPixels <= 2560 * 1440) {
    bitrate = 50;
  }

  if (codec === 'video/H264') bitrate *= 1.3;
  if (fps === 30) bitrate *= 0.65;

  return Math.min(100, Math.max(6, Math.round(bitrate)));
}

export function calculateBalancedBitrateMbps(baseMbps: number, peerCount: number): number {
  if (peerCount <= 1) return baseMbps;
  return Math.max(6, Math.min(baseMbps, Math.floor(100 / peerCount)));
}

export async function gatherCompleteSdp(
  pc: RTCPeerConnection,
  timeoutMs = 1200,
): Promise<RTCSessionDescriptionInit> {
  if (pc.iceGatheringState !== 'complete') {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onStateChange);
        resolve();
      };
      const onStateChange = () => {
        if (pc.iceGatheringState === 'complete') finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      pc.addEventListener('icegatheringstatechange', onStateChange);
    });
  }

  const desc = pc.localDescription;
  if (!desc || !desc.sdp) {
    throw new Error('Không thể thu thập SDP cục bộ (LocalDescription trống).');
  }
  return { type: desc.type, sdp: desc.sdp };
}
