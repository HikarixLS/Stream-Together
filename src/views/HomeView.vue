<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { extractRoomId, useStreamStore } from '../stores/useStreamStore';
import {
  getAvailableVideoCodecs,
  supportsScreenCapture,
  ZEROTIER_NETWORK,
  type ResolutionPreset,
  type StreamFps,
  type VideoCodec,
} from '../utils/webrtc';

const router = useRouter();
const streamStore = useStreamStore();

const canBroadcast = supportsScreenCapture();
const availableCodecs = getAvailableVideoCodecs();

const resolution = ref<ResolutionPreset>('2K');
const fps = ref<StreamFps>(60);
const selectedCodec = ref<VideoCodec>(
  availableCodecs.find((c) => c.codec === 'VP9')?.codec ?? availableCodecs[0].codec,
);
const maxBitrateMbps = ref<number>(20);
const captureAudio = ref<boolean>(true);

const joinInput = ref<string>('');
const copiedZeroTier = ref<boolean>(false);
const starting = ref<boolean>(false);
const uiError = ref<string | null>(null);

const selectedCodecOption = computed(
  () => availableCodecs.find((c) => c.codec === selectedCodec.value) ?? availableCodecs[0],
);

async function copyZeroTierId(): Promise<void> {
  try {
    await navigator.clipboard.writeText(ZEROTIER_NETWORK.id);
    copiedZeroTier.value = true;
    setTimeout(() => {
      copiedZeroTier.value = false;
    }, 1800);
  } catch {
    uiError.value = 'Không thể tự động sao chép Network ID.';
  }
}

async function handleStartBroadcast(): Promise<void> {
  if (starting.value) return;
  uiError.value = null;
  starting.value = true;
  try {
    const newRoomId = await streamStore.startBroadcast({
      codec: selectedCodec.value,
      resolution: resolution.value,
      fps: fps.value,
      maxBitrateMbps: maxBitrateMbps.value,
      captureAudio: captureAudio.value,
    });
    await router.push(`/room/${newRoomId}`);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'NotAllowedError') {
      uiError.value = 'Bạn đã hủy chọn cửa sổ/màn hình chia sẻ.';
    } else {
      uiError.value = err instanceof Error ? err.message : 'Không thể bắt đầu chia sẻ màn hình.';
    }
  } finally {
    starting.value = false;
  }
}

async function handleJoinRoom(): Promise<void> {
  uiError.value = null;
  const parsedId = extractRoomId(joinInput.value);
  if (!parsedId) {
    uiError.value = 'Vui lòng nhập mã phòng hoặc dán đường dẫn phòng hợp lệ.';
    return;
  }
  await router.push(`/room/${parsedId}`);
}
</script>

