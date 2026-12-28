<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { StreamStatsSnapshot } from '../utils/stats';

const props = defineProps<{
  stats: StreamStatsSnapshot | null;
  isBroadcaster: boolean;
  errorMessage?: string | null;
}>();

const emit = defineEmits<{
  close: [];
  retryP2p: [];
}>();

interface PanelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const STORAGE_KEY = 'st-stats-panel-rect';
const MIN_WIDTH = 220;
const MIN_HEIGHT = 160;
const VIEWPORT_MARGIN = 16;

function defaultRect(): PanelRect {
  return {
    x: 16,
    y: 72,
    width: 300,
    height: 270,
  };
}

function clampRect(r: PanelRect): PanelRect {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
  const maxW = Math.max(MIN_WIDTH, vw - VIEWPORT_MARGIN);
  const maxH = Math.max(MIN_HEIGHT, vh - VIEWPORT_MARGIN);
  const width = Math.min(maxW, Math.max(MIN_WIDTH, Math.round(r.width)));
  const height = Math.min(maxH, Math.max(MIN_HEIGHT, Math.round(r.height)));
  const x = Math.min(Math.max(0, vw - width), Math.max(0, Math.round(r.x)));
  const y = Math.min(Math.max(0, vh - height), Math.max(0, Math.round(r.y)));
  return { x, y, width, height };
}

function loadRect(): PanelRect {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return clampRect(defaultRect());
    const parsed = JSON.parse(raw) as Partial<PanelRect>;
    if (
      typeof parsed.x === 'number' &&
      typeof parsed.y === 'number' &&
      typeof parsed.width === 'number' &&
      typeof parsed.height === 'number'
    ) {
      return clampRect({
        x: parsed.x,
        y: parsed.y,
        width: parsed.width,
        height: parsed.height,
      });
    }
  } catch {
    // Ignore corrupted storage
  }
  return clampRect(defaultRect());
}

function saveRect(r: PanelRect): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(r));
  } catch {
    // Ignore storage quota errors
  }
}

const rect = ref<PanelRect>(loadRect());
const dragging = ref(false);
const resizing = ref(false);

let startPointerX = 0;
let startPointerY = 0;
let startRect: PanelRect = { ...rect.value };
let resizeEdge: 'corner' | 'right' | 'bottom' = 'corner';

const panelStyle = computed(() => ({
  left: `${rect.value.x}px`,
  top: `${rect.value.y}px`,
  width: `${rect.value.width}px`,
  height: `${rect.value.height}px`,
  backgroundColor: 'var(--panel-bg)',
  boxShadow: 'var(--shadow-panel)',
}));

const isCompact = computed(() => rect.value.width < 260);

const icePathLabel = computed(() => {
  const p = props.stats?.icePath;
  if (!p) return props.stats?.networkRoute ?? '—';
  if (p.mode === 'ipv6-p2p') return 'IPv6 P2P';
  if (p.mode === 'ipv4-p2p') return 'IPv4 P2P';
  if (p.mode === 'turn-relay') {
    return p.relayProtocol ? `TURN Relay (${p.relayProtocol})` : 'TURN Relay';
  }
  return props.stats?.networkRoute ?? '—';
});

function onDragStart(e: PointerEvent): void {
  if ((e.target as HTMLElement)?.closest('button')) return;
  dragging.value = true;
  startPointerX = e.clientX;
  startPointerY = e.clientY;
  startRect = { ...rect.value };
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}

function onDragMove(e: PointerEvent): void {
  if (!dragging.value) return;
  rect.value = clampRect({
    ...startRect,
    x: startRect.x + (e.clientX - startPointerX),
    y: startRect.y + (e.clientY - startPointerY),
  });
}

function onDragEnd(e: PointerEvent): void {
  if (!dragging.value) return;
  dragging.value = false;
  try {
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
  } catch {
    // Already released
  }
  saveRect(rect.value);
}

