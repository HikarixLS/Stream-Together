<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import {
  extractRoomId,
  generateRoomId,
  setHostRoomFlag,
} from '../stores/useStreamStore';
import { isValidCustomRoomId, sanitizeCustomRoomId } from '../utils/webrtc';

const router = useRouter();
const roomInput = ref<string>('');
const uiError = ref<string | null>(null);

function handleCreateRoom(): void {
  uiError.value = null;
  const trimmed = roomInput.value.trim();
  let targetId = '';

  if (!trimmed) {
    targetId = generateRoomId();
  } else {
    const normalized = sanitizeCustomRoomId(trimmed);
    if (!isValidCustomRoomId(normalized)) {
      uiError.value = 'Mã phòng phải dài 4–20 ký tự, chỉ gồm chữ thường a-z, số 0-9 và dấu gạch ngang (-).';
      return;
    }
    targetId = normalized;
  }

  setHostRoomFlag(targetId);
  void router.push(`/room/${targetId}`);
}

function handleJoinRoom(): void {
  uiError.value = null;
  const trimmed = roomInput.value.trim();
  const parsedId = extractRoomId(trimmed);
  if (!parsedId || !isValidCustomRoomId(parsedId)) {
    uiError.value = 'Vui lòng nhập mã phòng hợp lệ (4–20 ký tự) hoặc dán đường dẫn phòng.';
    return;
  }
  void router.push(`/room/${parsedId}`);
}
</script>

<template>
  <main class="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center gap-6 px-4 py-10">
    <header class="flex items-center gap-3">
      <div class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-lg shadow-indigo-600/25">
        <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M8 5.14v14l11-7-11-7z" />
        </svg>
      </div>
      <div>
        <h1 class="text-2xl font-bold tracking-tight text-zinc-50">Stream Together</h1>
        <p class="text-xs text-zinc-400">
          Chia sẻ màn hình qua WebRTC (P2P / Cloudflare TURN)
        </p>
      </div>
    </header>

    <section class="space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900/75 p-5 sm:p-6">
      <div
        v-if="uiError"
        role="alert"
        class="rounded-xl border border-rose-500/40 bg-rose-950/60 px-3.5 py-2.5 text-xs text-rose-200"
      >
        {{ uiError }}
      </div>

      <form class="space-y-4" @submit.prevent="handleJoinRoom">
        <div class="space-y-1.5">
          <label for="room-input" class="block text-xs font-medium text-zinc-300">
            Mã phòng
          </label>
          <input
            id="room-input"
            v-model="roomInput"
            type="text"
            autocomplete="off"
            spellcheck="false"
            placeholder="Nhập mã (4–20 ký tự) hoặc để trống để tạo ngẫu nhiên"
            class="h-11 w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3.5 text-sm text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-indigo-500"
          />
          <p class="px-1 text-[11px] text-zinc-500">
            Chỉ gồm a-z, 0-9 và dấu gạch ngang (-), độ dài 4–20 ký tự.
          </p>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <button
            type="button"
            class="h-11 cursor-pointer rounded-xl bg-indigo-600 px-4 text-sm font-semibold text-white shadow-lg shadow-indigo-600/20 transition hover:bg-indigo-500 active:scale-[0.99]"
            @click="handleCreateRoom"
          >
            Tạo phòng
          </button>
          <button
            type="submit"
            class="h-11 cursor-pointer rounded-xl bg-zinc-100 px-4 text-sm font-semibold text-zinc-950 transition hover:bg-white active:scale-[0.99]"
          >
            Vào phòng
          </button>
        </div>
      </form>
    </section>
  </main>
</template>
