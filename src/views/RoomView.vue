<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useStreamStore } from '../stores/useStreamStore';

const route = useRoute();
const router = useRouter();
const streamStore = useStreamStore();

const videoRef = ref<HTMLVideoElement | null>(null);
const canvasRef = ref<HTMLCanvasElement | null>(null);
const audioRef = ref<HTMLAudioElement | null>(null);
const playerContainerRef = ref<HTMLElement | null>(null);

const showStats = ref<boolean>(true);
const needsAudioUnlock = ref<boolean>(false);
const isMuted = ref<boolean>(false);
const volume = ref<number>(1);
const copiedInvite = ref<boolean>(false);

const routeRoomId = computed(() => String(route.params.id ?? '').trim().toLowerCase());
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

const codecBadgeLabel = computed(() => {
  const c = streamStore.meta?.codec;
  if (!c) return 'Auto';
  if (c === 'h265') return 'HEVC (H.265)';
  if (c === 'h264') return 'H.264';
  if (c === 'auto') return 'Auto';
  return c.toUpperCase();
});

const shareUrl = computed(() => {
  const basePath = `${window.location.origin}${window.location.pathname}`;
  return `${basePath}#/room/${routeRoomId.value}`;
});

const showIceBadge = computed(
  () =>
    !isHostEnded.value &&
    (!hasMediaSignal.value ||
      streamStore.status !== 'live' ||
      (streamStore.isViewer &&
        streamStore.iceState !== 'connected' &&
        streamStore.iceState !== 'completed')),
);

const isHostEnded = computed(() => {
  if (!streamStore.isViewer) return false;
  if (streamStore.hostState !== 'ended') return false;
  if (!streamStore.lastHostHeartbeat) return true;
  return Date.now() - streamStore.lastHostHeartbeat > 15000;
});

const waitingMessage = computed(() => {
  if (isHostEnded.value) {
    return 'Chủ phòng đã kết thúc phiên phát — đang tự động chờ phát lại...';
  }
  if (streamStore.errorMessage) return streamStore.errorMessage;
  if (streamStore.isViewer && streamStore.hostState === 'live' && streamStore.waitingForOffer && !streamStore.hasReceivedOffer) {
    return 'Chủ phòng đang chuẩn bị tín hiệu (chưa có offer)...';
  }
  if (streamStore.status === 'connecting' || !hasMediaSignal.value) {
    if (streamStore.iceState === 'failed' || streamStore.iceState === 'disconnected') {
      return 'Kết nối bị gián đoạn hoặc không thể vượt NAT. Hệ thống đang tự kết nối lại qua Cloudflare TURN...';
    }
    if (streamStore.iceState === 'checking') {
      return 'Đang đục lỗ mạng & bắt tay kết nối (ICE: checking)...';
    }
    if (streamStore.iceState === 'connected' || streamStore.iceState === 'completed') {
      return `Đã thông luồng mạng (ICE: ${streamStore.iceState}), đang chờ khung hình...`;
    }
    return 'Đang chờ phòng sẵn sàng hoặc tín hiệu WebRTC...';
  }
  return 'Chưa có tín hiệu hình ảnh.';
});

async function attachMediaElement(
  el: HTMLMediaElement | null,
  stream: MediaStream | null,
): Promise<void> {
  if (!el) return;

  if (!stream) {
    el.srcObject = null;
    if (el === videoRef.value) needsAudioUnlock.value = false;
    return;
  }

  if (el.srcObject !== stream) {
    el.srcObject = stream;
  }

  if (streamStore.isBroadcaster) {
    el.muted = true;
    needsAudioUnlock.value = false;
    try {
      await el.play();
    } catch {
      // Local preview autoplay fallback
    }
    return;
  }

  el.muted = isMuted.value;
  el.volume = volume.value;

  try {
    await el.play();
    if (!el.muted) {
      needsAudioUnlock.value = false;
    }
  } catch (err) {
    if ((err instanceof DOMException && err.name === 'AbortError') || el.srcObject !== stream) {
      return;
    }
    isMuted.value = true;
    el.muted = true;
    needsAudioUnlock.value = true;
    try {
      await el.play();
    } catch {
      // Full autoplay blocked; overlay button remains visible
    }
  }
}

