export interface PreviewRecoveryState {
  readyState: number;
  paused: boolean;
  videoWidth: number;
  videoHeight: number;
  error: string | null;
}

/**
 * Attach ONLY the video tracks of `stream` to the host's muted local preview
 * element (never attaches audio, never stops/modifies the original tracks).
 * If a live track stays paused or 0x0 after play(), retries once and logs a warning.
 */
export async function attachLocalPreviewVideo(
  el: HTMLVideoElement | null,
  stream: MediaStream | null,
  options?: { retryDelayMs?: number },
): Promise<boolean> {
  if (!el) return false;

  const videoTracks =
    stream?.getVideoTracks().filter((t) => t.readyState !== 'ended') ?? [];
  if (!stream || videoTracks.length === 0) {
    el.srcObject = null;
    return false;
  }

  const buildPreviewStream = () => new MediaStream(videoTracks);
  el.muted = true;
  el.volume = 0;
  el.autoplay = true;
  el.playsInline = true;
  el.srcObject = buildPreviewStream();

  const tryPlay = async () => {
    try {
      await el.play();
    } catch {
      // Autoplay / abort fallback handled by single retry below
    }
  };

  await tryPlay();

  const hasLiveTrack = videoTracks.some((t) => t.readyState === 'live');
  if (hasLiveTrack && (el.paused || el.videoWidth === 0)) {
    const delay = options?.retryDelayMs ?? 150;
    if (delay > 0) {
      await new Promise((r) => setTimeout(r, delay));
    }
    if (el.paused || el.videoWidth === 0) {
      const state: PreviewRecoveryState = {
        readyState: el.readyState,
        paused: el.paused,
        videoWidth: el.videoWidth,
        videoHeight: el.videoHeight,
        error: el.error?.message ?? null,
      };
      console.warn('[LocalPreview] retrying host preview', state);
      el.muted = true;
      el.volume = 0;
      el.srcObject = buildPreviewStream();
      await tryPlay();
    }
  }

  return true;
}
