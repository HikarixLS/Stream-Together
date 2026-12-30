<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import StatsPanel from '../components/StatsPanel.vue';
import ThemeToggle from '../components/ThemeToggle.vue';
import { isHostRoomFlag, useStreamStore } from '../stores/useStreamStore';
import { createAudioBooster } from '../utils/audioBoost';
import { attachLocalPreviewVideo } from '../utils/localPreview';
import {
  getAvailableVideoCodecs,
  normalizeStreamFps,
  supportsScreenCapture,
  type StreamFps,
  type VideoCodecChoice,
} from '../utils/webrtc';

const HOST_SETTINGS_KEY = 'st-host-settings';
const VIEWER_VOLUME_KEY = 'st-viewer-volume';
const CURSOR_HIDE_DELAY_MS = 2000;
const HEARTBEAT_STALE_MS = 15000;

const route = useRoute();
const router = useRouter();
const streamStore = useStreamStore();

const availableCodecs = getAvailableVideoCodecs();
const canBroadcast = supportsScreenCapture();

function loadHostSettings(): { codec: VideoCodecChoice; fps: StreamFps; captureAudio: boolean } {
  try {
    const raw = localStorage.getItem(HOST_SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as {
        codec?: unknown;
        fps?: unknown;
        captureAudio?: unknown;
      };
      const rawCodec = typeof parsed.codec === 'string' ? parsed.codec.toLowerCase() : 'auto';
      const codec: VideoCodecChoice =
        rawCodec === 'h265' || rawCodec === 'h264' || rawCodec === 'av1' || rawCodec === 'vp9'
          ? rawCodec
          : 'auto';
      return {
        codec,
        fps: normalizeStreamFps(parsed.fps),
        captureAudio: typeof parsed.captureAudio === 'boolean' ? parsed.captureAudio : true,
      };
    }
  } catch {
    // Ignore corrupted storage
  }
  return { codec: 'auto', fps: 60, captureAudio: true };
}