function onResizeStart(e: PointerEvent, edge: 'corner' | 'right' | 'bottom'): void {
  e.stopPropagation();
  resizing.value = true;
  resizeEdge = edge;
  startPointerX = e.clientX;
  startPointerY = e.clientY;
  startRect = { ...rect.value };
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}

function onResizeMove(e: PointerEvent): void {
  if (!resizing.value) return;
  const dx = e.clientX - startPointerX;
  const dy = e.clientY - startPointerY;
  rect.value = clampRect({
    ...startRect,
    width: resizeEdge === 'bottom' ? startRect.width : startRect.width + dx,
    height: resizeEdge === 'right' ? startRect.height : startRect.height + dy,
  });
}

function onResizeEnd(e: PointerEvent): void {
  if (!resizing.value) return;
  resizing.value = false;
  try {
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
  } catch {
    // Already released
  }
  saveRect(rect.value);
}

function resetPosition(): void {
  rect.value = clampRect(defaultRect());
  saveRect(rect.value);
}

function handleWindowResize(): void {
  rect.value = clampRect(rect.value);
  saveRect(rect.value);
}

onMounted(() => {
  rect.value = clampRect(rect.value);
  window.addEventListener('resize', handleWindowResize);
});

onBeforeUnmount(() => {
  window.removeEventListener('resize', handleWindowResize);
});
</script>

