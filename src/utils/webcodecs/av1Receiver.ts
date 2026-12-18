import {
  base64ToUint8,
  isNewerFrame,
  parsePacket,
  type CtrlMessage,
  type ParsedAv1Packet,
} from './protocol';

export interface Av1ReceiverStats {
  decodedFps: number;
  droppedFrames: number;
  lossEvents: number;
  queueSize: number;
  lastGoodFrameId: number;
  epoch: number;
  hasDecodedFrame: boolean;
}

interface PendingFrame {
  frameId: number;
  isKeyFrame: boolean;
  timestampUs: number;
  totalChunks: number;
  receivedCount: number;
  chunks: Array<Uint8Array | undefined>;
  firstSeenAt: number;
}

interface ReadyFrame {
  frameId: number;
  isKeyFrame: boolean;
  timestampUs: number;
  data: Uint8Array;
}

const KEYFRAME_REQ_COOLDOWN_MS = 400;

export async function probeAv1HwDecoder(
  width = 1920,
  height = 1080,
  fps = 60,
): Promise<boolean> {
  if (typeof VideoDecoder === 'undefined') return false;
  try {
    const res = await VideoDecoder.isConfigSupported({
      codec: 'av01.0.09M.08',
      codedWidth: width,
      codedHeight: height,
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true,
    });
    if (res.supported) return true;
    const high = await VideoDecoder.isConfigSupported({
      codec: fps >= 120 ? 'av01.0.12H.08' : 'av01.0.12M.08',
      codedWidth: width,
      codedHeight: height,
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true,
    });
    return Boolean(high.supported);
  } catch {
    return false;
  }
}

export class FrameAssembler {
  awaitingKeyFrame = true;
  lastDecodedFrameId = 0;
  hasDecodedAny = false;
  currentEpoch = 0;
  lossEvents = 0;

  private pending = new Map<number, PendingFrame>();
  private readyQueue: ReadyFrame[] = [];
  private lastKeyframeReqAt = 0;
  private rttMs: number | null = null;

  private readonly onFrameReady: (frame: ReadyFrame) => void;
  private readonly onRequestKeyframe: (reason: string) => void;

  constructor(
    onFrameReady: (frame: ReadyFrame) => void,
    onRequestKeyframe: (reason: string) => void,
  ) {
    this.onFrameReady = onFrameReady;
    this.onRequestKeyframe = onRequestKeyframe;
  }

  setEpoch(epoch: number): void {
    const normalized = epoch & 0xff;
    if (normalized === this.currentEpoch) return;
    this.currentEpoch = normalized;
    this.pending.clear();
    this.readyQueue = [];
    this.awaitingKeyFrame = true;
    this.hasDecodedAny = false;
  }

  updateRtt(rttMs: number | null): void {
    this.rttMs = rttMs;
  }

  private getAssemblyTimeoutMs(): number {
    if (this.rttMs === null || this.rttMs <= 0) return 50;
    return Math.min(80, Math.max(30, Math.round(this.rttMs * 0.5)));
  }

  private triggerKeyframeRequest(reason: string): void {
    const now = performance.now();
    if (now - this.lastKeyframeReqAt < KEYFRAME_REQ_COOLDOWN_MS) return;
    this.lastKeyframeReqAt = now;
    this.onRequestKeyframe(reason);
  }

  pushPacket(pkt: ParsedAv1Packet): void {
    if (pkt.epoch !== this.currentEpoch) return;
    if (this.hasDecodedAny && !isNewerFrame(pkt.frameId, this.lastDecodedFrameId)) {
      return;
    }
    if (this.awaitingKeyFrame && !pkt.isKeyFrame) {
      return;
    }

    let entry = this.pending.get(pkt.frameId);
    if (!entry) {
      entry = {
        frameId: pkt.frameId,
        isKeyFrame: pkt.isKeyFrame,
        timestampUs: pkt.timestampUs,
        totalChunks: pkt.totalChunks,
        receivedCount: 0,
        chunks: new Array<Uint8Array | undefined>(pkt.totalChunks),
        firstSeenAt: performance.now(),
      };
      this.pending.set(pkt.frameId, entry);
    }

    if (entry.chunks[pkt.chunkIdx] === undefined) {
      entry.chunks[pkt.chunkIdx] = pkt.payload;
      entry.receivedCount++;
    }

    if (entry.receivedCount === entry.totalChunks) {
      this.pending.delete(pkt.frameId);
      let totalLen = 0;
      for (const c of entry.chunks) totalLen += c?.byteLength ?? 0;
      const merged = new Uint8Array(totalLen);
      let offset = 0;
      for (const c of entry.chunks) {
        if (!c) continue;
        merged.set(c, offset);
        offset += c.byteLength;
      }

      this.readyQueue.push({
        frameId: entry.frameId,
        isKeyFrame: entry.isKeyFrame,
        timestampUs: entry.timestampUs,
        data: merged,
      });
      this.readyQueue.sort((a, b) => (isNewerFrame(a.frameId, b.frameId) ? 1 : -1));
      this.drainReadyQueue();
    } else if (this.pending.size > 4) {
      this.dropStuckDeltas('pending-overflow');
    }
  }

