import { GLOBAL_MAX_BITRATE_BPS } from '../webrtc';
import {
  chunkEncodedFrame,
  uint8ToBase64,
  type CtrlMessage,
} from './protocol';

declare class MediaStreamTrackProcessor {
  constructor(init: { track: MediaStreamTrack });
  readonly readable: ReadableStream<VideoFrame>;
}

export interface Av1SenderStats {
  fps: number;
  bitrateMbps: number;
  encodeQueueSize: number;
  kfRequests: number;
  epoch: number;
  codec: string;
}

export interface Av1SenderOptions {
  videoTrack: MediaStreamTrack;
  ctrlDc: RTCDataChannel;
  videoDc: RTCDataChannel;
  targetFps: number;
  maxBitrateBps: number;
  onStats?: (stats: Av1SenderStats) => void;
}

const HIGH_BUFFER_BYTES = 256 * 1024;
const LOW_BUFFER_BYTES = 64 * 1024;
const MIN_BITRATE_BPS = 2_000_000;
const RECONFIGURE_COOLDOWN_MS = 1800;
const KEYFRAME_COOLDOWN_MS = 400;

function buildCandidateAv1Codecs(
  width: number,
  height: number,
  bitrateBps: number,
): string[] {
  const highTier = width * height > 1920 * 1080 || bitrateBps >= 50_000_000;
  if (highTier) {
    return ['av01.0.13H.08', 'av01.0.12H.08', 'av01.0.13M.08', 'av01.0.12M.08', 'av01.0.09M.08'];
  }
  return ['av01.0.09M.08', 'av01.0.12M.08', 'av01.0.13M.08'];
}

export async function probeAv1HwEncoder(
  width: number,
  height: number,
  fps: number,
  bitrateBps: number,
): Promise<string | null> {
  if (
    typeof VideoEncoder === 'undefined' ||
    typeof MediaStreamTrackProcessor === 'undefined'
  ) {
    return null;
  }

  const targetFps = fps === 30 ? 30 : 60;
  const targetBitrate = Math.min(GLOBAL_MAX_BITRATE_BPS, Math.max(MIN_BITRATE_BPS, bitrateBps));
  const candidates = buildCandidateAv1Codecs(width, height, targetBitrate);
  for (const codec of candidates) {
    try {
      const support = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate: targetBitrate,
        framerate: targetFps,
        latencyMode: 'realtime',
        bitrateMode: 'constant',
        hardwareAcceleration: 'prefer-hardware',
      });
      if (support.supported) {
        return codec;
      }
    } catch {
      // Try next AV1 level/tier
    }
  }
  return null;
}

export class Av1Sender {
  private readonly videoTrack: MediaStreamTrack;
  private readonly ctrlDc: RTCDataChannel;
  private readonly videoDc: RTCDataChannel;
  private readonly targetFps: number;
  private maxBitrateBps: number;
  private readonly onStats?: (stats: Av1SenderStats) => void;

  private encoder: VideoEncoder | null = null;
  private reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  private disposed = false;

  private codec = 'av01.0.09M.08';
  private width = 1920;
  private height = 1080;
  private currentBitrateBps: number;

  private frameId = 0;
  private epoch = 0;
  private forceNextKeyFrame = true;
  private lastKeyFrameAt = 0;
  private lastReconfigureAt = 0;
  private lastConfigSignature = '';
  private lastSentConfig: Extract<CtrlMessage, { type: 'av1-config' }> | null = null;

  private cleanAimdCycles = 0;
  private baselineRttMs: number | null = null;
  private latestRttMs: number | null = null;