async function handleUnlockAudioAndPlay(): Promise<void> {
  const el = showWebCodecsCanvas.value ? audioRef.value : videoRef.value;
  if (!el) return;
  isMuted.value = false;
  el.muted = false;
  el.volume = volume.value;
  try {
    await el.play();
    needsAudioUnlock.value = false;
  } catch {
    // Keep button if user gesture still required
  }
}

function toggleMute(): void {
  if (streamStore.isBroadcaster) return;
  isMuted.value = !isMuted.value;
  const el = showWebCodecsCanvas.value ? audioRef.value : videoRef.value;
  if (el) {
    el.muted = isMuted.value;
    if (!isMuted.value) {
      void el.play().catch(() => {});
    }
  }
  if (!isMuted.value) {
    needsAudioUnlock.value = false;
  }
}

function handleVolumeChange(): void {
  if (streamStore.isBroadcaster) return;
  const el = showWebCodecsCanvas.value ? audioRef.value : videoRef.value;
  if (!el) return;
  el.volume = volume.value;
  if (volume.value > 0 && isMuted.value) {
    isMuted.value = false;
    el.muted = false;
  }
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
  await streamStore.stopStream(true);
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
    if (streamStore.isBroadcaster && streamStore.roomId === id && streamStore.localStream) {
      return;
    }
    void streamStore.joinRoom(id);
  },
  { immediate: true },
);

onMounted(() => {
  streamStore.setMediaGetters(
    () => videoRef.value,
    () => canvasRef.value,
  );
  if (activeStream.value && !showWebCodecsCanvas.value) {
    void attachMediaElement(videoRef.value, activeStream.value);
  }
});

onBeforeUnmount(() => {
  void streamStore.stopStream(!streamStore.isBroadcaster);
});
</script>