  checkTimeouts(): void {
    if (this.pending.size === 0) return;
    const now = performance.now();
    const timeoutMs = this.getAssemblyTimeoutMs();
    for (const entry of this.pending.values()) {
      if (now - entry.firstSeenAt > timeoutMs) {
        this.dropStuckDeltas('assembly-timeout');
        break;
      }
    }
  }

  private dropStuckDeltas(reason: string): void {
    let removed = false;
    for (const [id, entry] of this.pending.entries()) {
      if (!entry.isKeyFrame) {
        this.pending.delete(id);
        removed = true;
      }
    }
    this.readyQueue = this.readyQueue.filter((f) => f.isKeyFrame);
    if (removed || !this.awaitingKeyFrame) {
      this.awaitingKeyFrame = true;
      this.lossEvents++;
      this.triggerKeyframeRequest(reason);
    }
  }

  private drainReadyQueue(): void {
    while (this.readyQueue.length > 0) {
      // Jump to latest keyframe if one is queued
      let latestKfIdx = -1;
      for (let i = this.readyQueue.length - 1; i >= 0; i--) {
        if (this.readyQueue[i].isKeyFrame) {
          latestKfIdx = i;
          break;
        }
      }

      if (latestKfIdx >= 0) {
        const kf = this.readyQueue[latestKfIdx];
        this.readyQueue = this.readyQueue.slice(latestKfIdx + 1);
        this.awaitingKeyFrame = false;
        this.hasDecodedAny = true;
        this.lastDecodedFrameId = kf.frameId;
        this.onFrameReady(kf);
        continue;
      }

      if (this.awaitingKeyFrame) {
        this.readyQueue = [];
        break;
      }

      const next = this.readyQueue[0];
      const expectedNext = (this.lastDecodedFrameId + 1) >>> 0;
      if (next.frameId === expectedNext) {
        this.readyQueue.shift();
        this.lastDecodedFrameId = next.frameId;
        this.onFrameReady(next);
      } else if (!isNewerFrame(next.frameId, expectedNext)) {
        this.readyQueue.shift();
      } else {
        break;
      }
    }
  }

  resetToKeyframe(reason: string): void {
    this.pending.clear();
    this.readyQueue = [];
    this.awaitingKeyFrame = true;
    this.triggerKeyframeRequest(reason);
  }
}

export interface Av1ReceiverOptions {
  ctrlDc: RTCDataChannel;
  videoDc: RTCDataChannel;
  getCanvas: () => HTMLCanvasElement | null;
  onFirstFrame?: () => void;
  onStats?: (stats: Av1ReceiverStats) => void;
}

export class Av1Receiver {
  private readonly ctrlDc: RTCDataChannel;
  private readonly videoDc: RTCDataChannel;
  private readonly getCanvas: () => HTMLCanvasElement | null;
  private readonly onFirstFrame?: () => void;
  private readonly onStats?: (stats: Av1ReceiverStats) => void;

  private decoder: VideoDecoder | null = null;
  private lastAv1Config: Extract<CtrlMessage, { type: 'av1-config' }> | null = null;
  private assembler: FrameAssembler;
  private latestFrame: VideoFrame | null = null;
  private rafId: number | null = null;
  private timeoutTimer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;

  private decodedInWindow = 0;
  private droppedFrames = 0;
  private lossEventsInWindow = 0;
  private hasDecodedFrame = false;
  private disposed = false;

  constructor(options: Av1ReceiverOptions) {
    this.ctrlDc = options.ctrlDc;
    this.videoDc = options.videoDc;
    this.getCanvas = options.getCanvas;
    this.onFirstFrame = options.onFirstFrame;
    this.onStats = options.onStats;

    this.videoDc.binaryType = 'arraybuffer';

    this.assembler = new FrameAssembler(
      (ready) => this.decodeReadyFrame(ready),
      (reason) => this.sendKeyframeRequest(reason),
    );

    this.videoDc.onmessage = (event) => {
      if (this.disposed || !(event.data instanceof ArrayBuffer)) return;
      const pkt = parsePacket(event.data);
      if (pkt) {
        this.assembler.pushPacket(pkt);
      }
    };

    this.timeoutTimer = setInterval(() => {
      if (!this.disposed) this.assembler.checkTimeouts();
    }, 15);

    this.statsTimer = setInterval(() => {
      if (this.disposed) return;
      const stats: Av1ReceiverStats = {
        decodedFps: this.decodedInWindow,
        droppedFrames: this.droppedFrames,
        lossEvents: this.lossEventsInWindow,
        queueSize: this.decoder?.decodeQueueSize ?? 0,
        lastGoodFrameId: this.assembler.lastDecodedFrameId,
        epoch: this.assembler.currentEpoch,
        hasDecodedFrame: this.hasDecodedFrame,
      };
      this.onStats?.(stats);
      this.sendCtrl({
        type: 'receiver-stats',
        lossEvents: this.lossEventsInWindow,
        decodedFps: stats.decodedFps,
        droppedFrames: stats.droppedFrames,
        queueSize: stats.queueSize,
        lastGoodFrameId: stats.lastGoodFrameId,
      });
      this.decodedInWindow = 0;
      this.lossEventsInWindow = 0;
    }, 1000);

    this.startRenderLoop();
  }

