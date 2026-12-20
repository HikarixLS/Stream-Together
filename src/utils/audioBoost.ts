export interface AudioBooster {
  attachStream: (stream: MediaStream | null) => void;
  setVolume: (percent: number) => void;
  resume: () => Promise<boolean>;
  getState: () => AudioContextState | null;
  dispose: () => void;
}

export function createAudioBooster(initialVolumePercent = 100): AudioBooster {
  let ctx: AudioContext | null = null;
  let gainNode: GainNode | null = null;
  let compressor: DynamicsCompressorNode | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let currentTrackKey = '';
  let targetPercent = clampPercent(initialVolumePercent);

  function clampPercent(percent: number): number {
    if (!Number.isFinite(percent)) return 100;
    return Math.min(400, Math.max(0, percent));
  }

  function ensureGraph(): AudioContext | null {
    if (typeof AudioContext === 'undefined') return null;
    if (!ctx || ctx.state === 'closed') {
      ctx = new AudioContext();
      gainNode = ctx.createGain();
      gainNode.gain.value = targetPercent / 100;

      // Soft limiter to prevent clipping when boosted above 100%
      compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -6;
      compressor.knee.value = 12;
      compressor.ratio.value = 12;
      compressor.attack.value = 0.003;
      compressor.release.value = 0.25;

      gainNode.connect(compressor);
      compressor.connect(ctx.destination);
    }
    return ctx;
  }

  function disconnectSource(): void {
    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch {
        // Ignore disconnect errors on closed nodes
      }
      sourceNode = null;
    }
    currentTrackKey = '';
  }

  function attachStream(stream: MediaStream | null): void {
    const audioTracks = stream?.getAudioTracks().filter((t) => t.readyState !== 'ended') ?? [];
    if (audioTracks.length === 0) {
      disconnectSource();
      return;
    }

    const nextKey = audioTracks.map((t) => t.id).sort().join(',');
    if (nextKey === currentTrackKey && sourceNode) return;

    const audioCtx = ensureGraph();
    if (!audioCtx || !gainNode) return;

    disconnectSource();
    try {
      sourceNode = audioCtx.createMediaStreamSource(new MediaStream(audioTracks));
      sourceNode.connect(gainNode);
      currentTrackKey = nextKey;
    } catch {
      sourceNode = null;
      currentTrackKey = '';
    }
  }

  function setVolume(percent: number): void {
    targetPercent = clampPercent(percent);
    if (ctx && gainNode && ctx.state !== 'closed') {
      gainNode.gain.setTargetAtTime(targetPercent / 100, ctx.currentTime, 0.015);
    }
  }

  async function resume(): Promise<boolean> {
    const audioCtx = ensureGraph();
    if (!audioCtx) return false;
    if (audioCtx.state === 'suspended') {
      try {
        await audioCtx.resume();
      } catch {
        return false;
      }
    }
    return audioCtx.state === 'running';
  }

  function getState(): AudioContextState | null {
    return ctx ? ctx.state : null;
  }

  function dispose(): void {
    disconnectSource();
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => {});
    }
    ctx = null;
    gainNode = null;
    compressor = null;
  }

  return {
    attachStream,
    setVolume,
    resume,
    getState,
    dispose,
  };
}
