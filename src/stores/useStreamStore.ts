import { computed, ref, shallowRef } from 'vue';
import { defineStore } from 'pinia';
import {
  child,
  get,
  onChildAdded,
  onChildRemoved,
  onDisconnect,
  onValue,
  push,
  ref as dbRef,
  remove,
  set,
  update,
  type Unsubscribe,
} from 'firebase/database';
import { db } from '../config/firebase';
import {
  applyVideoCodecPreferences,
  applyVideoSenderTuning,
  calculateBalancedBitrateMbps,
  createPeerConnection,
  createTurnFallbackIceWatchdog,
  DEFAULT_MAX_BITRATE_MBPS,
  fetchIceServers,
  getVideoBitrateSdpParams,
  ICE_CHECKING_TIMEOUT_MS,
  injectVideoBitrateSdp,
  isValidCustomRoomId,
  type MaxBitrateMbps,
  type StreamFps,
  type StreamMode,
  type VideoCodecChoice,
} from '../utils/webrtc';
import {
  collectPeerStats,
  type StatsByteSample,
  type StreamStatsSnapshot,
} from '../utils/stats';
import { Av1Sender, probeAv1HwEncoder, type Av1SenderStats } from '../utils/webcodecs/av1Sender';
import {
  Av1Receiver,
  probeAv1HwDecoder,
  type Av1ReceiverStats,
} from '../utils/webcodecs/av1Receiver';
import type { CtrlMessage } from '../utils/webcodecs/protocol';

export interface RoomMeta {
  roomId: string;
  codec: VideoCodecChoice;
  fps: StreamFps;
  maxBitrateMbps: MaxBitrateMbps | number;
}

export interface BroadcastConfig {
  codec: VideoCodecChoice;
  fps: StreamFps;
  maxBitrateMbps?: MaxBitrateMbps;
  captureAudio: boolean;
  customRoomId?: string;
  reuseActiveRoom?: boolean;
}

interface IsolatedAudioTrackConstraints extends MediaTrackConstraints {
  restrictOwnAudio?: boolean;
  suppressLocalAudioPlayback?: boolean;
}

interface IsolatedDisplayMediaOptions extends DisplayMediaStreamOptions {
  audio: boolean | IsolatedAudioTrackConstraints;
  windowAudio?: 'window' | 'system' | 'exclude';
  systemAudio?: 'include' | 'exclude';
}

export type StreamRole = 'idle' | 'broadcaster' | 'viewer';
export type SessionStatus = 'idle' | 'connecting' | 'live' | 'ended' | 'error';
export type HostState = 'waiting' | 'live' | 'ended';

interface OfferPayload {
  sdp: string;
  broadcastSessionId: string;
}

const ROOM_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const HOST_HEARTBEAT_MS = 5000;
const WATCHDOG_INTERVAL_MS = 2500;
const WATCHDOG_STALL_MS = 6000;
const HOST_HEARTBEAT_STALE_MS = 15000;
const MAX_OFFER_JSON_LENGTH = 50000;
const REJOIN_MIN_COOLDOWN_MS = 3000;
const ICE_DISCONNECTED_GRACE_MS = 5000;

function randomId(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) {
    out += ROOM_ALPHABET[b % ROOM_ALPHABET.length];
  }
  return out;
}

function isPeerClosed(pc: RTCPeerConnection): boolean {
  return pc.signalingState === 'closed';
}

function parseOfferPayload(val: unknown, fallbackSessionId: string): OfferPayload | null {
  if (typeof val === 'string' && val) {
    if (val.trimStart().startsWith('{')) {
      try {
        const parsed = JSON.parse(val) as { type?: unknown; sdp?: unknown; broadcastSessionId?: unknown };
        if (typeof parsed.sdp === 'string' && parsed.sdp) {
          return {
            sdp: parsed.sdp,
            broadcastSessionId:
              typeof parsed.broadcastSessionId === 'string'
                ? parsed.broadcastSessionId
                : fallbackSessionId,
          };
        }
      } catch {
        // Fall through to treating string as raw SDP
      }
    }
    return { sdp: val, broadcastSessionId: fallbackSessionId };
  }
  if (val && typeof val === 'object' && 'sdp' in val) {
    const obj = val as { sdp?: unknown; broadcastSessionId?: unknown };
    if (typeof obj.sdp === 'string' && obj.sdp) {
      return {
        sdp: obj.sdp,
        broadcastSessionId:
          typeof obj.broadcastSessionId === 'string'
            ? obj.broadcastSessionId
            : fallbackSessionId,
      };
    }
  }
  return null;
}

export function extractRoomId(raw: string): string {
  const trimmed = raw.trim();
  const match = /\/room\/([a-zA-Z0-9_-]+)/.exec(trimmed);
  if (match) return match[1].toLowerCase();
  return trimmed.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
}