<template>
  <div ref="playerContainerRef" class="relative flex h-screen w-screen flex-col overflow-hidden bg-zinc-950">
    <header class="z-20 flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/80 bg-zinc-950/90 px-3 py-2.5 backdrop-blur sm:px-5">
      <div class="flex flex-wrap items-center gap-2.5">
        <span
          :class="[
            'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-bold tracking-wide',
            streamStore.status === 'live'
              ? 'bg-rose-600/20 text-rose-400'
              : 'bg-zinc-800 text-zinc-300',
          ]"
        >
          <span
            :class="[
              'h-2 w-2 rounded-full',
              streamStore.status === 'live' ? 'animate-pulse bg-rose-500' : 'bg-zinc-500',
            ]"
          ></span>
          {{
            streamStore.status === 'live'
              ? 'LIVE'
              : isHostEnded || streamStore.status === 'ended'
                ? 'ĐÃ KẾT THÚC'
                : 'ĐANG KẾT NỐI'
          }}
        </span>

        <span
          v-if="showIceBadge"
          :class="[
            'inline-flex items-center rounded-full border px-2.5 py-0.5 font-mono text-xs',
            streamStore.iceState === 'connected' || streamStore.iceState === 'completed'
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
              : streamStore.iceState === 'failed' || streamStore.iceState === 'disconnected'
                ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                : streamStore.iceState === 'checking'
                  ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                  : 'border-zinc-700 bg-zinc-900 text-zinc-300',
          ]"
        >
          ICE: {{ streamStore.iceState }}
        </span>

        <span class="font-mono text-xs text-zinc-400">
          Phòng: <strong class="text-zinc-100">{{ routeRoomId }}</strong>
        </span>

        <div
          v-if="streamStore.meta"
          class="hidden items-center gap-1.5 text-xs text-zinc-300 sm:flex"
        >
          <span class="rounded bg-zinc-800 px-2 py-0.5">
            {{
              streamStore.stats?.actualResolution && streamStore.stats.actualResolution !== '—'
                ? streamStore.stats.actualResolution
                : 'Auto'
            }}
          </span>
          <span class="rounded bg-zinc-800 px-2 py-0.5">{{ streamStore.meta.fps }} FPS</span>
          <span class="rounded bg-zinc-800 px-2 py-0.5">{{ codecBadgeLabel }}</span>
          <span class="rounded bg-zinc-800 px-2 py-0.5">Max {{ streamStore.meta.maxBitrateMbps }} Mbps</span>
        </div>

        <span class="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-xs text-zinc-300">
          Người xem: <strong class="text-indigo-400">{{ streamStore.viewerCount }}</strong>
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          :class="[
            'cursor-pointer rounded-lg border px-2.5 py-1.5 text-xs font-medium transition',
            showStats
              ? 'border-indigo-500/60 bg-indigo-600/20 text-indigo-200'
              : 'border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800',
          ]"
          @click="showStats = !showStats"
        >
          Stats
        </button>

        <button
          type="button"
          class="cursor-pointer rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
          @click="copyInviteLink"
        >
          {{ copiedInvite ? 'Đã chép link' : 'Chép link mời' }}
        </button>

        <div v-if="!streamStore.isBroadcaster" class="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1">
          <button
            type="button"
            class="cursor-pointer text-xs font-medium text-zinc-200 hover:text-white"
            @click="toggleMute"
          >
            {{ isMuted || volume === 0 ? 'Tắt tiếng' : 'Âm lượng' }}
          </button>
          <input
            v-model.number="volume"
            type="range"
            min="0"
            max="1"
            step="0.05"
            aria-label="Âm lượng"
            class="h-1.5 w-20 cursor-pointer accent-indigo-600"
            @input="handleVolumeChange"
          />
        </div>

        <button
          type="button"
          class="cursor-pointer rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
          @click="toggleFullscreen"
        >
          Toàn màn hình
        </button>

        <button
          type="button"
          class="cursor-pointer rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-500"
          @click="handleExit"
        >
          {{ streamStore.isBroadcaster ? 'Dừng Stream' : 'Rời phòng' }}
        </button>
      </div>
    </header>

    <div class="relative flex flex-1 items-center justify-center overflow-hidden bg-black">
      <template v-if="showWebCodecsCanvas">
        <canvas ref="canvasRef" class="h-full w-full object-contain"></canvas>
        <audio ref="audioRef" autoplay :muted="isMuted" class="hidden"></audio>
      </template>
      <video
        v-else
        ref="videoRef"
        autoplay
        playsinline
        :muted="streamStore.isBroadcaster || isMuted"
        class="h-full w-full object-contain"
      ></video>

      <div
        v-if="showStats"
        class="pointer-events-auto absolute top-3 left-3 z-20 w-76 rounded-xl border border-zinc-800/90 bg-zinc-950/85 p-3 text-xs shadow-xl backdrop-blur"
      >
        <div class="mb-2 flex items-center justify-between border-b border-zinc-800 pb-1.5">
          <span class="font-semibold text-zinc-200">Giám sát phần cứng (2s)</span>
          <div class="flex flex-col items-end">
            <span
              v-if="streamStore.stats"
              :title="streamStore.stats.implementation || 'Không rõ implementation'"
              :class="[
                'rounded px-1.5 py-0.5 text-[11px] font-semibold',
                streamStore.stats.acceleration === 'GPU'
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : streamStore.stats.acceleration === 'CPU'
                    ? 'bg-amber-500/20 text-amber-300'
                    : 'bg-zinc-800 text-zinc-400',
              ]"
            >
              {{ streamStore.stats.acceleration }}
            </span>
            <span
              v-if="streamStore.stats?.acceleration === 'Unknown' && streamStore.stats.implementation"
              class="max-w-[140px] truncate text-[10px] text-zinc-500"
            >
              {{ streamStore.stats.implementation }}
            </span>
          </div>
        </div>

        <div v-if="streamStore.stats" class="grid grid-cols-2 gap-x-3 gap-y-1.5 text-zinc-300">
          <span class="text-zinc-500">Tuyến mạng:</span>
          <span
            :class="[
              'text-right font-mono',
              streamStore.stats.networkRoute === 'Cloudflare TURN'
                ? 'text-sky-300'
                : streamStore.stats.networkRoute === 'P2P Direct'
                  ? 'text-emerald-300'
                  : 'text-zinc-400',
            ]"
          >
            {{ streamStore.stats.networkRoute }}
          </span>

          <span class="text-zinc-500">Codec thực tế:</span>
          <span class="text-right font-mono text-zinc-100">{{ streamStore.stats.actualCodec }}</span>

          <span class="text-zinc-500">Độ phân giải:</span>
          <span class="text-right font-mono">{{ streamStore.stats.actualResolution }}</span>

          <span class="text-zinc-500">FPS thực tế:</span>
          <span class="text-right font-mono">{{ streamStore.stats.actualFps }} fps</span>

          <span class="text-zinc-500">Bitrate thực tế:</span>
          <span class="text-right font-mono text-indigo-300">{{ streamStore.stats.actualBitrateMbps }} Mbps</span>

          <span class="text-zinc-500">Ping (RTT):</span>
          <span class="text-right font-mono">
            {{ streamStore.stats.rttMs !== null ? `${streamStore.stats.rttMs} ms` : '—' }}
          </span>

          <template v-if="streamStore.isBroadcaster && !streamStore.stats.isWebCodecs">
            <span class="text-zinc-500">Giới hạn chất lượng:</span>
            <span
              class="text-right font-mono"
              :title="`Resolution changes: ${streamStore.stats.qualityLimitationResolutionChanges}`"
            >
              {{ streamStore.stats.qualityLimitationReason }}
              <template v-if="streamStore.stats.qualityLimitationResolutionChanges > 0">
                ({{ streamStore.stats.qualityLimitationResolutionChanges }})
              </template>
            </span>
          </template>

          <template v-if="streamStore.stats.isWebCodecs && streamStore.stats.webCodecs">
            <template v-if="streamStore.isBroadcaster">
              <span class="text-zinc-500">Encode Queue:</span>
              <span class="text-right font-mono">{{ streamStore.stats.webCodecs.encodeQueueSize ?? 0 }}</span>
              <span class="text-zinc-500">KF Requests:</span>
              <span class="text-right font-mono">{{ streamStore.stats.webCodecs.kfRequests ?? 0 }}</span>
            </template>
            <template v-else>
              <span class="text-zinc-500">Decoded FPS:</span>
              <span class="text-right font-mono">{{ streamStore.stats.webCodecs.decodedFps ?? 0 }}</span>
              <span class="text-zinc-500">Loss / Dropped:</span>
              <span class="text-right font-mono">
                {{ streamStore.stats.webCodecs.lossEvents ?? 0 }} / {{ streamStore.stats.webCodecs.droppedFrames ?? 0 }}
              </span>
            </template>
            <span class="text-zinc-500">Epoch:</span>
            <span class="text-right font-mono">{{ streamStore.stats.webCodecs.epoch ?? 0 }}</span>
          </template>

          <template v-if="streamStore.stats.implementation">
            <span class="col-span-2 truncate pt-1 text-[11px] text-zinc-500">
              Impl: {{ streamStore.stats.implementation }}
            </span>
          </template>
        </div>

        <p v-else class="text-zinc-400">
          {{
            streamStore.isBroadcaster
              ? 'Chờ người xem kết nối để đo phần cứng...'
              : 'Đang chờ luồng truyền tải WebRTC...'
          }}
        </p>

        <p
          v-if="streamStore.isBroadcaster && streamStore.errorMessage"
          class="mt-2 rounded border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-[11px] text-rose-200"
        >
          {{ streamStore.errorMessage }}
        </p>
      </div>

      <button
        v-if="needsAudioUnlock && !streamStore.isBroadcaster && hasMediaSignal"
        type="button"
        class="absolute bottom-6 right-6 z-30 cursor-pointer rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-semibold text-white shadow-xl shadow-indigo-600/40 transition hover:bg-indigo-500 active:scale-95"
        @click="handleUnlockAudioAndPlay"
      >
        Bấm để bật tiếng
      </button>

      <div
        v-if="!hasMediaSignal || streamStore.status === 'ended' || streamStore.status === 'error'"
        class="absolute inset-0 z-20 flex flex-col items-center justify-center gap-4 bg-zinc-950/90 px-4 text-center"
      >
        <p class="max-w-md text-sm text-zinc-300">
          {{ waitingMessage }}
        </p>
        <button
          v-if="streamStore.status === 'ended' || streamStore.status === 'error'"
          type="button"
          class="cursor-pointer rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-indigo-500"
          @click="handleExit"
        >
          Quay về trang chủ
        </button>
      </div>
    </div>
  </div>
</template>