  private encodedFramesInWindow = 0;
  private encodedBytesInWindow = 0;
  private kfRequests = 0;
  private statsTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: Av1SenderOptions) {
    this.videoTrack = options.videoTrack;
    this.ctrlDc = options.ctrlDc;
    this.videoDc = options.videoDc;
    this.targetFps = options.targetFps === 30 ? 30 : 60;
    this.maxBitrateBps = Math.min(GLOBAL_MAX_BITRATE_BPS, Math.max(MIN_BITRATE_BPS, options.maxBitrateBps));
    this.currentBitrateBps = Math.min(
      this.maxBitrateBps,
      Math.max(MIN_BITRATE_BPS, Math.round(this.maxBitrateBps * 0.65)),
    );
    this.onStats = options.onStats;

    this.videoDc.binaryType = 'arraybuffer';
    this.videoDc.bufferedAmountLowThreshold = LOW_BUFFER_BYTES;
  }

  async start(): Promise<void> {
    const settings = this.videoTrack.getSettings();
    this.width = settings.width || 1920;
    this.height = settings.height || 1080;

    const probed = await probeAv1HwEncoder(
      this.width,
      this.height,
      this.targetFps,
      this.currentBitrateBps,
    );
    if (!probed) {
      throw new Error('AV1 hardware encoder is not supported.');
    }
    this.codec = probed;

    this.encoder = new VideoEncoder({
      output: (chunk, metadata) => this.handleEncodedChunk(chunk, metadata),
      error: () => {
        if (!this.disposed) {
          this.forceNextKeyFrame = true;
        }
      },
    });

    this.configureEncoder(this.width, this.height, this.currentBitrateBps);

    this.statsTimer = setInterval(() => {
      this.onStats?.({
        fps: this.encodedFramesInWindow,
        bitrateMbps: Number(((this.encodedBytesInWindow * 8) / 1_000_000).toFixed(2)),
        encodeQueueSize: this.encoder?.encodeQueueSize ?? 0,
        kfRequests: this.kfRequests,
        epoch: this.epoch,
        codec: this.codec,
      });
      this.encodedFramesInWindow = 0;
      this.encodedBytesInWindow = 0;
    }, 1000);

    const processor = new MediaStreamTrackProcessor({ track: this.videoTrack });
    this.reader = processor.readable.getReader();
    void this.pumpFrames();
  }

  private configureEncoder(width: number, height: number, bitrateBps: number): void {
    if (!this.encoder || this.encoder.state === 'closed') return;
    this.width = width;
    this.height = height;
    this.currentBitrateBps = bitrateBps;
    this.lastReconfigureAt = performance.now();

    this.encoder.configure({
      codec: this.codec,
      width,
      height,
      bitrate: bitrateBps,
      framerate: this.targetFps,
      latencyMode: 'realtime',
      bitrateMode: 'constant',
      hardwareAcceleration: 'prefer-hardware',
    });
  }

  private async pumpFrames(): Promise<void> {
    if (!this.reader) return;
    try {
      while (!this.disposed) {
        const { done, value: frame } = await this.reader.read();
        if (done || !frame) break;

        try {
          if (this.disposed || !this.encoder || this.encoder.state !== 'configured') {
            continue;
          }

          if (frame.codedWidth !== this.width || frame.codedHeight !== this.height) {
            this.configureEncoder(frame.codedWidth, frame.codedHeight, this.currentBitrateBps);
            this.forceNextKeyFrame = true;
          }

          if (this.encoder.encodeQueueSize > 2) {
            continue;
          }

          const now = performance.now();
          const periodicKf = this.frameId % (this.targetFps * 12) === 0;
          const isKeyFrame =
            this.frameId === 0 ||
            this.forceNextKeyFrame ||
            periodicKf;

          if (!isKeyFrame && this.videoDc.bufferedAmount > HIGH_BUFFER_BYTES) {
            this.forceNextKeyFrame = true;
            continue;
          }

          if (isKeyFrame) {
            this.forceNextKeyFrame = false;
            this.lastKeyFrameAt = now;
          }

          this.encoder.encode(frame, { keyFrame: isKeyFrame });
        } finally {
          frame.close();
        }
      }
    } catch {
      // Track ended or reader cancelled during dispose
    }
  }

  private handleEncodedChunk(chunk: EncodedVideoChunk, metadata?: EncodedVideoChunkMetadata): void {
    if (this.disposed || this.videoDc.readyState !== 'open') return;

    const decoderConfig = metadata?.decoderConfig;
    if (decoderConfig) {
      let descBytes: Uint8Array | undefined;
      if (decoderConfig.description) {
        descBytes = ArrayBuffer.isView(decoderConfig.description)
          ? new Uint8Array(
              decoderConfig.description.buffer,
              decoderConfig.description.byteOffset,
              decoderConfig.description.byteLength,
            )
          : new Uint8Array(decoderConfig.description);
      }
      const descB64 = descBytes ? uint8ToBase64(descBytes) : undefined;
      const sig = `${decoderConfig.codec}|${decoderConfig.codedWidth ?? this.width}x${decoderConfig.codedHeight ?? this.height}|${descB64 ?? ''}`;

      if (sig !== this.lastConfigSignature) {
        this.lastConfigSignature = sig;
        this.epoch = (this.epoch + 1) & 0xff;
        const cfgMsg: Extract<CtrlMessage, { type: 'av1-config' }> = {
          type: 'av1-config',
          epoch: this.epoch,
          codec: decoderConfig.codec || this.codec,
          width: decoderConfig.codedWidth ?? this.width,
          height: decoderConfig.codedHeight ?? this.height,
          description: descB64,
        };
        this.lastSentConfig = cfgMsg;
        this.sendCtrl(cfgMsg);
      }
    } else if (!this.lastSentConfig) {
      this.epoch = (this.epoch + 1) & 0xff;
      const cfgMsg: Extract<CtrlMessage, { type: 'av1-config' }> = {
        type: 'av1-config',
        epoch: this.epoch,
        codec: this.codec,
        width: this.width,
        height: this.height,
      };
      this.lastSentConfig = cfgMsg;
      this.sendCtrl(cfgMsg);
    }

    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);

    const id = this.frameId >>> 0;
    this.frameId = (this.frameId + 1) >>> 0;
    const isKey = chunk.type === 'key';
    const packets = chunkEncodedFrame(bytes, id, chunk.timestamp, isKey, this.epoch);

    for (const pkt of packets) {
      if (this.videoDc.readyState !== 'open') break;
      try {
        this.videoDc.send(pkt as unknown as ArrayBuffer);
      } catch {
        this.forceNextKeyFrame = true;
        break;
      }
    }

    this.encodedFramesInWindow++;
    this.encodedBytesInWindow += bytes.byteLength;
  }

  private sendCtrl(msg: CtrlMessage): void {
    if (this.ctrlDc.readyState !== 'open') return;
    try {
      this.ctrlDc.send(JSON.stringify(msg));
    } catch {
      // Ignore transient control channel errors
    }
  }

  resendConfigAndKeyframe(): void {
    if (this.lastSentConfig) {
      this.sendCtrl(this.lastSentConfig);
    }
    this.requestKeyframe();
  }

  requestKeyframe(): void {
    const now = performance.now();
    if (now - this.lastKeyFrameAt < KEYFRAME_COOLDOWN_MS) return;
    this.kfRequests++;
    this.forceNextKeyFrame = true;
  }

  setMaxBitrateCap(capBps: number): void {
    const nextCap = Math.min(GLOBAL_MAX_BITRATE_BPS, Math.max(MIN_BITRATE_BPS, Math.round(capBps)));
    if (nextCap === this.maxBitrateBps) return;
    this.maxBitrateBps = nextCap;
    if (this.currentBitrateBps > nextCap) {
      this.configureEncoder(this.width, this.height, nextCap);
    }
  }

  updateRtt(rttMs: number | null): void {
    if (rttMs === null || rttMs <= 0) return;
    this.latestRttMs = rttMs;
    if (this.baselineRttMs === null || rttMs < this.baselineRttMs) {
      this.baselineRttMs = rttMs;
    }
  }

  handleCtrlMessage(msg: CtrlMessage): void {
    if (msg.type === 'request-keyframe') {
      this.requestKeyframe();
      return;
    }
    if (msg.type !== 'receiver-stats') return;

    const rttSpike =
      this.latestRttMs !== null &&
      this.baselineRttMs !== null &&
      this.latestRttMs > this.baselineRttMs * 1.5;
    const congested =
      msg.lossEvents > 0 || this.videoDc.bufferedAmount > HIGH_BUFFER_BYTES || rttSpike;

    let nextBitrate = this.currentBitrateBps;
    if (congested) {
      this.cleanAimdCycles = 0;
      nextBitrate = Math.max(MIN_BITRATE_BPS, Math.round(this.currentBitrateBps * 0.8));
    } else if (this.videoDc.bufferedAmount === 0) {
      this.cleanAimdCycles++;
      if (this.cleanAimdCycles >= 4) {
        this.cleanAimdCycles = 0;
        nextBitrate = Math.min(this.maxBitrateBps, Math.round(this.currentBitrateBps * 1.1));
      }
    }

    const now = performance.now();
    if (
      nextBitrate !== this.currentBitrateBps &&
      now - this.lastReconfigureAt >= RECONFIGURE_COOLDOWN_MS
    ) {
      this.configureEncoder(this.width, this.height, nextBitrate);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    void this.reader?.cancel().catch(() => {});
    this.reader = null;
    if (this.encoder && this.encoder.state !== 'closed') {
      try {
        this.encoder.close();
      } catch {
        // Ignore close error
      }
    }
    this.encoder = null;
  }
}