export const useStreamStore = defineStore('stream', () => {
  const role = ref<StreamRole>('idle');
  const status = ref<SessionStatus>('idle');
  const hostState = ref<HostState>('waiting');
  const lastHostHeartbeat = ref<number>(0);
  const hasReceivedOffer = ref<boolean>(false);
  const waitingForOffer = ref<boolean>(false);
  const iceState = ref<string>('new');
  const roomId = ref<string>('');
  const meta = ref<RoomMeta | null>(null);
  const activeMode = ref<StreamMode>('webrtc');
  const viewerCount = ref<number>(0);
  const errorMessage = ref<string | null>(null);
  const stats = ref<StreamStatsSnapshot | null>(null);

  const localStream = shallowRef<MediaStream | null>(null);
  const remoteStream = shallowRef<MediaStream | null>(null);
  const remoteAudioStream = shallowRef<MediaStream | null>(null);

  const isBroadcaster = computed(() => role.value === 'broadcaster');
  const isViewer = computed(() => role.value === 'viewer');

  const viewerPeers = new Map<string, RTCPeerConnection>();
  const viewerAv1Senders = new Map<string, Av1Sender>();
  const viewerAv1Stats = new Map<string, Av1SenderStats>();

  let viewerPc: RTCPeerConnection | null = null;
  let av1Receiver: Av1Receiver | null = null;
  let latestAv1ReceiverStats: Av1ReceiverStats | null = null;

  let videoElementGetter: (() => HTMLVideoElement | null) | null = null;
  let canvasElementGetter: (() => HTMLCanvasElement | null) | null = null;

  let unsubscribers: Unsubscribe[] = [];
  let windowCleanups: Array<() => void> = [];
  let activeDisconnectRef: ReturnType<typeof dbRef> | null = null;
  let activeHostRoomRef: ReturnType<typeof dbRef> | null = null;
  let statsTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let iceDisconnectedTimer: ReturnType<typeof setTimeout> | null = null;
  let stopIceCheckingWatchdog: (() => void) | null = null;

  let prevStatsSample: StatsByteSample | null = null;
  let prevStatsPeer: RTCPeerConnection | null = null;
  let latestRttMs: number | null = null;

  function setMediaGetters(
    getVideo: () => HTMLVideoElement | null,
    getCanvas: () => HTMLCanvasElement | null,
  ): void {
    videoElementGetter = getVideo;
    canvasElementGetter = getCanvas;
  }

  function stopStatsPolling(): void {
    if (statsTimer !== null) {
      clearInterval(statsTimer);
      statsTimer = null;
    }
    prevStatsSample = null;
    prevStatsPeer = null;
    latestRttMs = null;
    stats.value = null;
  }

  function startStatsPolling(): void {
    stopStatsPolling();
    const poll = async () => {
      let targetPc: RTCPeerConnection | null = null;
      let statsRole: 'broadcaster' | 'viewer' = 'viewer';

      if (role.value === 'broadcaster') {
        statsRole = 'broadcaster';
        for (const pc of viewerPeers.values()) {
          if (pc.connectionState === 'connected') {
            targetPc = pc;
            break;
          }
          if (!targetPc) targetPc = pc;
        }
      } else if (role.value === 'viewer') {
        statsRole = 'viewer';
        targetPc = viewerPc;
      }

      if (!targetPc || targetPc.connectionState === 'closed') {
        prevStatsPeer = null;
        prevStatsSample = null;
        stats.value = null;
        return;
      }

      if (prevStatsPeer !== targetPc) {
        prevStatsPeer = targetPc;
        prevStatsSample = null;
      }

      try {
        const result = await collectPeerStats(targetPc, statsRole, prevStatsSample);
        prevStatsSample = result.nextSample;
        latestRttMs = result.snapshot.rttMs;

        for (const sender of viewerAv1Senders.values()) {
          sender.updateRtt(latestRttMs);
        }
        av1Receiver?.updateRtt(latestRttMs);

        if (activeMode.value === 'webcodecs-av1') {
          if (role.value === 'broadcaster') {
            const firstSenderStats = viewerAv1Stats.values().next().value as
              | Av1SenderStats
              | undefined;
            if (firstSenderStats) {
              stats.value = {
                ...result.snapshot,
                acceleration: 'GPU',
                implementation: firstSenderStats.codec,
                actualCodec: 'WebCodecs AV1 (HW)',
                actualFps: firstSenderStats.fps,
                actualBitrateMbps: firstSenderStats.bitrateMbps,
                isWebCodecs: true,
                webCodecs: {
                  encodeQueueSize: firstSenderStats.encodeQueueSize,
                  kfRequests: firstSenderStats.kfRequests,
                  epoch: firstSenderStats.epoch,
                },
              };
              return;
            }
          } else if (role.value === 'viewer' && latestAv1ReceiverStats) {
            const canvas = canvasElementGetter?.();
            stats.value = {
              ...result.snapshot,
              acceleration: 'GPU',
              implementation: 'WebCodecs VideoDecoder',
              actualCodec: 'WebCodecs AV1 (HW)',
              actualFps: latestAv1ReceiverStats.decodedFps,
              actualResolution:
                canvas && canvas.width > 0 ? `${canvas.width}x${canvas.height}` : '—',
              isWebCodecs: true,
              webCodecs: {
                lossEvents: latestAv1ReceiverStats.lossEvents,
                epoch: latestAv1ReceiverStats.epoch,
                decodedFps: latestAv1ReceiverStats.decodedFps,
                droppedFrames: latestAv1ReceiverStats.droppedFrames,
              },
            };
            return;
          }
        }

        stats.value = result.snapshot;
      } catch {
        // Ignore transient getStats errors during peer teardown
      }
    };

    void poll();
    statsTimer = setInterval(() => {
      void poll();
    }, 2000);
  }

  function bindTrickleIce(
    pc: RTCPeerConnection,
    localCandidatesRef: ReturnType<typeof dbRef>,
    remoteCandidatesRef: ReturnType<typeof dbRef>,
    options?: { bufferLocalUntilFlush?: boolean },
  ): {
    flushLocalCandidates: () => Promise<void>;
    flushRemoteCandidates: () => Promise<void>;
    attachRemoteCandidates: () => Unsubscribe;
  } {
    const pendingLocalCandidates: string[] = [];
    const pendingRemoteCandidates: RTCIceCandidateInit[] = [];
    let localReady = !options?.bufferLocalUntilFlush;
    let remoteReady = false;

    const pushLocalCandidate = (json: string): Promise<void> =>
      push(localCandidatesRef, json)
        .then(() => undefined)
        .catch(() => {
          // Ignore transient candidate write errors during teardown
        });

    pc.onicecandidate = (event) => {
      if (!event.candidate || isPeerClosed(pc)) return;
      const json = JSON.stringify(event.candidate.toJSON());
      if (!localReady) {
        pendingLocalCandidates.push(json);
        return;
      }
      void pushLocalCandidate(json);
    };

    const flushLocalCandidates = async (): Promise<void> => {
      localReady = true;
      const buffered = pendingLocalCandidates.splice(0, pendingLocalCandidates.length);
      for (const json of buffered) {
        if (isPeerClosed(pc)) break;
        await pushLocalCandidate(json);
      }
    };

    const addCandidateSafe = async (candidateInit: RTCIceCandidateInit): Promise<void> => {
      if (isPeerClosed(pc)) return;
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidateInit));
      } catch {
        // Ignore stale or incompatible ICE candidates
      }
    };

    const attachRemoteCandidates = (): Unsubscribe =>
      onChildAdded(remoteCandidatesRef, (snap) => {
        const raw = snap.val();
        if (typeof raw !== 'string' || !raw || isPeerClosed(pc)) return;
        try {
          const parsed = JSON.parse(raw) as RTCIceCandidateInit;
          if (!remoteReady || !pc.remoteDescription) {
            pendingRemoteCandidates.push(parsed);
            return;
          }
          void addCandidateSafe(parsed);
        } catch {
          // Ignore malformed ICE candidate payloads
        }
      });

    const flushRemoteCandidates = async (): Promise<void> => {
      remoteReady = true;
      while (pendingRemoteCandidates.length > 0 && !isPeerClosed(pc)) {
        const next = pendingRemoteCandidates.shift();
        if (next) {
          await addCandidateSafe(next);
        }
      }
    };

    return { flushLocalCandidates, flushRemoteCandidates, attachRemoteCandidates };
  }

  function closePeer(pc: RTCPeerConnection): void {
    pc.onicecandidate = null;
    pc.oniceconnectionstatechange = null;
    pc.onconnectionstatechange = null;
    pc.ontrack = null;
    pc.ondatachannel = null;
    pc.close();
  }

  function clearTimers(): void {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    if (iceDisconnectedTimer !== null) {
      clearTimeout(iceDisconnectedTimer);
      iceDisconnectedTimer = null;
    }
    stopIceCheckingWatchdog?.();
    stopIceCheckingWatchdog = null;
  }

  function clearListenersAndPeers(keepLocalStream = false): void {
    stopStatsPolling();
    clearTimers();

    for (const cleanup of windowCleanups) cleanup();
    windowCleanups = [];

    for (const unsub of unsubscribers) unsub();
    unsubscribers = [];

    for (const sender of viewerAv1Senders.values()) {
      sender.dispose();
    }
    viewerAv1Senders.clear();
    viewerAv1Stats.clear();

    if (av1Receiver) {
      av1Receiver.dispose();
      av1Receiver = null;
    }
    latestAv1ReceiverStats = null;

    for (const pc of viewerPeers.values()) {
      closePeer(pc);
    }
    viewerPeers.clear();
    viewerCount.value = 0;

    if (viewerPc) {
      closePeer(viewerPc);
      viewerPc = null;
    }
    iceState.value = 'new';
    activeMode.value = 'webrtc';

    if (!keepLocalStream && localStream.value) {
      for (const track of localStream.value.getTracks()) {
        track.onended = null;
        track.stop();
      }
      localStream.value = null;
    }

    if (remoteStream.value) {
      for (const track of remoteStream.value.getTracks()) {
        track.stop();
      }
      remoteStream.value = null;
    }

    if (remoteAudioStream.value) {
      for (const track of remoteAudioStream.value.getTracks()) {
        track.stop();
      }
      remoteAudioStream.value = null;
    }
  }

  async function cleanupFirebaseNode(markHostEnded = true): Promise<void> {
    const nodeRef = activeDisconnectRef;
    activeDisconnectRef = null;
    if (nodeRef) {
      try {
        await onDisconnect(nodeRef).cancel();
      } catch {
        // Ignore cancel errors
      }
      try {
        await remove(nodeRef);
      } catch {
        // Ignore remove errors
      }
    }

    const hostRef = activeHostRoomRef;
    activeHostRoomRef = null;
    if (hostRef) {
      try {
        await onDisconnect(hostRef).cancel();
      } catch {
        // Ignore cancel errors
      }
      if (!markHostEnded) return;

      const updates: Record<string, unknown> = { hostState: 'ended' };
      try {
        const viewersSnap = await get(child(hostRef, 'viewers'));
        if (viewersSnap.exists()) {
          const viewersVal = viewersSnap.val() as Record<string, unknown>;
          for (const vId of Object.keys(viewersVal)) {
            updates[`viewers/${vId}/offer`] = null;
            updates[`viewers/${vId}/answer`] = null;
            updates[`viewers/${vId}/broadcasterCandidates`] = null;
            updates[`viewers/${vId}/viewerCandidates`] = null;
          }
        }
      } catch {
        // Best-effort cleanup of viewer signaling nodes
      }
      try {
        await update(hostRef, updates);
      } catch {
        // Ignore update errors
      }
    }
  }

  async function stopStream(markHostEnded = true): Promise<void> {
    clearListenersAndPeers(false);
    await cleanupFirebaseNode(markHostEnded);
    role.value = 'idle';
    status.value = 'idle';
    hostState.value = 'waiting';
    lastHostHeartbeat.value = 0;
    hasReceivedOffer.value = false;
    waitingForOffer.value = false;
    roomId.value = '';
    meta.value = null;
    errorMessage.value = null;
  }

  async function startBroadcast(config: BroadcastConfig): Promise<string> {
    const rawCustomId = config.customRoomId?.trim() ?? '';
    if (rawCustomId && !isValidCustomRoomId(rawCustomId)) {
      throw new Error(
        'Mã phòng tùy chỉnh phải dài 4–20 ký tự, chỉ gồm chữ thường a-z, số 0-9 và dấu gạch ngang (-).',
      );
    }

    const reuseSameRoom =
      Boolean(config.reuseActiveRoom) &&
      role.value === 'broadcaster' &&
      Boolean(roomId.value) &&
      (!rawCustomId || rawCustomId === roomId.value);

    const targetRoomId = reuseSameRoom ? roomId.value : rawCustomId || randomId(6);
    const prevStream = reuseSameRoom ? localStream.value : null;

    if (reuseSameRoom) {
      clearListenersAndPeers(true);
    } else {
      await stopStream();
    }
    errorMessage.value = null;

    let stream = prevStream;
    if (!stream || stream.getVideoTracks()[0]?.readyState === 'ended') {
      const displayOptions: IsolatedDisplayMediaOptions = {
        video: {
          width: { ideal: 1920 },
          height: { ideal: 1080 },
          frameRate: { ideal: config.fps, max: config.fps },
        },
        audio: config.captureAudio
          ? {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
              restrictOwnAudio: true,
              suppressLocalAudioPlayback: false,
            }
          : false,
        windowAudio: config.captureAudio ? 'window' : 'exclude',
        systemAudio: config.captureAudio ? 'include' : 'exclude',
      };
      stream = await navigator.mediaDevices.getDisplayMedia(displayOptions);
    }

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack && 'contentHint' in videoTrack) {
      videoTrack.contentHint = 'motion';
    }
    if (videoTrack?.readyState === 'ended') {
      for (const track of stream.getTracks()) track.stop();
      throw new Error('Bạn đã dừng chia sẻ màn hình.');
    }

    const settings = videoTrack?.getSettings();
    const nativeWidth = settings?.width || 1920;
    const nativeHeight = settings?.height || 1080;
    const baseMaxBitrateMbps = config.maxBitrateMbps ?? DEFAULT_MAX_BITRATE_MBPS;
    const sdpBitrateParams = getVideoBitrateSdpParams(config.fps, baseMaxBitrateMbps);

    const canHostWebCodecsAv1 =
      config.codec === 'av1' &&
      'MediaStreamTrackProcessor' in globalThis &&
      Boolean(
        await probeAv1HwEncoder(
          nativeWidth,
          nativeHeight,
          config.fps,
          baseMaxBitrateMbps * 1_000_000,
        ),
      );
    const webrtcFallbackCodec: VideoCodecChoice =
      config.codec === 'av1' && canHostWebCodecsAv1 ? 'h265' : config.codec;

    const iceServers = await fetchIceServers();
    if ((videoTrack?.readyState as string | undefined) === 'ended') {
      for (const track of stream.getTracks()) track.stop();
      throw new Error('Bạn đã dừng chia sẻ màn hình.');
    }

    const broadcastSessionId = randomId(10);
    const roomRef = dbRef(db, `rooms/${targetRoomId}`);
    const roomMeta: RoomMeta = {
      roomId: targetRoomId,
      codec: config.codec,
      fps: config.fps,
      maxBitrateMbps: baseMaxBitrateMbps,
    };

    role.value = 'broadcaster';
    status.value = 'live';
    hostState.value = 'live';
    roomId.value = targetRoomId;
    meta.value = roomMeta;
    localStream.value = stream;
    activeMode.value = 'webrtc';

    if (videoTrack) {
      videoTrack.onended = () => {
        void stopStream(true).then(() => {
          status.value = 'ended';
          hostState.value = 'ended';
          errorMessage.value = 'Bạn đã dừng chia sẻ màn hình.';
        });
      };
    }

    activeHostRoomRef = roomRef;
    await onDisconnect(roomRef).update({ hostState: 'ended' });

    if (!reuseSameRoom) {
      // Clean up any stale room signaling data when creating/reusing a room ID
      await remove(roomRef);
      await set(roomRef, {
        createdAt: Date.now(),
        broadcastSessionId,
        hostState: 'live' as HostState,
        hostHeartbeat: Date.now(),
        meta: roomMeta,
      });
    } else {
      await update(roomRef, {
        broadcastSessionId,
        hostState: 'live' as HostState,
        hostHeartbeat: Date.now(),
        meta: roomMeta,
      });
    }

    const connectedRef = dbRef(db, '.info/connected');
    let firstConnectedEvent = true;
    const unsubConnected = onValue(connectedRef, (snap) => {
      if (role.value !== 'broadcaster' || roomId.value !== targetRoomId || status.value !== 'live') {
        return;
      }
      if (snap.val() !== true) return;
      if (firstConnectedEvent) {
        firstConnectedEvent = false;
        return;
      }
      void onDisconnect(roomRef)
        .update({ hostState: 'ended' })
        .then(() =>
          update(roomRef, {
            hostState: 'live' as HostState,
            hostHeartbeat: Date.now(),
          }),
        )
        .catch((err) => {
          console.error('[Host] Failed to restore hostState on reconnect:', err);
        });
    });
    unsubscribers.push(unsubConnected);

    heartbeatTimer = setInterval(() => {
      if (role.value !== 'broadcaster' || roomId.value !== targetRoomId) return;
      void set(child(roomRef, 'hostHeartbeat'), Date.now()).catch(() => {});
    }, HOST_HEARTBEAT_MS);

    const viewersRef = child(roomRef, 'viewers');
    const viewerCleanups = new Map<string, () => void>();
    const handledViewerSession = new Map<string, string>();
    const handledRejoinTs = new Map<string, number>();
    const isNegotiating = new Set<string>();

    const syncBroadcasterIceState = (): void => {
      if (role.value !== 'broadcaster') return;
      const states = [...viewerPeers.values()].map((peer) => peer.iceConnectionState);
      if (states.some((s) => s === 'completed')) iceState.value = 'completed';
      else if (states.some((s) => s === 'connected')) iceState.value = 'connected';
      else if (states.some((s) => s === 'checking')) iceState.value = 'checking';
      else if (states.length > 0) iceState.value = states[0];
      else iceState.value = 'new';
    };

    const rebalancePeers = async (): Promise<void> => {
      const effectiveBitrate = calculateBalancedBitrateMbps(baseMaxBitrateMbps, viewerPeers.size);
      if (meta.value && role.value === 'broadcaster' && roomId.value === targetRoomId) {
        meta.value = { ...meta.value, maxBitrateMbps: effectiveBitrate };
      }
      await Promise.all(
        [...viewerPeers.values()].map(async (peer) => {
          if (isPeerClosed(peer) || !peer.currentRemoteDescription) return;
          const videoSender = peer.getSenders().find((s) => s.track?.kind === 'video');
          if (!videoSender) return;
          try {
            await applyVideoSenderTuning(videoSender, {
              codec: webrtcFallbackCodec,
              maxFps: config.fps,
              maxBitrateBps: effectiveBitrate * 1_000_000,
            });
          } catch {
            // Ignore transient sender errors during peer churn
          }
        }),
      );
    };

    const cleanupViewerEntry = (viewerId: string): void => {
      viewerCleanups.get(viewerId)?.();
      viewerCleanups.delete(viewerId);
      const av1Sender = viewerAv1Senders.get(viewerId);
      if (av1Sender) {
        av1Sender.dispose();
        viewerAv1Senders.delete(viewerId);
      }
      viewerAv1Stats.delete(viewerId);
      const pc = viewerPeers.get(viewerId);
      if (pc) {
        closePeer(pc);
        viewerPeers.delete(viewerId);
      }
      viewerCount.value = viewerPeers.size;
      syncBroadcasterIceState();
    };

    const connectViewerPeer = async (viewerId: string): Promise<void> => {
      if (role.value !== 'broadcaster' || roomId.value !== targetRoomId) return;
      if (isNegotiating.has(viewerId)) {
        console.warn(`[Host] Skipping overlapping negotiation for viewer ${viewerId}`);
        return;
      }
      isNegotiating.add(viewerId);
      const offerPath = `rooms/${targetRoomId}/viewers/${viewerId}/offer`;

      try {
        cleanupViewerEntry(viewerId);

        const viewerNodeRef = child(viewersRef, viewerId);
        const pc = createPeerConnection(iceServers);
        viewerPeers.set(viewerId, pc);
        viewerCount.value = viewerPeers.size;

        const stopIceWatch = createTurnFallbackIceWatchdog(
          pc,
          () => {
            if (viewerPeers.get(viewerId) === pc) {
              iceState.value = 'failed';
            }
          },
          ICE_CHECKING_TIMEOUT_MS,
        );

        pc.oniceconnectionstatechange = syncBroadcasterIceState;
        syncBroadcasterIceState();
        void rebalancePeers();

        // Buffer local ICE candidates until the new offer is atomically saved to Firebase
        const { flushLocalCandidates, flushRemoteCandidates, attachRemoteCandidates } =
          bindTrickleIce(
            pc,
            child(viewerNodeRef, 'broadcasterCandidates'),
            child(viewerNodeRef, 'viewerCandidates'),
            { bufferLocalUntilFlush: true },
          );

        let ctrlDc: RTCDataChannel | null = null;
        let videoDc: RTCDataChannel | null = null;

        if (canHostWebCodecsAv1) {
          ctrlDc = pc.createDataChannel('ctrl', { ordered: true });
          videoDc = pc.createDataChannel('av1-video', { ordered: false, maxRetransmits: 0 });
          videoDc.binaryType = 'arraybuffer';

          ctrlDc.onmessage = async (event) => {
            if (typeof event.data !== 'string' || !ctrlDc || !videoDc) return;
            try {
              const msg = JSON.parse(event.data) as CtrlMessage;
              if (msg.type === 'viewer-caps') {
                if (msg.av1HwDecode && !viewerAv1Senders.has(viewerId) && videoTrack) {
                  const videoSender = pc.getSenders().find((s) => s.track?.kind === 'video');
                  if (videoSender) {
                    await videoSender.replaceTrack(null).catch(() => {});
                  }
                  const sender = new Av1Sender({
                    videoTrack,
                    ctrlDc,
                    videoDc,
                    targetFps: config.fps,
                    maxBitrateBps: baseMaxBitrateMbps * 1_000_000,
                    onStats: (s) => {
                      viewerAv1Stats.set(viewerId, s);
                    },
                  });
                  viewerAv1Senders.set(viewerId, sender);
                  activeMode.value = 'webcodecs-av1';
                  await sender.start();
                }
                return;
              }
              viewerAv1Senders.get(viewerId)?.handleCtrlMessage(msg);
            } catch {
              // Ignore malformed ctrl messages
            }
          };
        }

        let unsubCandidates: Unsubscribe | null = null;
        let unsubAnswer: Unsubscribe | null = null;
        const cleanup = () => {
          stopIceWatch();
          unsubCandidates?.();
          unsubAnswer?.();
        };
        viewerCleanups.set(viewerId, cleanup);
        unsubscribers.push(cleanup);

        for (const track of stream.getTracks()) {
          pc.addTrack(track, stream);
        }

        applyVideoCodecPreferences(pc, webrtcFallbackCodec);

        const offer = await pc.createOffer();
        if (offer.sdp) {
          offer.sdp = injectVideoBitrateSdp(offer.sdp, sdpBitrateParams);
        }
        await pc.setLocalDescription(offer);

        if (
          role.value !== 'broadcaster' ||
          roomId.value !== targetRoomId ||
          viewerPeers.get(viewerId) !== pc ||
          isPeerClosed(pc)
        ) {
          return;
        }

        const offerSdp = injectVideoBitrateSdp(
          pc.localDescription?.sdp ?? offer.sdp ?? '',
          sdpBitrateParams,
        );
        const offerJson = JSON.stringify({
          type: pc.localDescription?.type ?? offer.type,
          sdp: offerSdp,
        });

        if (!offerSdp || offerJson.length > MAX_OFFER_JSON_LENGTH) {
          const msg = `Offer SDP không hợp lệ hoặc vượt ngưỡng ${MAX_OFFER_JSON_LENGTH} ký tự (path=${offerPath}, length=${offerJson.length}).`;
          console.error('[Host]', msg);
          errorMessage.value = msg;
          cleanupViewerEntry(viewerId);
          return;
        }

        try {
          // Atomically replace old signaling fields and write the new offer together
          await update(viewerNodeRef, {
            offer: offerJson,
            broadcastSessionId,
            answer: null,
            viewerCandidates: null,
            broadcasterCandidates: null,
          });
        } catch (writeErr) {
          const msg = `Ghi offer lên Firebase thất bại (path=${offerPath}, length=${offerJson.length}).`;
          console.error('[Host]', msg, writeErr);
          errorMessage.value = `${msg} ${writeErr instanceof Error ? writeErr.message : ''}`.trim();
          cleanupViewerEntry(viewerId);
          return;
        }

        if (
          role.value !== 'broadcaster' ||
          roomId.value !== targetRoomId ||
          viewerPeers.get(viewerId) !== pc ||
          isPeerClosed(pc)
        ) {
          return;
        }

        errorMessage.value = null;
        unsubCandidates = attachRemoteCandidates();
        await flushLocalCandidates();

        const answerRef = child(viewerNodeRef, 'answer');
        let answerHandled = false;
        unsubAnswer = onValue(answerRef, async (answerSnap) => {
          const rawAnswer = answerSnap.val();
          if (
            answerHandled ||
            typeof rawAnswer !== 'string' ||
            !rawAnswer ||
            pc.currentRemoteDescription ||
            isPeerClosed(pc)
          ) {
            return;
          }

          answerHandled = true;
          unsubAnswer?.();

          try {
            const answerSdp = injectVideoBitrateSdp(rawAnswer, sdpBitrateParams);
            await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
            await flushRemoteCandidates();
            const effectiveBitrate = calculateBalancedBitrateMbps(
              baseMaxBitrateMbps,
              viewerPeers.size,
            );
            const videoSender = pc.getSenders().find((s) => s.track?.kind === 'video');
            if (videoSender && !viewerAv1Senders.has(viewerId)) {
              await applyVideoSenderTuning(videoSender, {
                codec: webrtcFallbackCodec,
                maxFps: roomMeta.fps,
                maxBitrateBps: effectiveBitrate * 1_000_000,
              });
            }
          } catch (err) {
            console.error(`[Host] Failed to apply answer for ${viewerId}:`, err);
            errorMessage.value =
              err instanceof Error ? err.message : 'Lỗi thiết lập kết nối P2P với người xem.';
          }
        });
      } catch (err) {
        console.error(`[Host] Failed to negotiate offer (path=${offerPath}):`, err);
        cleanupViewerEntry(viewerId);
        void rebalancePeers();
        errorMessage.value = err instanceof Error ? err.message : 'Không thể tạo SDP Offer.';
      } finally {
        isNegotiating.delete(viewerId);
      }
    };

    const handleViewerSnapshot = (viewerId: string, val: unknown): void => {
      if (!val || typeof val !== 'object' || role.value !== 'broadcaster') return;
      const data = val as { viewerSessionId?: unknown; rejoinRequest?: unknown };
      const vSession = typeof data.viewerSessionId === 'string' ? data.viewerSessionId : viewerId;
      const rejoinTs = typeof data.rejoinRequest === 'number' ? data.rejoinRequest : 0;

      const prevSession = handledViewerSession.get(viewerId);
      const prevRejoin = handledRejoinTs.get(viewerId) ?? 0;
      const existingPc = viewerPeers.get(viewerId);

      const isHealthyExisting =
        existingPc &&
        !isPeerClosed(existingPc) &&
        (existingPc.iceConnectionState === 'connected' ||
          existingPc.iceConnectionState === 'completed' ||
          existingPc.iceConnectionState === 'checking');

      if (prevSession === vSession && rejoinTs <= prevRejoin) {
        return;
      }

      if (prevSession === vSession && rejoinTs > prevRejoin) {
        handledRejoinTs.set(viewerId, rejoinTs);
        const av1Sender = viewerAv1Senders.get(viewerId);
        if (av1Sender && isHealthyExisting) {
          av1Sender.resendConfigAndKeyframe();
          return;
        }
      }

      handledViewerSession.set(viewerId, vSession);
      handledRejoinTs.set(viewerId, rejoinTs);
      void connectViewerPeer(viewerId);
    };

    const unsubViewers = onValue(viewersRef, (snap) => {
      if (role.value !== 'broadcaster') return;
      const val = snap.val() as Record<string, unknown> | null;
      const currentIds = new Set(val ? Object.keys(val) : []);

      for (const existingId of [...viewerPeers.keys()]) {
        if (!currentIds.has(existingId)) {
          handledViewerSession.delete(existingId);
          handledRejoinTs.delete(existingId);
          cleanupViewerEntry(existingId);
        }
      }

      if (val) {
        for (const [vId, vData] of Object.entries(val)) {
          handleViewerSnapshot(vId, vData);
        }
      }
      void rebalancePeers();
    });

    unsubscribers.push(unsubViewers);
    startStatsPolling();
    return targetRoomId;
  }

  async function joinRoom(targetId: string): Promise<void> {
    const cleanId = extractRoomId(targetId);
    if (!cleanId) {
      status.value = 'error';
      errorMessage.value = 'Mã phòng không hợp lệ.';
      return;
    }

    if (role.value === 'broadcaster' && roomId.value === cleanId && localStream.value) {
      return;
    }

    await stopStream();
    role.value = 'viewer';
    status.value = 'connecting';
    roomId.value = cleanId;
    errorMessage.value = null;

    const roomRef = dbRef(db, `rooms/${cleanId}`);
    const viewersRef = child(roomRef, 'viewers');
    const viewerId = randomId(8);
    let viewerSessionId = randomId(8);
    const myViewerRef = child(viewersRef, viewerId);
    activeDisconnectRef = myViewerRef;

    await onDisconnect(myViewerRef).remove();
    await set(myViewerRef, {
      viewerSessionId,
      joinedAt: Date.now(),
    });

    const iceServers = await fetchIceServers();
    if (role.value !== 'viewer' || roomId.value !== cleanId) return;

    let currentHostState: HostState = 'waiting';
    let currentBroadcastSessionId = '';
    let activeOfferKey = '';
    let liveSinceMs: number | null = null;
    let lastRejoinSentAt = 0;
    let rejoinBackoffCount = 0;
    let unsubOfferListener: Unsubscribe | null = null;
    let unsubCandidateListener: Unsubscribe | null = null;

    const cleanupCurrentPeer = () => {
      if (iceDisconnectedTimer !== null) {
        clearTimeout(iceDisconnectedTimer);
        iceDisconnectedTimer = null;
      }
      stopIceCheckingWatchdog?.();
      stopIceCheckingWatchdog = null;
      unsubCandidateListener?.();
      unsubCandidateListener = null;

      if (av1Receiver) {
        av1Receiver.dispose();
        av1Receiver = null;
      }
      latestAv1ReceiverStats = null;
      if (viewerPc) {
        closePeer(viewerPc);
        viewerPc = null;
      }
      if (remoteStream.value) {
        for (const t of remoteStream.value.getTracks()) t.stop();
        remoteStream.value = null;
      }
      if (remoteAudioStream.value) {
        for (const t of remoteAudioStream.value.getTracks()) t.stop();
        remoteAudioStream.value = null;
      }
      activeMode.value = 'webrtc';
    };

    const isViewerHealthy = (): boolean => {
      if (!viewerPc || isPeerClosed(viewerPc)) return false;
      const iceOk =
        viewerPc.iceConnectionState === 'connected' ||
        viewerPc.iceConnectionState === 'completed';
      if (!iceOk) return false;

      if (activeMode.value === 'webcodecs-av1') {
        return Boolean(av1Receiver?.getHasDecodedFrame());
      }
      const videoEl = videoElementGetter?.();
      return Boolean(videoEl && videoEl.readyState >= 2);
    };

    const sendRejoinRequest = async (resetSession = false): Promise<void> => {
      if (role.value !== 'viewer' || roomId.value !== cleanId) return;
      const now = Date.now();
      const cooldown = Math.min(10_000, REJOIN_MIN_COOLDOWN_MS + rejoinBackoffCount * 1500);
      if (now - lastRejoinSentAt < cooldown) return;

      lastRejoinSentAt = now;
      rejoinBackoffCount++;
      if (resetSession) {
        viewerSessionId = randomId(8);
        activeOfferKey = '';
      }
      try {
        console.log(
          `[Viewer] Sending rejoinRequest room=${cleanId} viewer=${viewerId} resetSession=${resetSession}`,
        );
        await update(myViewerRef, {
          viewerSessionId,
          rejoinRequest: now,
        });
      } catch {
        // Ignore transient write errors
      }
    };

    const setupOfferPeer = async (offer: OfferPayload, roomMeta: RoomMeta): Promise<void> => {
      cleanupCurrentPeer();
      if (role.value !== 'viewer' || roomId.value !== cleanId) return;

      status.value = 'connecting';
      errorMessage.value = null;

      const pc = createPeerConnection(iceServers);
      viewerPc = pc;
      iceState.value = pc.iceConnectionState;

      stopIceCheckingWatchdog = createTurnFallbackIceWatchdog(
        pc,
        () => {
          if (viewerPc === pc) {
            iceState.value = 'failed';
            void sendRejoinRequest(true);
          }
        },
        ICE_CHECKING_TIMEOUT_MS,
      );

      const { flushRemoteCandidates, attachRemoteCandidates } = bindTrickleIce(
        pc,
        child(myViewerRef, 'viewerCandidates'),
        child(myViewerRef, 'broadcasterCandidates'),
      );
      unsubCandidateListener = attachRemoteCandidates();

      let ctrlDc: RTCDataChannel | null = null;
      let videoDc: RTCDataChannel | null = null;

      const maybeInitAv1Receiver = () => {
        if (!ctrlDc || !videoDc || av1Receiver) return;
        av1Receiver = new Av1Receiver({
          ctrlDc,
          videoDc,
          getCanvas: () => canvasElementGetter?.() ?? null,
          onFirstFrame: () => {
            rejoinBackoffCount = 0;
            status.value = 'live';
            errorMessage.value = null;
          },
          onStats: (s) => {
            latestAv1ReceiverStats = s;
          },
        });
      };

      pc.ondatachannel = (event) => {
        const dc = event.channel;
        if (dc.label === 'ctrl') {
          ctrlDc = dc;
          dc.onopen = async () => {
            const av1HwDecode = await probeAv1HwDecoder(1920, 1080, roomMeta.fps);
            const caps: CtrlMessage = {
              type: 'viewer-caps',
              av1HwDecode,
              maxWidth: window.screen?.width || 1920,
              maxHeight: window.screen?.height || 1080,
              maxFps: roomMeta.fps,
            };
            if (dc.readyState === 'open') {
              dc.send(JSON.stringify(caps));
            }
          };
          dc.onmessage = (msgEv) => {
            if (typeof msgEv.data !== 'string') return;
            try {
              const parsed = JSON.parse(msgEv.data) as CtrlMessage;
              if (parsed.type === 'av1-config') {
                activeMode.value = 'webcodecs-av1';
                maybeInitAv1Receiver();
                av1Receiver?.handleCtrlMessage(parsed);
              }
            } catch {
              // Ignore malformed ctrl message
            }
          };
          maybeInitAv1Receiver();
        } else if (dc.label === 'av1-video') {
          videoDc = dc;
          videoDc.binaryType = 'arraybuffer';
          maybeInitAv1Receiver();
        }
      };

      pc.ontrack = (event) => {
        const incomingTracks = event.streams[0]?.getTracks() ?? [event.track];
        const nextStream = new MediaStream(remoteStream.value ? remoteStream.value.getTracks() : []);
        const nextAudio = new MediaStream(
          remoteAudioStream.value ? remoteAudioStream.value.getTracks() : [],
        );

        for (const track of incomingTracks) {
          if (!nextStream.getTracks().some((t) => t.id === track.id)) {
            nextStream.addTrack(track);
          }
          if (track.kind === 'audio' && !nextAudio.getTracks().some((t) => t.id === track.id)) {
            nextAudio.addTrack(track);
          }
          track.onunmute = () => {
            if (activeMode.value === 'webrtc') {
              remoteStream.value = new MediaStream(nextStream.getTracks());
            }
          };
        }

        remoteStream.value = nextStream;
        remoteAudioStream.value = nextAudio;
        rejoinBackoffCount = 0;
        status.value = 'live';
      };

      pc.oniceconnectionstatechange = () => {
        if (viewerPc !== pc) return;
        iceState.value = pc.iceConnectionState;

        if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
          if (iceDisconnectedTimer !== null) {
            clearTimeout(iceDisconnectedTimer);
            iceDisconnectedTimer = null;
          }
          errorMessage.value = null;
        } else if (pc.iceConnectionState === 'failed') {
          void sendRejoinRequest(true);
        } else if (pc.iceConnectionState === 'disconnected') {
          if (iceDisconnectedTimer === null) {
            iceDisconnectedTimer = setTimeout(() => {
              iceDisconnectedTimer = null;
              if (viewerPc === pc && pc.iceConnectionState === 'disconnected') {
                void sendRejoinRequest(true);
              }
            }, ICE_DISCONNECTED_GRACE_MS);
          }
        }
      };

      pc.onconnectionstatechange = () => {
        if (viewerPc !== pc) return;
        if (pc.connectionState === 'connected') {
          status.value = 'live';
          errorMessage.value = null;
        } else if (pc.connectionState === 'failed') {
          void sendRejoinRequest(true);
        }
      };

      try {
        const sdpParams = getVideoBitrateSdpParams(roomMeta.fps, roomMeta.maxBitrateMbps);
        const offerSdp = injectVideoBitrateSdp(offer.sdp, sdpParams);
        await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
        await flushRemoteCandidates();

        const answer = await pc.createAnswer();
        if (answer.sdp) {
          answer.sdp = injectVideoBitrateSdp(answer.sdp, sdpParams);
        }
        await pc.setLocalDescription(answer);

        if (
          role.value !== 'viewer' ||
          roomId.value !== cleanId ||
          viewerPc !== pc ||
          isPeerClosed(pc)
        ) {
          return;
        }

        const answerSdp = injectVideoBitrateSdp(
          pc.localDescription?.sdp ?? answer.sdp ?? '',
          sdpParams,
        );
        await set(child(myViewerRef, 'answer'), answerSdp);
      } catch (err) {
        errorMessage.value =
          err instanceof Error ? err.message : 'Không thể phản hồi SDP Answer tới người phát.';
        void sendRejoinRequest(true);
      }
    };

    const unsubRoom = onValue(roomRef, (snap) => {
      if (role.value !== 'viewer' || roomId.value !== cleanId) return;
      if (!snap.exists()) {
        currentHostState = 'waiting';
        hostState.value = 'waiting';
        hasReceivedOffer.value = false;
        waitingForOffer.value = false;
        liveSinceMs = null;
        cleanupCurrentPeer();
        status.value = 'connecting';
        errorMessage.value = 'Đang chờ người phát mở phòng hoặc bắt đầu chia sẻ...';
        return;
      }

      const data = snap.val() as {
        meta?: RoomMeta;
        hostState?: HostState;
        hostHeartbeat?: number;
        broadcastSessionId?: string;
      };

      if (data.meta) {
        meta.value = data.meta;
      }
      if (typeof data.hostHeartbeat === 'number') {
        lastHostHeartbeat.value = data.hostHeartbeat;
      }

      const nextHostState: HostState = data.hostState ?? (data.meta ? 'live' : 'waiting');
      const nextSessionId = data.broadcastSessionId ?? '';
      const heartbeatRecent =
        lastHostHeartbeat.value > 0 && Date.now() - lastHostHeartbeat.value <= HOST_HEARTBEAT_STALE_MS;

      if (nextHostState === 'ended') {
        if (heartbeatRecent) {
          // Host heartbeat is still fresh; wait briefly for host reconnect to restore 'live'
          currentHostState = 'waiting';
          hostState.value = 'waiting';
          status.value = 'connecting';
          return;
        }
        currentHostState = 'ended';
        hostState.value = 'ended';
        hasReceivedOffer.value = false;
        waitingForOffer.value = false;
        liveSinceMs = null;
        cleanupCurrentPeer();
        status.value = 'ended';
        errorMessage.value = null;
        return;
      }

      if (nextHostState === 'live') {
        if (currentHostState !== 'live') {
          liveSinceMs = Date.now();
          hasReceivedOffer.value = false;
          waitingForOffer.value = false;
          errorMessage.value = null;
          status.value = 'connecting';
        }
        currentHostState = 'live';
        hostState.value = 'live';

        if (nextSessionId && nextSessionId !== currentBroadcastSessionId) {
          currentBroadcastSessionId = nextSessionId;
          activeOfferKey = '';
          hasReceivedOffer.value = false;
          waitingForOffer.value = false;
          liveSinceMs = Date.now();
          rejoinBackoffCount = 0;
        }
      } else {
        currentHostState = 'waiting';
        hostState.value = 'waiting';
        liveSinceMs = null;
        status.value = 'connecting';
      }
    });

    unsubOfferListener = onValue(child(myViewerRef, 'offer'), (offerSnap) => {
      if (role.value !== 'viewer' || roomId.value !== cleanId) return;
      const roomMeta = meta.value;
      if (!roomMeta) return;

      const parsed = parseOfferPayload(offerSnap.val(), currentBroadcastSessionId);
      if (!parsed) return;

      const offerKey = `${parsed.broadcastSessionId}:${parsed.sdp}`;
      if (offerKey === activeOfferKey) return;
      activeOfferKey = offerKey;
      hasReceivedOffer.value = true;
      waitingForOffer.value = false;

      void setupOfferPeer(parsed, roomMeta);
    });

    const activeViewerIds = new Set<string>();
    const unsubViewerAdded = onChildAdded(viewersRef, (snap) => {
      if (snap.key) {
        activeViewerIds.add(snap.key);
        viewerCount.value = activeViewerIds.size;
      }
    });
    const unsubViewerRemoved = onChildRemoved(viewersRef, (snap) => {
      if (snap.key) {
        activeViewerIds.delete(snap.key);
        viewerCount.value = activeViewerIds.size;
      }
    });

    watchdogTimer = setInterval(() => {
      if (role.value !== 'viewer' || roomId.value !== cleanId) return;
      if (currentHostState === 'ended') return;
      if (currentHostState !== 'live' || liveSinceMs === null) return;
      if (isViewerHealthy()) {
        rejoinBackoffCount = 0;
        waitingForOffer.value = false;
        return;
      }
      if (Date.now() - liveSinceMs >= WATCHDOG_STALL_MS) {
        if (!hasReceivedOffer.value) {
          waitingForOffer.value = true;
        }
        void sendRejoinRequest(false);
      }
    }, WATCHDOG_INTERVAL_MS);

    const handleResumeCheck = () => {
      if (role.value !== 'viewer' || roomId.value !== cleanId) return;
      if (document.visibilityState === 'visible' && currentHostState === 'live' && !isViewerHealthy()) {
        void sendRejoinRequest(true);
      }
    };
    const handleOnline = () => {
      if (role.value !== 'viewer' || roomId.value !== cleanId) return;
      if (currentHostState === 'live' && !isViewerHealthy()) {
        void sendRejoinRequest(true);
      }
    };

    document.addEventListener('visibilitychange', handleResumeCheck);
    window.addEventListener('online', handleOnline);
    windowCleanups.push(
      () => document.removeEventListener('visibilitychange', handleResumeCheck),
      () => window.removeEventListener('online', handleOnline),
    );

    unsubscribers.push(
      unsubRoom,
      () => unsubOfferListener?.(),
      unsubViewerAdded,
      unsubViewerRemoved,
    );
    startStatsPolling();
  }

  return {
    role,
    status,
    hostState,
    lastHostHeartbeat,
    hasReceivedOffer,
    waitingForOffer,
    iceState,
    roomId,
    meta,
    activeMode,
    viewerCount,
    errorMessage,
    stats,
    localStream,
    remoteStream,
    remoteAudioStream,
    isBroadcaster,
    isViewer,
    setMediaGetters,
    startBroadcast,
    joinRoom,
    stopStream,
  };
});
