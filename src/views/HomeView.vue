<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import ThemeToggle from '../components/ThemeToggle.vue';
import {
  clearHostRoomFlag,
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
      uiError.value = 'Mã phòng dài 4–20 ký tự, chỉ gồm a-z, 0-9 và dấu gạch ngang (-).';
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
    uiError.value = 'Nhập mã phòng hợp lệ (4–20 ký tự) hoặc dán đường dẫn phòng.';
    return;
  }
  clearHostRoomFlag(parsedId);
  void router.push(`/room/${parsedId}`);
}
</script>

<template>
  <div class="relative flex min-h-screen w-full flex-col bg-[var(--bg-canvas)] text-[var(--text-primary)]">
    <div class="flex justify-end px-4 pt-4 sm:px-6">
      <ThemeToggle />
    </div>

    <main class="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-6 px-4 pb-16">
      <header class="flex items-center gap-3">
        <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--accent)] text-[var(--accent-fg)]">
          <svg class="h-4.5 w-4.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M8 5.14v14l11-7-11-7z" />
          </svg>
        </div>
        <h1 class="text-xl font-semibold tracking-tight text-[var(--text-primary)]">
          Stream Together
        </h1>
      </header>

      <section class="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-5">
        <form class="space-y-4" @submit.prevent="handleJoinRoom">
          <div class="space-y-1.5">
            <label for="room-input" class="block text-xs font-medium text-[var(--text-secondary)]">
              Mã phòng
            </label>
            <input
              id="room-input"
              v-model="roomInput"
              type="text"
              autocomplete="off"
              spellcheck="false"
              placeholder="4–20 ký tự (trống = ngẫu nhiên)"
              :aria-invalid="Boolean(uiError)"
              :class="[
                'h-10 w-full rounded-lg border bg-[var(--bg-subtle)] px-3 text-sm text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none transition',
                uiError
                  ? 'border-[var(--danger)]'
                  : 'border-[var(--border-hairline)] focus:border-[var(--accent)]',
              ]"
            />
            <p v-if="uiError" role="alert" class="text-xs text-[var(--danger)]">
              {{ uiError }}
            </p>
          </div>

          <div class="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              class="h-10 cursor-pointer rounded-lg bg-[var(--accent)] px-4 text-sm font-medium text-[var(--accent-fg)] transition hover:bg-[var(--accent-hover)]"
              @click="handleCreateRoom"
            >
              Tạo phòng
            </button>
            <button
              type="submit"
              class="h-10 cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-4 text-sm font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]"
            >
              Vào phòng
            </button>
          </div>
        </form>
      </section>
    </main>
  </div>
</template>