  private createDecoder(): void {
    if (this.decoder && this.decoder.state !== 'closed') {
      try {
        this.decoder.close();
      } catch {
        // Ignore close error
      }
    }

    this.decoder = new VideoDecoder({
      output: (frame) => {
        if (this.disposed) {
          frame.close();
          return;
        }
        this.decodedInWindow++;
        if (!this.hasDecodedFrame) {
          this.hasDecodedFrame = true;
          this.onFirstFrame?.();
        }
        if (this.latestFrame) {
          this.latestFrame.close();
          this.droppedFrames++;
        }
        this.latestFrame = frame;
      },
      error: () => {
        if (this.disposed) return;
        this.lossEventsInWindow++;
        this.createDecoder();
        if (this.lastAv1Config) {
          this.configureDecoder(this.lastAv1Config);
        }
        this.assembler.resetToKeyframe('decoder-error');
      },
    });
  }

  private configureDecoder(cfg: Extract<CtrlMessage, { type: 'av1-config' }>): void {
    if (!this.decoder || this.decoder.state === 'closed') {
      this.createDecoder();
    }
    if (!this.decoder) return;
    try {
      this.decoder.configure({
        codec: cfg.codec,
        codedWidth: cfg.width,
        codedHeight: cfg.height,
        description: cfg.description ? base64ToUint8(cfg.description) : undefined,
        hardwareAcceleration: 'prefer-hardware',
        optimizeForLatency: true,
      });
    } catch {
      this.sendKeyframeRequest('configure-failed');
    }
  }

  handleCtrlMessage(msg: CtrlMessage): void {
    if (this.disposed || msg.type !== 'av1-config') return;
    this.lastAv1Config = msg;
    this.assembler.setEpoch(msg.epoch);
    this.configureDecoder(msg);
  }

  updateRtt(rttMs: number | null): void {
    this.assembler.updateRtt(rttMs);
  }

  getHasDecodedFrame(): boolean {
    return this.hasDecodedFrame;
  }

  private decodeReadyFrame(ready: ReadyFrame): void {
    if (!this.decoder || this.decoder.state !== 'configured') return;
    try {
      this.decoder.decode(
        new EncodedVideoChunk({
          type: ready.isKeyFrame ? 'key' : 'delta',
          timestamp: ready.timestampUs,
          data: ready.data,
        }),
      );
    } catch {
      this.lossEventsInWindow++;
      this.assembler.resetToKeyframe('decode-throw');
    }
  }

  private sendCtrl(msg: CtrlMessage): void {
    if (this.ctrlDc.readyState !== 'open') return;
    try {
      this.ctrlDc.send(JSON.stringify(msg));
    } catch {
      // Ignore transient ctrl send error
    }
  }

  private sendKeyframeRequest(reason: string): void {
    this.lossEventsInWindow++;
    this.sendCtrl({ type: 'request-keyframe', reason });
  }

  private startRenderLoop(): void {
    const draw = () => {
      if (this.disposed) return;
      const frame = this.latestFrame;
      if (frame) {
        this.latestFrame = null;
        try {
          const canvas = this.getCanvas();
          if (canvas) {
            const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
            if (ctx) {
              if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
                canvas.width = frame.displayWidth;
                canvas.height = frame.displayHeight;
              }
              ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
            }
          }
        } finally {
          frame.close();
        }
      }
      this.rafId = requestAnimationFrame(draw);
    };
    this.rafId = requestAnimationFrame(draw);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.timeoutTimer !== null) {
      clearInterval(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.latestFrame) {
      this.latestFrame.close();
      this.latestFrame = null;
    }
    if (this.decoder && this.decoder.state !== 'closed') {
      try {
        this.decoder.close();
      } catch {
        // Ignore close error
      }
    }
    this.decoder = null;
    this.videoDc.onmessage = null;
  }
}