<template>
  <aside
    :style="panelStyle"
    class="fixed z-30 flex flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] text-xs text-[var(--text-primary)] backdrop-blur-md"
    @dblclick.stop
    @pointerdown.stop
  >
    <div
      :class="[
        'flex shrink-0 touch-none select-none items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3 py-2',
        dragging ? 'cursor-grabbing bg-[var(--bg-subtle)]' : 'cursor-grab',
      ]"
      title="Kéo để di chuyển • Nhấp đúp để đặt lại"
      @pointerdown.stop="onDragStart"
      @pointermove="onDragMove"
      @pointerup="onDragEnd"
      @pointercancel="onDragEnd"
      @dblclick.stop="resetPosition"
    >
      <div class="flex min-w-0 items-center gap-1.5">
        <svg
          class="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
          viewBox="0 0 16 16"
          fill="currentColor"
          aria-hidden="true"
        >
          <circle cx="5" cy="4" r="1.2" />
          <circle cx="11" cy="4" r="1.2" />
          <circle cx="5" cy="8" r="1.2" />
          <circle cx="11" cy="8" r="1.2" />
          <circle cx="5" cy="12" r="1.2" />
          <circle cx="11" cy="12" r="1.2" />
        </svg>
        <span class="truncate font-medium text-[var(--text-primary)]">
          {{ isCompact ? 'Stats (2s)' : 'Giám sát phần cứng (2s)' }}
        </span>
      </div>

      <div class="flex shrink-0 items-center gap-1.5">
        <span
          v-if="props.stats"
          :title="props.stats.accelerationHint || `${props.stats.implementation || 'none'} | powerEfficient=${props.stats.powerEfficient ?? 'unknown'}`"
          :class="[
            'rounded-full border px-1.5 py-0.5 text-[10px] font-semibold',
            props.stats.acceleration === 'GPU' || props.stats.acceleration === 'GPU*'
              ? 'border-[var(--ok-border)] bg-[var(--ok-bg)] text-[var(--ok)]'
              : props.stats.acceleration === 'CPU' || props.stats.acceleration === 'CPU*'
                ? 'border-[var(--warn-border)] bg-[var(--warn-bg)] text-[var(--warn)]'
                : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-muted)]',
          ]"
        >
          {{ props.stats.acceleration }}
        </span>
        <button
          type="button"
          aria-label="Đóng bảng giám sát"
          class="flex h-5 w-5 cursor-pointer items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          @click.stop="emit('close')"
        >
          ×
        </button>
      </div>
    </div>

    <div
      :class="[
        'min-h-0 flex-1 overflow-auto p-3',
        isCompact ? 'text-[11px]' : 'text-xs',
      ]"
    >
      <div v-if="props.stats" class="grid grid-cols-2 gap-x-3 gap-y-1.5">
        <span class="truncate text-[var(--text-muted)]">Tuyến mạng:</span>
        <span
          :class="[
            'truncate text-right font-mono tabular-nums',
            props.stats.icePath?.mode === 'turn-relay' || props.stats.networkRoute === 'Cloudflare TURN'
              ? 'text-[var(--info)]'
              : props.stats.icePath?.mode === 'ipv6-p2p' ||
                  props.stats.icePath?.mode === 'ipv4-p2p' ||
                  props.stats.networkRoute === 'P2P Direct'
                ? 'text-[var(--ok)]'
                : 'text-[var(--text-muted)]',
          ]"
        >
          {{ icePathLabel }}
        </span>

        <template v-if="props.stats.icePath && props.stats.icePath.mode !== 'unknown'">
          <span class="truncate text-[var(--text-muted)]">Local:</span>
          <span
            class="truncate text-right font-mono text-[10px] tabular-nums text-[var(--text-secondary)]"
            :title="props.stats.icePath.local"
          >
            {{ props.stats.icePath.local }}
          </span>
          <span class="truncate text-[var(--text-muted)]">Remote:</span>
          <span
            class="truncate text-right font-mono text-[10px] tabular-nums text-[var(--text-secondary)]"
            :title="props.stats.icePath.remote"
          >
            {{ props.stats.icePath.remote }}
          </span>
        </template>

        <span class="truncate text-[var(--text-muted)]">Codec thực tế:</span>
        <span class="truncate text-right font-mono text-[var(--text-primary)]">
          {{ props.stats.actualCodec }}
        </span>

        <span class="truncate text-[var(--text-muted)]">Độ phân giải:</span>
        <span class="truncate text-right font-mono tabular-nums text-[var(--text-secondary)]">
          {{ props.stats.actualResolution }}
        </span>

        <span class="truncate text-[var(--text-muted)]">FPS thực tế:</span>
        <span class="truncate text-right font-mono tabular-nums text-[var(--text-secondary)]">
          {{ props.stats.actualFps }} fps
        </span>

        <span class="truncate text-[var(--text-muted)]">Bitrate thực tế:</span>
        <span class="truncate text-right font-mono tabular-nums text-[var(--accent-text)]">
          {{ props.stats.actualBitrateMbps }} Mbps
        </span>

        <template v-if="props.stats.isTurnBitrateCapped">
          <div class="col-span-2 flex items-center justify-between gap-2 rounded-md border border-[var(--warn-border)] bg-[var(--warn-bg)] px-2 py-0.5 text-[10px] font-semibold tabular-nums text-[var(--warn)]">
            <span>Cap {{ props.stats.bitrateCapMbps ?? 40 }} Mbps (TURN)</span>
            <button
              v-if="props.isBroadcaster"
              type="button"
              class="cursor-pointer rounded border border-[var(--warn-border)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)]"
              @click.stop="emit('retryP2p')"
            >
              Thử lại P2P
            </button>
          </div>
        </template>
        <template v-else-if="props.stats.autoCapMbps">
          <span class="col-span-2 rounded-md border border-[var(--info-border)] bg-[var(--info-bg)] px-2 py-0.5 text-center text-[10px] font-semibold tabular-nums text-[var(--info)]">
            Auto-Cap: {{ props.stats.autoCapMbps }} Mbps
          </span>
        </template>

        <span class="truncate text-[var(--text-muted)]">Ping (RTT):</span>
        <span class="truncate text-right font-mono tabular-nums text-[var(--text-secondary)]">
          {{ props.stats.rttMs !== null ? `${props.stats.rttMs} ms` : '—' }}
        </span>

        <template v-if="props.isBroadcaster && !props.stats.isWebCodecs">
          <span class="truncate text-[var(--text-muted)]">Giới hạn CL:</span>
          <span
            class="truncate text-right font-mono tabular-nums text-[var(--text-secondary)]"
            :title="`Resolution changes: ${props.stats.qualityLimitationResolutionChanges}`"
          >
            {{ props.stats.qualityLimitationReason }}
            <template v-if="props.stats.qualityLimitationResolutionChanges > 0">
              ({{ props.stats.qualityLimitationResolutionChanges }})
            </template>
          </span>
        </template>

        <template v-if="props.stats.isWebCodecs && props.stats.webCodecs">
          <template v-if="props.isBroadcaster">
            <span class="truncate text-[var(--text-muted)]">Encode Queue:</span>
            <span class="truncate text-right font-mono tabular-nums text-[var(--text-secondary)]">
              {{ props.stats.webCodecs.encodeQueueSize ?? 0 }}
            </span>
            <span class="truncate text-[var(--text-muted)]">KF Requests:</span>
            <span class="truncate text-right font-mono tabular-nums text-[var(--text-secondary)]">
              {{ props.stats.webCodecs.kfRequests ?? 0 }}
            </span>
          </template>
          <template v-else>
            <span class="truncate text-[var(--text-muted)]">Decoded FPS:</span>
            <span class="truncate text-right font-mono tabular-nums text-[var(--text-secondary)]">
              {{ props.stats.webCodecs.decodedFps ?? 0 }}
            </span>
            <span class="truncate text-[var(--text-muted)]">Loss / Drop:</span>
            <span class="truncate text-right font-mono tabular-nums text-[var(--text-secondary)]">
              {{ props.stats.webCodecs.lossEvents ?? 0 }} / {{ props.stats.webCodecs.droppedFrames ?? 0 }}
            </span>
          </template>
          <span class="truncate text-[var(--text-muted)]">Epoch:</span>
          <span class="truncate text-right font-mono tabular-nums text-[var(--text-secondary)]">
            {{ props.stats.webCodecs.epoch ?? 0 }}
          </span>
        </template>

        <template v-if="props.stats.implementation">
          <span
            class="col-span-2 truncate pt-1 text-[10px] text-[var(--text-muted)]"
            :title="props.stats.implementation"
          >
            Impl: {{ props.stats.implementation }}
          </span>
        </template>
      </div>

      <p v-else class="text-[var(--text-muted)]">
        {{
          props.isBroadcaster
            ? 'Chờ người xem kết nối để đo phần cứng...'
            : 'Đang chờ luồng truyền tải WebRTC...'
        }}
      </p>

      <p
        v-if="props.isBroadcaster && props.errorMessage"
        class="mt-2 rounded-lg border border-[var(--danger-border)] bg-[var(--danger-bg)] px-2 py-1 text-[11px] text-[var(--danger)]"
      >
        {{ props.errorMessage }}
      </p>
    </div>

    <!-- Edge resize handles -->
    <div
      class="absolute top-2 right-0 bottom-4 w-1.5 cursor-ew-resize touch-none"
      @pointerdown="(e) => onResizeStart(e, 'right')"
      @pointermove="onResizeMove"
      @pointerup="onResizeEnd"
      @pointercancel="onResizeEnd"
    ></div>
    <div
      class="absolute right-4 bottom-0 left-2 h-1.5 cursor-ns-resize touch-none"
      @pointerdown="(e) => onResizeStart(e, 'bottom')"
      @pointermove="onResizeMove"
      @pointerup="onResizeEnd"
      @pointercancel="onResizeEnd"
    ></div>

    <!-- Corner resize grip -->
    <div
      class="absolute right-0 bottom-0 flex h-5 w-5 cursor-nwse-resize touch-none items-end justify-end p-0.5 text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
      title="Kéo để thay đổi kích thước"
      @pointerdown="(e) => onResizeStart(e, 'corner')"
      @pointermove="onResizeMove"
      @pointerup="onResizeEnd"
      @pointercancel="onResizeEnd"
    >
      <svg class="h-3 w-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
        <path d="M10 4L4 10M10 8L8 10" stroke-linecap="round" />
      </svg>
    </div>
  </aside>
</template>