function saveHostSettings(): void {
  try {
    localStorage.setItem(
      HOST_SETTINGS_KEY,
      JSON.stringify({
        codec: hostCodec.value,
        fps: hostFps.value,
        captureAudio: hostCaptureAudio.value,
      }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

function loadViewerVolume(): number {
  try {
    const raw = localStorage.getItem(VIEWER_VOLUME_KEY);
    if (raw !== null) {
      const num = Number(raw);
      if (Number.isFinite(num)) {
        return Math.min(400, Math.max(0, Math.round(num)));
      }
    }
  } catch {
    // Ignore storage errors
  }
  return 100;
}

function saveViewerVolume(val: number): void {
  try {
    localStorage.setItem(VIEWER_VOLUME_KEY, String(Math.round(val)));
  } catch {
    // Ignore storage errors
  }
}

const initialHostSettings = loadHostSettings();
const hostCodec = ref<VideoCodecChoice>(initialHostSettings.codec);
const hostFps = ref<StreamFps>(initialHostSettings.fps);
const hostCaptureAudio = ref<boolean>(initialHostSettings.captureAudio);
const showSettings = ref<boolean>(false);
const startingBroadcast = ref<boolean>(false);
const hostUiError = ref<string | null>(null);

const videoRef = ref<HTMLVideoElement | null>(null);
const canvasRef = ref<HTMLCanvasElement | null>(null);
const audioRef = ref<HTMLAudioElement | null>(null);
const playerContainerRef = ref<HTMLElement | null>(null);

const showStats = ref<boolean>(true);
const copiedInvite = ref<boolean>(false);

const volumePercent = ref<number>(loadViewerVolume());
const lastNonZeroVolume = ref<number>(volumePercent.value > 0 ? volumePercent.value : 100);
const needsAudioUnlock = ref<boolean>(false);

const isFullscreen = ref<boolean>(false);
const cursorHidden = ref<boolean>(false);
let cursorHideTimer: ReturnType<typeof setTimeout> | null = null;

const audioBooster = createAudioBooster(volumePercent.value);

const routeRoomId = computed(() => String(route.params.id ?? '').trim().toLowerCase());
const isHostSession = computed(
  () => streamStore.isBroadcaster || isHostRoomFlag(routeRoomId.value),
);

const selectedCodecOption = computed(
  () => availableCodecs.find((c) => c.codec === hostCodec.value) ?? availableCodecs[0],
);

const showWebCodecsCanvas = computed(
  () => streamStore.isViewer && streamStore.activeMode === 'webcodecs-av1',
);
const activeStream = computed(() =>
  streamStore.isBroadcaster ? streamStore.localStream : streamStore.remoteStream,
);
const hasMediaSignal = computed(() => {
  if (showWebCodecsCanvas.value) {
    return streamStore.status === 'live';
  }
  return Boolean(activeStream.value);
});

const displayFps = computed(() => normalizeStreamFps(streamStore.meta?.fps ?? hostFps.value));
const codecBadgeLabel = computed(() => {
  const c = streamStore.meta?.codec ?? (isHostSession.value ? hostCodec.value : undefined);
  if (!c) return 'Auto';
  if (c === 'h265') return 'HEVC';
  if (c === 'h264') return 'H.264';
  if (c === 'auto') return 'Auto';
  return c.toUpperCase();
});

const shareUrl = computed(() => {
  const basePath = `${window.location.origin}${window.location.pathname}`;
  return `${basePath}#/room/${routeRoomId.value}`;
});

const isHostEnded = computed(() => {
  if (!streamStore.isViewer) return false;
  if (streamStore.hostState !== 'ended') return false;
  if (!streamStore.lastHostHeartbeat) return true;
  return Date.now() - streamStore.lastHostHeartbeat > HEARTBEAT_STALE_MS;
});

const statusLabel = computed(() => {
  if (streamStore.status === 'live') return 'LIVE';
  if (isHostSession.value) return 'ĐANG CHỜ';
  if (isHostEnded.value) return 'ĐÃ KẾT THÚC';
  if (streamStore.hostState === 'waiting') return 'ĐANG CHỜ';
  return 'ĐANG KẾT NỐI';
});

const showIceBadge = computed(
  () =>
    !isHostEnded.value &&
    !(isHostSession.value && streamStore.status !== 'live') &&
    (!hasMediaSignal.value ||
      streamStore.status !== 'live' ||
      (streamStore.isViewer &&
        streamStore.iceState !== 'connected' &&
        streamStore.iceState !== 'completed')),
);

const waitingMessage = computed(() => {
  if (isHostEnded.value) {
    return 'Chủ phòng đã kết thúc phiên phát — sẽ tự kết nối lại khi phát lại...';
  }
  if (streamStore.errorMessage) return streamStore.errorMessage;
  if (streamStore.hostState === 'waiting') {
    if (
      streamStore.isViewer &&
      (streamStore.iceState === 'connected' || streamStore.iceState === 'completed')
    ) {
      return 'Đã kết nối — đang chờ chủ phòng chia sẻ màn hình';
    }
    return 'Đang chờ chủ phòng bắt đầu phát...';
  }
  if (streamStore.hostState === 'live' && !hasMediaSignal.value) {
    return 'Đang kết nối luồng video...';
  }
  return 'Đang chờ chủ phòng bắt đầu phát...';
});

const showHostSettingsPanel = computed(
  () =>
    !isFullscreen.value &&
    isHostSession.value &&
    (streamStore.status !== 'live' || showSettings.value),
);

const volumeTrackStyle = computed(() => {
  const ratio = Math.min(100, Math.max(0, (volumePercent.value / 400) * 100));
  const normalEnd = Math.min(ratio, 25);
  if (ratio <= 25) {
    return {
      background: `linear-gradient(to right, var(--accent) 0%, var(--accent) ${normalEnd}%, var(--track-bg) ${normalEnd}%, var(--track-bg) 100%)`,
    };
  }
  return {
    background: `linear-gradient(to right, var(--accent) 0%, var(--accent) 25%, var(--warn) 25%, var(--warn) ${ratio}%, var(--track-bg) ${ratio}%, var(--track-bg) 100%)`,
  };
});

async function attachMediaElement(
  el: HTMLMediaElement | null,
  stream: MediaStream | null,
): Promise<void> {
  if (!el) return;

  if (streamStore.isBroadcaster) {
    if (el === videoRef.value) {
      await attachLocalPreviewVideo(el as HTMLVideoElement, stream);
    } else {
      el.srcObject = null;
    }
    return;
  }

  if (!stream) {
    el.srcObject = null;
    if (el === videoRef.value) {
      audioBooster.attachStream(null);
      needsAudioUnlock.value = false;
    }
    return;
  }

  // Always wrap remote stream in a fresh MediaStream on attach so Chromium restarts play() cleanly
  el.srcObject = new MediaStream(stream.getTracks());
  // Keep media element muted on Chromium so WebRTC still decodes audio while AudioContext outputs boosted audio
  el.muted = true;
  el.volume = 0;

  try {
    await el.play();
  } catch {
    // Video play fallback; handled on next user gesture
  }

  audioBooster.attachStream(stream);
  audioBooster.setVolume(volumePercent.value);
  const hasAudio = stream.getAudioTracks().length > 0;
  if (hasAudio && volumePercent.value > 0) {
    const running = await audioBooster.resume();
    needsAudioUnlock.value = !running;
  } else {
    needsAudioUnlock.value = false;
  }
}

async function handleUnlockAudio(): Promise<void> {
  const running = await audioBooster.resume();
  audioBooster.setVolume(volumePercent.value);
  if (running) {
    needsAudioUnlock.value = false;
  }
}

function applyVolume(nextRaw: number, snap = false): void {
  let next = Math.min(400, Math.max(0, Math.round(nextRaw)));
  if (snap && next >= 95 && next <= 105) {
    next = 100;
  }
  volumePercent.value = next;
  if (next > 0) {
    lastNonZeroVolume.value = next;
  }
  audioBooster.setVolume(next);
  saveViewerVolume(next);
  void audioBooster.resume().then((running) => {
    if (running) needsAudioUnlock.value = false;
  });
}

function handleVolumeInput(event: Event): void {
  const input = event.target as HTMLInputElement;
  applyVolume(Number(input.value), true);
}

function handleVolumeWheel(event: WheelEvent): void {
  event.preventDefault();
  const delta = event.deltaY < 0 ? 10 : -10;
  applyVolume(volumePercent.value + delta, false);
}

function toggleMute(): void {
  if (volumePercent.value > 0) {
    lastNonZeroVolume.value = volumePercent.value;
    applyVolume(0, false);
  } else {
    applyVolume(lastNonZeroVolume.value || 100, false);
  }
}

function handleGlobalGesture(): void {
  if (streamStore.isViewer && audioBooster.getState() === 'suspended' && volumePercent.value > 0) {
    void handleUnlockAudio();
  }
}

function handleHostCodecChange(codec: VideoCodecChoice): void {
  hostCodec.value = codec;
  saveHostSettings();
  if (streamStore.isBroadcaster && streamStore.status !== 'live') {
    void streamStore.updateHostMeta(codec, hostFps.value);
  }
}

function handleHostFpsChange(fps: StreamFps): void {
  hostFps.value = fps;
  saveHostSettings();
  if (streamStore.isBroadcaster && streamStore.status !== 'live') {
    void streamStore.updateHostMeta(hostCodec.value, fps);
  }
}

async function handleStartBroadcast(): Promise<void> {
  if (startingBroadcast.value || !canBroadcast) return;
  hostUiError.value = null;
  startingBroadcast.value = true;
  saveHostSettings();
  try {
    await streamStore.startBroadcast({
      codec: hostCodec.value,
      fps: hostFps.value,
      captureAudio: hostCaptureAudio.value,
      customRoomId: routeRoomId.value,
    });
    showSettings.value = false;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'NotAllowedError') {
      hostUiError.value = 'Bạn đã hủy chọn cửa sổ/màn hình chia sẻ.';
    } else {
      hostUiError.value =
        err instanceof Error ? err.message : 'Không thể bắt đầu chia sẻ màn hình.';
    }
  } finally {
    startingBroadcast.value = false;
  }
}

async function handleStopBroadcastStayInRoom(): Promise<void> {
  await streamStore.stopBroadcast({ stayInRoom: true });
  showSettings.value = true;
}

async function copyInviteLink(): Promise<void> {
  try {
    await navigator.clipboard.writeText(shareUrl.value);
    copiedInvite.value = true;
    setTimeout(() => {
      copiedInvite.value = false;
    }, 1800);
  } catch {
    // Clipboard unavailable
  }
}

function clearCursorTimer(): void {
  if (cursorHideTimer !== null) {
    clearTimeout(cursorHideTimer);
    cursorHideTimer = null;
  }
}

function resetCursorHideTimer(): void {
  cursorHidden.value = false;
  clearCursorTimer();
  if (isFullscreen.value) {
    cursorHideTimer = setTimeout(() => {
      if (isFullscreen.value) cursorHidden.value = true;
    }, CURSOR_HIDE_DELAY_MS);
  }
}

function handleFullscreenChange(): void {
  isFullscreen.value = Boolean(document.fullscreenElement);
  if (isFullscreen.value) {
    resetCursorHideTimer();
  } else {
    clearCursorTimer();
    cursorHidden.value = false;
  }
}

async function toggleFullscreen(): Promise<void> {
  const container = playerContainerRef.value;
  const videoEl = videoRef.value as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
  if (!container) return;

  if (document.fullscreenElement) {
    await document.exitFullscreen();
    return;
  }

  if (typeof container.requestFullscreen === 'function') {
    try {
      await container.requestFullscreen();
      return;
    } catch {
      // Fallback for mobile Safari
    }
  }
  videoEl?.webkitEnterFullscreen?.();
}

async function handleExit(): Promise<void> {
  audioBooster.dispose();
  if (isHostSession.value) {
    await streamStore.stopBroadcast({ stayInRoom: false });
  } else {
    await streamStore.stopStream(false);
  }
  await router.push('/');
}

watch(
  [activeStream, videoRef, () => streamStore.activeMode],
  ([stream]) => {
    if (showWebCodecsCanvas.value) return;
    void attachMediaElement(videoRef.value, stream);
  },
  { immediate: true, flush: 'post' },
);

watch(
  [() => streamStore.remoteAudioStream, audioRef, () => streamStore.activeMode],
  ([audioStream]) => {
    if (!showWebCodecsCanvas.value) return;
    void attachMediaElement(audioRef.value, audioStream);
  },
  { immediate: true, flush: 'post' },
);

watch(
  routeRoomId,
  (id) => {
    if (!id) {
      void router.push('/');
      return;
    }
    if (isHostRoomFlag(id)) {
      if (streamStore.isBroadcaster && streamStore.roomId === id) return;
      showSettings.value = true;
      void streamStore
        .initHostRoom(id, { codec: hostCodec.value, fps: hostFps.value })
        .catch((err) => {
          hostUiError.value = err instanceof Error ? err.message : 'Không thể khởi tạo phòng.';
        });
      return;
    }
    showSettings.value = false;
    void streamStore.joinRoom(id);
  },
  { immediate: true },
);

onMounted(() => {
  streamStore.setMediaGetters(
    () => videoRef.value,
    () => canvasRef.value,
  );
  document.addEventListener('fullscreenchange', handleFullscreenChange);
  window.addEventListener('pointerdown', handleGlobalGesture);
  if (activeStream.value && !showWebCodecsCanvas.value) {
    void attachMediaElement(videoRef.value, activeStream.value);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('fullscreenchange', handleFullscreenChange);
  window.removeEventListener('pointerdown', handleGlobalGesture);
  clearCursorTimer();
  audioBooster.dispose();
  // Never write hostState='ended' on unmount (e.g. route/mode change); only explicit Leave or onDisconnect does
  void streamStore.stopStream(false);
});
</script>

<template>
  <div
    ref="playerContainerRef"
    :class="[
      'relative flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]',
      isFullscreen && cursorHidden ? 'cursor-none' : '',
    ]"
    @pointermove="isFullscreen && resetCursorHideTimer()"
  >
    <header
      v-if="!isFullscreen"
      class="z-20 flex h-14 shrink-0 items-center justify-between gap-3 overflow-x-auto border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-4"
    >
      <div class="flex shrink-0 items-center gap-2">
        <span
          :class="[
            'inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-semibold tracking-wide',
            streamStore.status === 'live'
              ? 'border-[var(--ok-border)] bg-[var(--ok-bg)] text-[var(--ok)]'
              : isHostEnded
                ? 'border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger)]'
                : 'border-[var(--warn-border)] bg-[var(--warn-bg)] text-[var(--warn)]',
          ]"
        >
          <span
            :class="[
              'h-2 w-2 rounded-full',
              streamStore.status === 'live'
                ? 'animate-pulse bg-[var(--ok)]'
                : isHostEnded
                  ? 'bg-[var(--danger)]'
                  : 'bg-[var(--warn)]',
            ]"
          ></span>
          {{ statusLabel }}
        </span>

        <span
          v-if="showIceBadge"
          :class="[
            'inline-flex h-9 shrink-0 items-center whitespace-nowrap rounded-lg border px-2.5 font-mono text-xs',
            streamStore.iceState === 'connected' || streamStore.iceState === 'completed'
              ? 'border-[var(--ok-border)] bg-[var(--ok-bg)] text-[var(--ok)]'
              : streamStore.iceState === 'failed' || streamStore.iceState === 'disconnected'
                ? 'border-[var(--warn-border)] bg-[var(--warn-bg)] text-[var(--warn)]'
                : streamStore.iceState === 'checking'
                  ? 'border-[var(--info-border)] bg-[var(--info-bg)] text-[var(--info)]'
                  : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
          ]"
        >
          ICE: {{ streamStore.iceState }}
        </span>

        <span class="h-5 w-px shrink-0 bg-[var(--border-hairline)]" aria-hidden="true"></span>

        <span class="inline-flex h-9 shrink-0 items-center whitespace-nowrap font-mono text-xs text-[var(--text-muted)]">
          Phòng: <strong class="ml-1 text-[var(--text-primary)]">{{ routeRoomId }}</strong>
        </span>

        <span class="inline-flex h-9 shrink-0 items-center whitespace-nowrap rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-xs font-medium text-[var(--text-secondary)]">
          {{ codecBadgeLabel }}
        </span>

        <span class="inline-flex h-9 shrink-0 items-center whitespace-nowrap rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-xs font-medium tabular-nums text-[var(--text-secondary)]">
          {{ displayFps }} FPS
        </span>

        <span class="inline-flex h-9 shrink-0 items-center whitespace-nowrap rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-xs text-[var(--text-muted)]">
          Người xem: <strong class="ml-1 tabular-nums text-[var(--text-primary)]">{{ streamStore.viewerCount }}</strong>
        </span>
      </div>

      <div class="flex shrink-0 items-center gap-2">
        <template v-if="isHostSession">
          <button
            type="button"
            :class="[
              'inline-flex h-9 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-lg border px-3 text-xs font-medium transition',
              showSettings
                ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
            ]"
            @click="showSettings = !showSettings"
          >
            Cài đặt
          </button>

          <button
            v-if="streamStore.status === 'live'"
            type="button"
            class="inline-flex h-9 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-lg border border-[var(--warn-border)] bg-[var(--warn-bg)] px-3 text-xs font-semibold text-[var(--warn)] transition hover:opacity-90"
            @click="handleStopBroadcastStayInRoom"
          >
            Dừng phát
          </button>
          <button
            v-else-if="canBroadcast"
            type="button"
            :disabled="startingBroadcast"
            class="inline-flex h-9 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-lg bg-[var(--accent)] px-3 text-xs font-semibold text-[var(--accent-fg)] transition hover:bg-[var(--accent-hover)] disabled:opacity-60"
            @click="handleStartBroadcast"
          >
            {{ streamStore.hasBroadcastOnce ? 'Phát lại' : 'Bắt đầu phát' }}
          </button>

          <span class="h-5 w-px shrink-0 bg-[var(--border-hairline)]" aria-hidden="true"></span>
        </template>

        <button
          type="button"
          :class="[
            'inline-flex h-9 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-lg border px-3 text-xs font-medium transition',
            showStats
              ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
              : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
          ]"
          @click="showStats = !showStats"
        >
          Stats
        </button>

        <button
          type="button"
          :class="[
            'inline-flex h-9 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-lg border px-3 text-xs font-medium transition',
            copiedInvite
              ? 'border-[var(--ok-border)] bg-[var(--ok-bg)] text-[var(--ok)]'
              : 'border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
          ]"
          @click="copyInviteLink"
        >
          {{ copiedInvite ? 'Đã chép' : 'Chép link' }}
        </button>

        <template v-if="!isHostSession">
          <span class="h-5 w-px shrink-0 bg-[var(--border-hairline)]" aria-hidden="true"></span>

          <div
            class="inline-flex h-9 shrink-0 items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5"
            @wheel="handleVolumeWheel"
          >
            <button
              type="button"
              class="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              :title="volumePercent === 0 ? 'Bật tiếng' : 'Tắt tiếng'"
              :aria-label="volumePercent === 0 ? 'Bật tiếng' : 'Tắt tiếng'"
              @click="toggleMute"
            >
              <svg
                v-if="volumePercent === 0"
                class="h-4 w-4 text-[var(--danger)]"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <path d="M11 5L6 9H2v6h4l5 4V5z" />
                <path d="M23 9l-6 6M17 9l6 6" />
              </svg>
              <svg
                v-else
                :class="['h-4 w-4', volumePercent > 100 ? 'text-[var(--warn)]' : 'text-[var(--text-secondary)]']"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <path d="M11 5L6 9H2v6h4l5 4V5z" />
                <path d="M15.5 8.5a5 5 0 010 7M19 5a9 9 0 010 14" />
              </svg>
            </button>

            <div class="relative flex h-7 w-[156px] shrink-0 items-center">
              <div
                class="pointer-events-none h-2 w-full rounded-full"
                :style="volumeTrackStyle"
              ></div>
              <span
                class="pointer-events-none absolute left-1/4 top-1/2 h-3.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--tick-bg)]"
                title="100%"
              ></span>
              <input
                :value="volumePercent"
                type="range"
                min="0"
                max="400"
                step="5"
                aria-label="Âm lượng (0–400%)"
                :class="['st-volume-slider absolute inset-0 h-7 w-full py-2', { 'is-boosted': volumePercent > 100 }]"
                @input="handleVolumeInput"
              />
            </div>

            <span
              :class="[
                'min-w-[44px] shrink-0 text-right font-mono text-xs font-semibold tabular-nums',
                volumePercent > 100 ? 'text-[var(--warn)]' : 'text-[var(--text-primary)]',
              ]"
            >
              {{ volumePercent }}%
            </span>
          </div>
        </template>

        <span class="h-5 w-px shrink-0 bg-[var(--border-hairline)]" aria-hidden="true"></span>

        <ThemeToggle />

        <button
          type="button"
          class="inline-flex h-9 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          @click="toggleFullscreen"
        >
          Toàn màn hình
        </button>

        <button
          type="button"
          class="inline-flex h-9 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-lg bg-[var(--danger-solid)] px-3 text-xs font-semibold text-white transition hover:bg-[var(--danger-solid-hover)]"
          @click="handleExit"
        >
          Rời phòng
        </button>
      </div>
    </header>

    <div
      class="relative flex flex-1 items-center justify-center overflow-hidden bg-black"
      @dblclick="toggleFullscreen"
    >
      <template v-if="showWebCodecsCanvas">
        <canvas ref="canvasRef" class="h-full w-full object-contain"></canvas>
        <audio ref="audioRef" autoplay muted class="hidden"></audio>
      </template>
      <video
        v-else
        ref="videoRef"
        autoplay
        playsinline
        muted
        class="h-full w-full object-contain"
      ></video>

      <StatsPanel
        v-if="showStats && !isFullscreen"
        :stats="streamStore.stats"
        :is-broadcaster="isHostSession"
        :error-message="streamStore.errorMessage"
        @close="showStats = false"
        @retry-p2p="streamStore.retryActiveRelayPeer"
      />

      <button
        v-if="!isFullscreen && needsAudioUnlock && !isHostSession && hasMediaSignal"
        type="button"
        class="absolute right-6 bottom-6 z-30 cursor-pointer rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-medium text-[var(--accent-fg)] transition hover:bg-[var(--accent-hover)]"
        @click.stop="handleUnlockAudio"
      >
        Bấm để bật tiếng
      </button>

      <!-- Host in-room settings panel -->
      <div
        v-if="showHostSettingsPanel"
        class="absolute inset-0 z-20 flex items-center justify-center bg-black/75 px-4 backdrop-blur-sm"
        @dblclick.stop
      >
        <div
          class="w-full max-w-md space-y-5 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-5 text-[var(--text-primary)] sm:p-6"
          :style="{ boxShadow: 'var(--shadow-panel)' }"
        >
          <div class="flex items-start justify-between gap-3">
            <div>
              <h2 class="text-base font-semibold text-[var(--text-primary)]">
                {{ streamStore.status === 'live' ? 'Cài đặt phát' : 'Thiết lập phát màn hình' }}
              </h2>
              <p class="mt-0.5 text-xs text-[var(--text-muted)]">
                Phòng <strong class="font-mono text-[var(--text-secondary)]">{{ routeRoomId }}</strong> — chọn Codec &amp; FPS.
              </p>
            </div>
            <button
              v-if="streamStore.status === 'live'"
              type="button"
              class="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              aria-label="Đóng cài đặt"
              @click="showSettings = false"
            >
              ×
            </button>
          </div>

          <div
            v-if="hostUiError"
            role="alert"
            class="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-bg)] px-3 py-2 text-xs text-[var(--danger)]"
          >
            {{ hostUiError }}
          </div>

          <div v-if="canBroadcast" class="space-y-4">
            <div class="space-y-2">
              <span class="block text-xs font-medium text-[var(--text-secondary)]">Codec Video</span>
              <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <button
                  v-for="item in availableCodecs"
                  :key="item.codec"
                  type="button"
                  :class="[
                    'h-9 cursor-pointer rounded-lg border px-3 text-xs font-medium transition',
                    hostCodec === item.codec
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
                  ]"
                  @click="handleHostCodecChange(item.codec)"
                >
                  {{ item.label }}
                </button>
              </div>
              <p class="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-xs leading-relaxed text-[var(--text-muted)]">
                {{ selectedCodecOption.note }}
              </p>
            </div>

            <div class="space-y-1.5">
              <span class="block text-xs font-medium text-[var(--text-secondary)]">Tốc độ khung hình</span>
              <div class="grid grid-cols-2 gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-1">
                <button
                  v-for="rate in ([30, 60] as const)"
                  :key="rate"
                  type="button"
                  :class="[
                    'h-9 cursor-pointer rounded-md text-xs font-semibold tabular-nums transition',
                    hostFps === rate
                      ? 'bg-[var(--accent)] text-[var(--accent-fg)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  ]"
                  @click="handleHostFpsChange(rate)"
                >
                  {{ rate }} FPS
                </button>
              </div>
            </div>

            <label class="flex cursor-pointer items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3.5 py-2.5">
              <div>
                <span class="block text-sm font-medium text-[var(--text-primary)]">Chia sẻ âm thanh</span>
                <span class="block text-xs text-[var(--text-muted)]">Cô lập âm thanh cửa sổ / thẻ</span>
              </div>
              <input
                v-model="hostCaptureAudio"
                type="checkbox"
                class="h-4 w-4 rounded accent-[var(--accent)]"
                @change="saveHostSettings"
              />
            </label>

            <button
              type="button"
              :disabled="startingBroadcast"
              class="h-10 w-full cursor-pointer rounded-lg bg-[var(--accent)] px-4 text-sm font-medium text-[var(--accent-fg)] transition hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-60"
              @click="handleStartBroadcast"
            >
              {{
                startingBroadcast
                  ? 'Đang khởi tạo...'
                  : streamStore.hasBroadcastOnce
                    ? 'Bắt đầu phát lại'
                    : 'Bắt đầu phát'
              }}
            </button>
          </div>

          <p v-else class="text-xs leading-relaxed text-[var(--text-muted)]">
            Trình duyệt hiện tại không hỗ trợ API chia sẻ màn hình (<code class="text-[var(--text-secondary)]">getDisplayMedia</code>).
          </p>
        </div>
      </div>

      <!-- Viewer waiting overlay -->
      <div
        v-else-if="!isFullscreen && !isHostSession && (!hasMediaSignal || isHostEnded || streamStore.hostState === 'waiting')"
        class="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/80 px-4 text-center"
        @dblclick.stop
      >
        <div
          class="flex max-w-md flex-col items-center gap-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-6 py-5 text-[var(--text-primary)]"
          :style="{ boxShadow: 'var(--shadow-panel)' }"
        >
          <p class="text-sm text-[var(--text-secondary)]">
            {{ waitingMessage }}
          </p>
          <button
            v-if="isHostEnded"
            type="button"
            class="h-9 cursor-pointer rounded-lg bg-[var(--accent)] px-4 text-xs font-medium text-[var(--accent-fg)] transition hover:bg-[var(--accent-hover)]"
            @click="handleExit"
          >
            Quay về trang chủ
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