<template>
  <main class="mx-auto flex min-h-screen w-full max-w-4xl flex-col justify-center gap-6 px-4 py-8 sm:px-6">
    <header class="flex flex-col gap-2">
      <div class="flex items-center gap-3">
        <div class="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-lg shadow-indigo-600/25">
          <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M8 5.14v14l11-7-11-7z" />
          </svg>
        </div>
        <div>
          <h1 class="text-2xl font-bold tracking-tight text-zinc-50">Stream Together</h1>
          <p class="text-sm text-zinc-400">
            Chia sẻ màn hình &amp; âm thanh hệ thống P2P trực tiếp qua mạng ảo ZeroTier LAN
          </p>
        </div>
      </div>
    </header>

    <section class="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4 sm:p-5">
      <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div class="space-y-1">
          <div class="flex items-center gap-2">
            <span class="inline-block h-2 w-2 rounded-full bg-emerald-400"></span>
            <span class="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              ZeroTier Virtual LAN
            </span>
          </div>
          <p class="text-sm text-zinc-200">
            Mạng <strong class="font-semibold text-white">{{ ZEROTIER_NETWORK.name }}</strong>
            <span class="mx-1.5 text-zinc-600">•</span>
            Subnet <code class="rounded bg-zinc-800 px-1.5 py-0.5 text-xs text-zinc-300">{{ ZEROTIER_NETWORK.subnet }}</code>
          </p>
          <p class="text-xs text-zinc-400">
            Cài đặt và kết nối ZeroTier One trên cả người phát &amp; người xem trước khi vào phòng.
          </p>
        </div>

        <div class="flex items-center gap-2 self-start sm:self-center">
          <code class="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-sm text-indigo-300">
            {{ ZEROTIER_NETWORK.id }}
          </code>
          <button
            type="button"
            class="cursor-pointer rounded-lg bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-100 transition hover:bg-zinc-700 active:scale-[0.98]"
            @click="copyZeroTierId"
          >
            {{ copiedZeroTier ? 'Đã chép' : 'Sao chép ID' }}
          </button>
        </div>
      </div>
    </section>

    <div
      v-if="uiError"
      role="alert"
      class="rounded-xl border border-rose-500/40 bg-rose-950/50 px-4 py-3 text-sm text-rose-200"
    >
      {{ uiError }}
    </div>

    <div class="grid gap-6 md:grid-cols-2">
      <section
        v-if="canBroadcast"
        class="flex flex-col justify-between gap-5 rounded-2xl border border-zinc-800 bg-zinc-900/70 p-5 sm:p-6"
      >
        <div class="space-y-5">
          <div>
            <h2 class="text-lg font-semibold text-zinc-50">Tạo phòng phát màn hình</h2>
            <p class="mt-0.5 text-xs text-zinc-400">
              Truyền trực tiếp tới từng người xem (P2P Mesh), không qua máy chủ trung gian.
            </p>
          </div>

          <div class="grid grid-cols-2 gap-4">
            <div class="space-y-1.5">
              <span class="block text-xs font-medium text-zinc-300">Độ phân giải</span>
              <div class="grid grid-cols-3 gap-1.5 rounded-xl bg-zinc-950 p-1">
                <button
                  v-for="preset in (['1080p', '2K', '4K'] as const)"
                  :key="preset"
                  type="button"
                  :class="[
                    'cursor-pointer rounded-lg py-1.5 text-xs font-semibold transition',
                    resolution === preset
                      ? 'bg-indigo-600 text-white'
                      : 'text-zinc-400 hover:text-zinc-200',
                  ]"
                  @click="resolution = preset"
                >
                  {{ preset }}
                </button>
              </div>
            </div>

            <div class="space-y-1.5">
              <span class="block text-xs font-medium text-zinc-300">Tốc độ khung hình</span>
              <div class="grid grid-cols-2 gap-1.5 rounded-xl bg-zinc-950 p-1">
                <button
                  v-for="rate in ([30, 60] as const)"
                  :key="rate"
                  type="button"
                  :class="[
                    'cursor-pointer rounded-lg py-1.5 text-xs font-semibold transition',
                    fps === rate
                      ? 'bg-indigo-600 text-white'
                      : 'text-zinc-400 hover:text-zinc-200',
                  ]"
                  @click="fps = rate"
                >
                  {{ rate }} FPS
                </button>
              </div>
            </div>
          </div>

          <div class="space-y-2">
            <span class="block text-xs font-medium text-zinc-300">Codec Video (khóa cứng theo phiên)</span>
            <div class="grid grid-cols-3 gap-2">
              <button
                v-for="item in availableCodecs"
                :key="item.codec"
                type="button"
                :class="[
                  'cursor-pointer rounded-xl border px-3 py-2 text-xs font-semibold transition',
                  selectedCodec === item.codec
                    ? 'border-indigo-500 bg-indigo-600/20 text-indigo-200'
                    : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
                ]"
                @click="selectedCodec = item.codec"
              >
                {{ item.label }}
              </button>
            </div>
            <p class="rounded-lg bg-zinc-950/80 px-3 py-2 text-xs leading-relaxed text-zinc-400">
              {{ selectedCodecOption.note }}
            </p>
          </div>

          <div class="space-y-2">
            <div class="flex items-center justify-between text-xs">
              <label for="bitrate-slider" class="font-medium text-zinc-300">Trần Bitrate tối đa</label>
              <span class="font-mono font-semibold text-indigo-400">{{ maxBitrateMbps }} Mbps</span>
            </div>
            <input
              id="bitrate-slider"
              v-model.number="maxBitrateMbps"
              type="range"
              min="4"
              max="50"
              step="1"
              class="h-2 w-full cursor-pointer accent-indigo-600"
            />
            <div class="flex justify-between text-[11px] text-zinc-500">
              <span>4 Mbps</span>
              <span>20 Mbps</span>
              <span>50 Mbps</span>
            </div>
          </div>

          <label class="flex cursor-pointer items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/70 px-3.5 py-2.5">
            <div>
              <span class="block text-sm font-medium text-zinc-200">Chia sẻ âm thanh hệ thống</span>
              <span class="block text-xs text-zinc-500">Tắt bộ lọc thoại để giữ âm thanh gốc</span>
            </div>
            <input
              v-model="captureAudio"
              type="checkbox"
              class="h-4 w-4 rounded border-zinc-700 bg-zinc-900 accent-indigo-600"
            />
          </label>
        </div>

        <button
          type="button"
          :disabled="starting"
          class="w-full cursor-pointer rounded-xl bg-indigo-600 px-4 py-3 text-sm font-semibold text-white shadow-lg shadow-indigo-600/20 transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
          @click="handleStartBroadcast"
        >
          {{ starting ? 'Đang khởi tạo phòng...' : 'Bắt đầu chia sẻ màn hình' }}
        </button>
      </section>

      <section
        v-else
        class="flex flex-col justify-center gap-3 rounded-2xl border border-zinc-800 bg-zinc-900/40 p-5 text-sm text-zinc-300 sm:p-6"
      >
        <h2 class="text-base font-semibold text-zinc-100">Chế độ người xem trên thiết bị di động</h2>
        <p class="leading-relaxed text-zinc-400">
          Trình duyệt trên iOS/iPadOS Safari không hỗ trợ API chia sẻ màn hình (<code class="text-zinc-200">getDisplayMedia</code>).
          Bạn vẫn có thể nhập mã phòng hoặc mở trực tiếp link mời để xem stream chất lượng cao.
        </p>
      </section>

      <section class="flex flex-col justify-between gap-5 rounded-2xl border border-zinc-800 bg-zinc-900/70 p-5 sm:p-6">
        <div class="space-y-4">
          <div>
            <h2 class="text-lg font-semibold text-zinc-50">Tham gia phòng xem</h2>
            <p class="mt-0.5 text-xs text-zinc-400">
              Dán mã phòng 6 ký tự hoặc toàn bộ link phòng được gửi từ người phát.
            </p>
          </div>

          <form class="space-y-3" @submit.prevent="handleJoinRoom">
            <label for="room-input" class="block text-xs font-medium text-zinc-300">
              Mã phòng hoặc URL phòng
            </label>
            <input
              id="room-input"
              v-model="joinInput"
              type="text"
              autocomplete="off"
              placeholder="Ví dụ: a8k2p9 hoặc https://.../#/room/a8k2p9"
              class="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3.5 py-2.5 text-sm text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-indigo-500"
            />
            <button
              type="submit"
              class="w-full cursor-pointer rounded-xl bg-zinc-100 px-4 py-3 text-sm font-semibold text-zinc-950 transition hover:bg-white active:scale-[0.99]"
            >
              Vào phòng xem
            </button>
          </form>
        </div>

        <div class="rounded-xl border border-zinc-800/80 bg-zinc-950/60 p-4 text-xs leading-relaxed text-zinc-400">
          <p class="font-medium text-zinc-300">Lưu ý tương thích thiết bị:</p>
          <p class="mt-1">
            Nếu có người xem dùng iPhone, iPad hoặc Mac chip M1/M2 qua Safari, người phát hãy chọn codec
            <strong class="text-zinc-200">H.264</strong> để giải mã phần cứng ổn định.
          </p>
        </div>
      </section>
    </div>
  </main>
</template>
