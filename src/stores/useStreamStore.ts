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
  DEFAULT_MAX_BITRATE_MBPS,
  getVideoBitrateSdpParams,
  GLOBAL_MAX_BITRATE_BPS,
  injectVideoBitrateSdp,
  isValidCustomRoomId,
  normalizeStreamFps,
  resolveResolutionBitrateProfile,
  syncPrewarmedTracks,
  type StreamFps,
  type StreamMode,
  type VideoCodecChoice,
} from '../utils/webrtc';
import {
  applyTurnIceConfiguration,
  createOffererTurnFallbackController,
  createPrioritizedCandidateSender,
  createStunOnlyPeerConnection,
  detectActiveIcePath,
  fetchTurnIceServers,
  isRelayIceCandidate,
  probeHostPublicIpv4,
  TURN_FALLBACK_CHECKING_TIMEOUT_MS,
  TURN_MAX_BITRATE_BPS,
  TURN_MAX_BITRATE_MBPS,
  type PrioritizedCandidateSender,
  type TurnFallbackController,
} from '../utils/ice';
import {
  createMappedPortCandidateHelper,
  DEFAULT_PORT_MAX,
  DEFAULT_PORT_MIN,
  isMappedPortFixEnabled,
  type MappedPortCandidateHelper,
} from '../utils/mappedPortCandidate';
import {
  clearHostRoomFlag,
  getHostRoomFlagKey,
  getOrCreateClientId,
  isHostRoomFlag,
  resolveRoomEntryRole,
  setHostRoomFlag,
} from '../utils/roomRole';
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

export {
  clearHostRoomFlag,
  getHostRoomFlagKey,
  getOrCreateClientId,
  isHostRoomFlag,
  resolveRoomEntryRole,
  setHostRoomFlag,
};

export interface RoomMeta {
  roomId: string;
  codec: VideoCodecChoice;
  fps: StreamFps;
  maxBitrateMbps: number;
}

export interface BroadcastConfig {
  codec: VideoCodecChoice;
  fps: StreamFps;
  captureAudio: boolean;
  customRoomId?: string;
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
const WATCHDOG_STALL_MS = 15000;
const HOST_HEARTBEAT_STALE_MS = 15000;
const MAX_OFFER_JSON_LENGTH = 50000;
const REJOIN_MIN_COOLDOWN_MS = 5000;
const MAX_REJOIN_RETRIES = 4;
const ICE_CHECKING_DIAG_MS = 8000;
const ICE_DISCONNECTED_GRACE_MS = 5000;
const RELAY_AUTO_RETRY_P2P_MS = 12000;

function formatLogTime(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function extractIceUfragFromSdp(sdp: string): string {
  const m = /^a=ice-ufrag:(\S+)/m.exec(sdp);
  return m ? m[1] : '';
}

function attachCheckingDiagTimer(pc: RTCPeerConnection, label: string): () => void {
  let diagTimer: ReturnType<typeof setTimeout> | null = null;
  let logged = false;

  const clear = () => {
    if (diagTimer !== null) {
      clearTimeout(diagTimer);
      diagTimer = null;
    }
  };

  const logNonRelayPairs = async () => {
    if (logged || pc.signalingState === 'closed') return;
    if (pc.iceConnectionState !== 'checking') return;
    logged = true;
    try {
      const report = await pc.getStats();
      const cands = new Map<string, Record<string, unknown>>();
      const pairs: Record<string, unknown>[] = [];
      let selectedPairId = '';

      for (const raw of report.values()) {
        const s = raw as unknown as Record<string, unknown>;
        if (s.type === 'transport' && typeof s.selectedCandidatePairId === 'string') {
          selectedPairId = s.selectedCandidatePairId;
        } else if (s.type === 'local-candidate' || s.type === 'remote-candidate') {
          cands.set(String(s.id), s);
        } else if (s.type === 'candidate-pair') {
          pairs.push(s);
        }
      }

      const nonRelay = pairs
        .map((p) => {
          const l = cands.get(String(p.localCandidateId));
          const r = cands.get(String(p.remoteCandidateId));
          if (!l || !r) return null;
          if (l.candidateType === 'relay' || r.candidateType === 'relay') return null;
          const rPrio =
            typeof r.priority === 'number' ? `0x${(r.priority >>> 0).toString(16)}` : '—';
          return {
            state: p.state,
            local: `${l.candidateType}:${l.port}`,
            remote: `${r.candidateType} ${r.address ?? r.ip ?? '?'}:${r.port}`,
            reqSent: p.requestsSent ?? 0,
            resRecv: p.responsesReceived ?? 0,
            reqRecv: p.requestsReceived ?? 0,
            resSent: p.responsesSent ?? 0,
            remotePriority: rPrio,
          };
        })
        .filter(Boolean);

      console.log(
        `${formatLogTime()} [ICE-Stats] (${label}) checking > ${ICE_CHECKING_DIAG_MS}ms | selected=${selectedPairId || 'checking (none)'}`,
        nonRelay,
      );
    } catch {
      // Ignore stats errors during teardown
    }
  };

  const evaluate = () => {
    if (pc.signalingState === 'closed' || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
      clear();
      return;
    }
    if (pc.iceConnectionState === 'checking' && diagTimer === null && !logged) {
      diagTimer = setTimeout(() => {
        diagTimer = null;
        void logNonRelayPairs();
      }, ICE_CHECKING_DIAG_MS);
    }
  };

  pc.addEventListener('iceconnectionstatechange', evaluate);
  evaluate();

  return () => {
    clear();
    pc.removeEventListener('iceconnectionstatechange', evaluate);
  };
}

function randomId(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) {
    out += ROOM_ALPHABET[b % ROOM_ALPHABET.length];
  }
  return out;
}

export function generateRoomId(): string {
  return randomId(6);
}

function getOrCreateViewerId(roomId: string): string {
  const key = `st-viewer-${roomId}`;
  try {
    const existing = sessionStorage.getItem(key);
    if (existing && /^[a-z0-9]{6,16}$/.test(existing)) {
      return existing;
    }
    const created = randomId(8);
    sessionStorage.setItem(key, created);
    return created;
  } catch {
    return randomId(8);
  }
}

function isPeerClosed(pc: RTCPeerConnection): boolean {
  return pc.signalingState === 'closed';
}

function normalizeMeta(raw: unknown, fallbackRoomId: string): RoomMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { roomId?: unknown; codec?: unknown; fps?: unknown };
  const rawCodec = typeof obj.codec === 'string' ? obj.codec.toLowerCase() : 'auto';
  const codec: VideoCodecChoice =
    rawCodec === 'h265' || rawCodec === 'hevc'
      ? 'h265'
      : rawCodec === 'h264'
        ? 'h264'
        : rawCodec === 'av1'
          ? 'av1'
          : rawCodec === 'vp9'
            ? 'vp9'
            : 'auto';
  return {
    roomId: typeof obj.roomId === 'string' && obj.roomId ? obj.roomId : fallbackRoomId,
    codec,
    fps: normalizeStreamFps(obj.fps),
    maxBitrateMbps: DEFAULT_MAX_BITRATE_MBPS,
  };
}

function parseOfferPayload(val: unknown, fallbackSessionId: string): OfferPayload | null {
  if (typeof val === 'string' && val) {
    if (val.trimStart().startsWith('{')) {
      try {
        const parsed = JSON.parse(val) as {
          type?: unknown;
          sdp?: unknown;
          broadcastSessionId?: unknown;
        };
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
  const hasBroadcastOnce = ref<boolean>(false);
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
  const viewerVideoTransceivers = new Map<string, RTCRtpTransceiver>();
  const viewerAudioTransceivers = new Map<string, RTCRtpTransceiver>();
  const viewerControlChannels = new Map<string, RTCDataChannel>();
  const viewerMappedPortHelpers = new Map<string, MappedPortCandidateHelper>();
  const viewerP2pRetryFns = new Map<string, () => Promise<void>>();
  const viewerP2pRetried = new Set<string>();
  const viewerRelayRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const viewerAv1Senders = new Map<string, Av1Sender>();
  const viewerAv1Stats = new Map<string, Av1SenderStats>();
  const viewerPeerTurnCapped = new Map<string, boolean>();
  const viewerCleanups = new Map<string, () => void>();
  const handledViewerSession = new Map<string, string>();
  const handledRejoinTs = new Map<string, number>();
  const isNegotiating = new Set<string>();
  const negotiationIds = new Map<string, number>();

  let viewerPc: RTCPeerConnection | null = null;
  let av1Receiver: Av1Receiver | null = null;
  let latestAv1ReceiverStats: Av1ReceiverStats | null = null;

  let videoElementGetter: (() => HTMLVideoElement | null) | null = null;
  let canvasElementGetter: (() => HTMLCanvasElement | null) | null = null;

  let unsubscribers: Unsubscribe[] = [];
  let windowCleanups: Array<() => void> = [];
  let activeDisconnectRef: ReturnType<typeof dbRef> | null = null;
  let activeHostRoomRef: ReturnType<typeof dbRef> | null = null;
  let activeHostRoomId = '';
  let activeBroadcastSessionId = '';
  let cachedHostPublicIp: string | null = null;
  let hostCanWebCodecsAv1 = false;
  let hostFallbackCodec: VideoCodecChoice = 'auto';
  let hostTargetFps: StreamFps = 60;
  let hostTargetBitrateBps: number = 100_000_000;
  let hostAutoCapBps: number = 100_000_000;
  let hostBaselineRttMs: number | null = null;
  let hostCongestedCycles = 0;
  let hostCleanCycles = 0;
  let lastAccelCache: {
    pc: RTCPeerConnection | null;
    codec: string;
    acceleration: StreamStatsSnapshot['acceleration'];
    implementation: string;
    powerEfficient?: boolean;
  } = { pc: null, codec: '', acceleration: 'Unknown', implementation: '' };
  let hostVideoTrack: MediaStreamTrack | null = null;
  let hostTrackEndedListener: (() => void) | null = null;
  let hostNegotiationSeq = 0;

  let statsTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let iceDisconnectedTimer: ReturnType<typeof setTimeout> | null = null;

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

  async function syncPeerBitrateForIcePath(
    viewerId: string,
    pc: RTCPeerConnection,
    isRelay: boolean,
  ): Promise<void> {
    const prevCapped = viewerPeerTurnCapped.get(viewerId);
    if (prevCapped === isRelay) return;
    viewerPeerTurnCapped.set(viewerId, isRelay);

    const targetBps = isRelay ? TURN_MAX_BITRATE_BPS : hostAutoCapBps;
    const av1Sender = viewerAv1Senders.get(viewerId);
    if (av1Sender) {
      av1Sender.setMaxBitrateCap(targetBps);
      return;
    }

    const videoSender = pc.getSenders().find((s) => s.track?.kind === 'video');
    if (videoSender && !isPeerClosed(pc)) {
      try {
        await applyVideoSenderTuning(videoSender, {
          codec: hostFallbackCodec,
          maxFps: hostTargetFps,
          maxBitrateBps: targetBps,
        });
      } catch {
        // Ignore transient setParameters errors
      }
    }
  }

  function startStatsPolling(): void {
    stopStatsPolling();
    const poll = async () => {
      let targetPc: RTCPeerConnection | null = null;
      let statsRole: 'broadcaster' | 'viewer' = 'viewer';

      if (role.value === 'broadcaster') {
        statsRole = 'broadcaster';
        for (const [vId, pc] of viewerPeers.entries()) {
          if (pc.connectionState !== 'closed' && pc.iceConnectionState !== 'closed') {
            const path = await detectActiveIcePath(pc);
            if (path.mode === 'turn-relay' || path.mode === 'ipv6-p2p' || path.mode === 'ipv4-p2p') {
              await syncPeerBitrateForIcePath(vId, pc, path.mode === 'turn-relay');
            }
            if (
              path.mode === 'ipv4-p2p' ||
              path.mode === 'ipv6-p2p'
            ) {
              const existingTimer = viewerRelayRetryTimers.get(vId);
              if (existingTimer !== undefined) {
                clearTimeout(existingTimer);
                viewerRelayRetryTimers.delete(vId);
                console.log(`${formatLogTime()} [MappedPort][${vId}] upgraded to ${path.mode}`);
              }
            } else if (
              path.mode === 'turn-relay' &&
              isMappedPortFixEnabled() &&
              !viewerP2pRetried.has(vId) &&
              !viewerRelayRetryTimers.has(vId)
            ) {
              const timer = setTimeout(() => {
                viewerRelayRetryTimers.delete(vId);
                void (async () => {
                  const curPc = viewerPeers.get(vId);
                  if (!curPc || isPeerClosed(curPc)) return;
                  const curPath = await detectActiveIcePath(curPc);
                  if (curPath.mode !== 'turn-relay') {
                    console.log(
                      `${formatLogTime()} [MappedPort][${vId}] skipped auto P2P retry (now ${curPath.mode})`,
                    );
                    return;
                  }
                  console.log(
                    `${formatLogTime()} [MappedPort][${vId}] auto P2P retry after ${RELAY_AUTO_RETRY_P2P_MS}ms on relay`,
                  );
                  await retryPeerP2p(vId);
                })();
              }, RELAY_AUTO_RETRY_P2P_MS);
              viewerRelayRetryTimers.set(vId, timer);
            }
          }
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
        const prevSent = prevStatsSample?.packetsSent;
        const prevLost = prevStatsSample?.packetsLost;
        const allowAccelProbe =
          statsRole !== 'viewer' ||
          (hostState.value === 'live' && Boolean(remoteStream.value));
        const result = await collectPeerStats(targetPc, statsRole, prevStatsSample, {
          allowAccelProbe,
        });
        prevStatsSample = result.nextSample;
        latestRttMs = result.snapshot.rttMs;

        const sentNow = result.snapshot.packetsSent;
        const lostNow = result.snapshot.packetsLost;
        let lossRateDelta = 0;
        if (
          typeof sentNow === 'number' &&
          typeof prevSent === 'number' &&
          typeof lostNow === 'number' &&
          typeof prevLost === 'number' &&
          sentNow > prevSent &&
          lostNow >= prevLost
        ) {
          lossRateDelta = (lostNow - prevLost) / (sentNow - prevSent);
        }

        // Preserve last valid HW/SW badge across static 1fps ticks; reset only on peer or resolved codec change
        if (
          lastAccelCache.pc !== targetPc ||
          (result.snapshot.actualCodec !== 'N/A' &&
            lastAccelCache.codec !== 'N/A' &&
            lastAccelCache.codec &&
            lastAccelCache.codec !== result.snapshot.actualCodec)
        ) {
          lastAccelCache = {
            pc: targetPc,
            codec: result.snapshot.actualCodec,
            acceleration: 'Unknown',
            implementation: '',
          };
        }
        if (result.snapshot.acceleration !== 'Unknown') {
          lastAccelCache = {
            pc: targetPc,
            codec: result.snapshot.actualCodec !== 'N/A' ? result.snapshot.actualCodec : lastAccelCache.codec,
            acceleration: result.snapshot.acceleration,
            implementation: result.snapshot.implementation,
            powerEfficient: result.snapshot.powerEfficient,
          };
        } else if (lastAccelCache.acceleration !== 'Unknown') {
          result.snapshot.acceleration = lastAccelCache.acceleration;
          if (!result.snapshot.implementation) {
            result.snapshot.implementation = lastAccelCache.implementation;
          }
          if (result.snapshot.powerEfficient === undefined) {
            result.snapshot.powerEfficient = lastAccelCache.powerEfficient;
          }
        }

        const isTurnRelay = result.snapshot.icePath?.mode === 'turn-relay';
        result.snapshot.isTurnBitrateCapped = isTurnRelay;
        result.snapshot.bitrateCapMbps = isTurnRelay ? TURN_MAX_BITRATE_MBPS : null;

        // Adaptive Auto-Cap for P2P connections only while actively sharing video
        const isActivelySharing =
          role.value === 'broadcaster' && hostState.value === 'live' && Boolean(localStream.value);
        if (isActivelySharing && !isTurnRelay && (latestRttMs !== null || lossRateDelta > 0)) {
          if (latestRttMs !== null && latestRttMs > 0 && (hostBaselineRttMs === null || latestRttMs < hostBaselineRttMs)) {
            hostBaselineRttMs = latestRttMs;
          }
          const rttSpike =
            latestRttMs !== null && hostBaselineRttMs !== null && latestRttMs > hostBaselineRttMs + 15;
          const congested = lossRateDelta > 0.005 || rttSpike;
          if (congested) {
            hostCongestedCycles++;
            hostCleanCycles = 0;
            if (hostCongestedCycles >= 2) {
              hostCongestedCycles = 0;
              hostAutoCapBps = Math.max(25_000_000, Math.round(hostAutoCapBps * 0.85));
              for (const [vId, pc] of viewerPeers.entries()) {
                viewerPeerTurnCapped.delete(vId);
                void syncPeerBitrateForIcePath(vId, pc, false);
              }
            }
          } else {
            hostCongestedCycles = 0;
            hostCleanCycles++;
            if (hostCleanCycles >= 5 && hostAutoCapBps < hostTargetBitrateBps) {
              hostCleanCycles = 0;
              hostAutoCapBps = Math.min(hostTargetBitrateBps, Math.round(hostAutoCapBps * 1.08));
              for (const [vId, pc] of viewerPeers.entries()) {
                viewerPeerTurnCapped.delete(vId);
                void syncPeerBitrateForIcePath(vId, pc, false);
              }
            }
          }
        }
        result.snapshot.autoCapMbps =
          !isTurnRelay && hostAutoCapBps < hostTargetBitrateBps
            ? Math.round(hostAutoCapBps / 1_000_000)
            : null;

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
    options?: {
      peerId?: string;
      roleTag?: string;
      bufferLocalUntilFlush?: boolean;
      isStale?: () => boolean;
      getAllowRelay?: () => boolean;
      mappedPortHelper?: MappedPortCandidateHelper;
      onMappedPortInjected?: () => void;
    },
  ): {
    candidateSender: PrioritizedCandidateSender;
    mappedPortHelper: MappedPortCandidateHelper;
    flushLocalCandidates: () => Promise<void>;
    flushRemoteCandidates: () => Promise<void>;
    attachRemoteCandidates: () => Unsubscribe;
    dispose: () => void;
  } {
    const pendingLocalCandidates: RTCIceCandidateInit[] = [];
    const pendingRemoteCandidates: RTCIceCandidateInit[] = [];
    let localReady = !options?.bufferLocalUntilFlush;
    let remoteReady = false;
    const isStale = options?.isStale ?? (() => false);
    const getAllowRelay = options?.getAllowRelay ?? (() => true);
    const logLabel = options?.roleTag ?? options?.peerId ?? 'peer';
    const mappedPortHelper =
      options?.mappedPortHelper ??
      createMappedPortCandidateHelper(DEFAULT_PORT_MIN, DEFAULT_PORT_MAX, logLabel);

    const pushLocalCandidateJson = (json: string): void => {
      if (isPeerClosed(pc) || isStale()) return;
      void push(localCandidatesRef, json).catch(() => {
        // Ignore transient candidate write errors during teardown
      });
    };

    const candidateSender = createPrioritizedCandidateSender(pushLocalCandidateJson);

    pc.onicecandidate = (event) => {
      if (!event.candidate || isPeerClosed(pc) || isStale()) return;
      const rewrittenList = mappedPortHelper.processCandidate(event.candidate);
      if (rewrittenList.length > 1) {
        options?.onMappedPortInjected?.();
      }
      for (const candInit of rewrittenList) {
        if (!localReady) {
          pendingLocalCandidates.push(candInit);
        } else {
          candidateSender.handleCandidate(candInit);
        }
      }
    };

    const flushLocalCandidates = async (): Promise<void> => {
      localReady = true;
      const buffered = pendingLocalCandidates.splice(0, pendingLocalCandidates.length);
      for (const cand of buffered) {
        if (isPeerClosed(pc) || isStale()) break;
        candidateSender.handleCandidate(cand);
      }
    };

    const addCandidateSafe = async (candidateInit: RTCIceCandidateInit): Promise<void> => {
      if (isPeerClosed(pc) || isStale()) return;
      if (!getAllowRelay() && candidateInit.candidate && isRelayIceCandidate(candidateInit.candidate)) {
        return;
      }
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidateInit));
      } catch (err) {
        console.warn(`[MappedPort][${logLabel}] rejected candidate`, err, candidateInit);
      }
    };

    const attachRemoteCandidates = (): Unsubscribe =>
      onChildAdded(remoteCandidatesRef, (snap) => {
        const raw = snap.val();
        if (typeof raw !== 'string' || !raw || isPeerClosed(pc) || isStale()) return;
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
      while (pendingRemoteCandidates.length > 0 && !isPeerClosed(pc) && !isStale()) {
        const next = pendingRemoteCandidates.shift();
        if (next) {
          await addCandidateSafe(next);
        }
      }
    };

    const dispose = (): void => {
      pendingLocalCandidates.length = 0;
      pendingRemoteCandidates.length = 0;
      mappedPortHelper.reset('pc-closed');
      candidateSender.dispose();
    };

    return {
      candidateSender,
      mappedPortHelper,
      flushLocalCandidates,
      flushRemoteCandidates,
      attachRemoteCandidates,
      dispose,
    };
  }

  function closePeer(pc: RTCPeerConnection): void {
    pc.onicecandidate = null;
    pc.oniceconnectionstatechange = null;
    pc.onconnectionstatechange = null;
    pc.ontrack = null;
    pc.ondatachannel = null;
    pc.close();
  }

  function syncBroadcasterIceState(): void {
    if (role.value !== 'broadcaster') return;
    const states = [...viewerPeers.values()].map((peer) => peer.iceConnectionState);
    if (states.some((s) => s === 'completed')) iceState.value = 'completed';
    else if (states.some((s) => s === 'connected')) iceState.value = 'connected';
    else if (states.some((s) => s === 'checking')) iceState.value = 'checking';
    else if (states.length > 0) iceState.value = states[0];
    else iceState.value = 'new';
  }

  function cleanupViewerEntry(viewerId: string): void {
    viewerCleanups.get(viewerId)?.();
    viewerCleanups.delete(viewerId);
    const av1Sender = viewerAv1Senders.get(viewerId);
    if (av1Sender) {
      av1Sender.dispose();
      viewerAv1Senders.delete(viewerId);
    }
    viewerAv1Stats.delete(viewerId);
    viewerPeerTurnCapped.delete(viewerId);
    viewerMappedPortHelpers.delete(viewerId);
    viewerVideoTransceivers.delete(viewerId);
    viewerAudioTransceivers.delete(viewerId);
    const ctrlCh = viewerControlChannels.get(viewerId);
    if (ctrlCh) {
      ctrlCh.onopen = null;
      ctrlCh.close();
      viewerControlChannels.delete(viewerId);
    }
    viewerP2pRetryFns.delete(viewerId);
    viewerP2pRetried.delete(viewerId);
    const retryTimer = viewerRelayRetryTimers.get(viewerId);
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      viewerRelayRetryTimers.delete(viewerId);
    }
    const pc = viewerPeers.get(viewerId);
    if (pc) {
      closePeer(pc);
      viewerPeers.delete(viewerId);
    }
    syncBroadcasterIceState();
  }

  function disposeHostMediaAndPeers(): void {
    if (hostVideoTrack && hostTrackEndedListener) {
      hostVideoTrack.removeEventListener('ended', hostTrackEndedListener);
    }
    hostVideoTrack = null;
    hostTrackEndedListener = null;

    for (const id of [...viewerCleanups.keys()]) {
      cleanupViewerEntry(id);
    }
    for (const sender of viewerAv1Senders.values()) {
      sender.dispose();
    }
    for (const timer of viewerRelayRetryTimers.values()) {
      clearTimeout(timer);
    }
    viewerRelayRetryTimers.clear();
    viewerP2pRetryFns.clear();
    viewerP2pRetried.clear();
    viewerAv1Senders.clear();
    viewerAv1Stats.clear();
    viewerPeerTurnCapped.clear();
    viewerMappedPortHelpers.clear();
    viewerVideoTransceivers.clear();
    viewerAudioTransceivers.clear();
    for (const ch of viewerControlChannels.values()) {
      ch.onopen = null;
      ch.close();
    }
    viewerControlChannels.clear();

    for (const pc of viewerPeers.values()) {
      closePeer(pc);
    }
    viewerPeers.clear();

    handledViewerSession.clear();
    handledRejoinTs.clear();
    isNegotiating.clear();
    negotiationIds.clear();
    activeBroadcastSessionId = '';
    iceState.value = 'new';
    activeMode.value = 'webrtc';

    if (localStream.value) {
      for (const track of localStream.value.getTracks()) {
        track.stop();
      }
      localStream.value = null;
    }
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
  }

  function clearListenersAndPeers(): void {
    stopStatsPolling();
    clearTimers();

    for (const cleanup of windowCleanups) cleanup();
    windowCleanups = [];

    for (const unsub of unsubscribers) unsub();
    unsubscribers = [];

    disposeHostMediaAndPeers();

    if (av1Receiver) {
      av1Receiver.dispose();
      av1Receiver = null;
    }
    latestAv1ReceiverStats = null;

    if (viewerPc) {
      closePeer(viewerPc);
      viewerPc = null;
    }
    viewerCount.value = 0;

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

  async function clearViewerSignalingFields(hostRef: ReturnType<typeof dbRef>): Promise<Record<string, unknown>> {
    const updates: Record<string, unknown> = {};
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
    return updates;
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
    activeHostRoomId = '';
    if (hostRef) {
      try {
        await onDisconnect(hostRef).cancel();
      } catch {
        // Ignore cancel errors
      }
      if (!markHostEnded) return;

      const updates = await clearViewerSignalingFields(hostRef);
      updates.hostState = 'ended';
      try {
        await update(hostRef, updates);
      } catch {
        // Ignore update errors
      }
    }
  }

  async function stopStream(markHostEnded = true): Promise<void> {
    clearListenersAndPeers();
    await cleanupFirebaseNode(markHostEnded);
    role.value = 'idle';
    status.value = 'idle';
    hostState.value = 'waiting';
    lastHostHeartbeat.value = 0;
    hasReceivedOffer.value = false;
    hasBroadcastOnce.value = false;
    roomId.value = '';
    meta.value = null;
    errorMessage.value = null;
  }

  function broadcastControlState(isSharing: boolean): void {
    const payload = JSON.stringify({
      type: 'share-state',
      isSharing,
      meta: meta.value,
    });
    for (const ch of viewerControlChannels.values()) {
      if (ch.readyState === 'open') {
        try {
          ch.send(payload);
        } catch {
          // Ignore transient DataChannel send errors
        }
      }
    }
  }

  async function connectViewerPeer(viewerId: string, sessionId: string): Promise<void> {
    const roomRef = activeHostRoomRef;
    const stream = localStream.value;
    if (
      role.value !== 'broadcaster' ||
      !roomRef ||
      activeBroadcastSessionId !== sessionId
    ) {
      return;
    }

    if (isNegotiating.has(viewerId)) {
      console.warn(`[Host] Skipping overlapping negotiation for viewer ${viewerId}`);
      return;
    }

    const negId = ++hostNegotiationSeq;
    negotiationIds.set(viewerId, negId);
    isNegotiating.add(viewerId);
    const targetRoomId = activeHostRoomId;
    const offerPath = `rooms/${targetRoomId}/viewers/${viewerId}/offer`;
    const isStale = () =>
      role.value !== 'broadcaster' ||
      roomId.value !== targetRoomId ||
      activeBroadcastSessionId !== sessionId ||
      negotiationIds.get(viewerId) !== negId;

    try {
      cleanupViewerEntry(viewerId);
      if (isStale()) return;

      const viewersRef = child(roomRef, 'viewers');
      const viewerNodeRef = child(viewersRef, viewerId);
      // Stage 1: STUN-only (no TURN fetched until P2P checking fails or times out)
      const pc = createStunOnlyPeerConnection();
      viewerPeers.set(viewerId, pc);

      pc.oniceconnectionstatechange = () => {
        if (!isStale()) syncBroadcasterIceState();
      };
      syncBroadcasterIceState();

      const sdpBitrateParams = getVideoBitrateSdpParams(
        hostTargetFps,
        Math.round(hostTargetBitrateBps / 1_000_000),
      );

      const peerHelper = createMappedPortCandidateHelper(
        DEFAULT_PORT_MIN,
        DEFAULT_PORT_MAX,
        viewerId,
        {
          getCachedPublicIp: () => cachedHostPublicIp,
          onPublicIpDiscovered: (ip) => {
            if (!cachedHostPublicIp) {
              cachedHostPublicIp = ip;
              console.log(`${formatLogTime()} [MappedPort][Host] cached public IPv4: ${ip}`);
            }
          },
          getLocalUfrag: () => extractIceUfragFromSdp(pc.localDescription?.sdp ?? ''),
        },
      );
      viewerMappedPortHelpers.set(viewerId, peerHelper);
      let turnFallback: TurnFallbackController | null = null;
      let allowRelay = false;

      // Buffer local ICE candidates until the initial offer is atomically saved to Firebase
      const {
        candidateSender,
        mappedPortHelper,
        flushLocalCandidates,
        flushRemoteCandidates,
        attachRemoteCandidates,
        dispose: disposeIce,
      } = bindTrickleIce(
        pc,
        child(viewerNodeRef, 'broadcasterCandidates'),
        child(viewerNodeRef, 'viewerCandidates'),
        {
          peerId: viewerId,
          bufferLocalUntilFlush: true,
          isStale,
          getAllowRelay: () => allowRelay,
          mappedPortHelper: peerHelper,
          onMappedPortInjected: () => turnFallback?.noteActivity(),
        },
      );

      let unsubCandidates: Unsubscribe | null = null;
      let unsubAnswer: Unsubscribe | null = null;

      const listenForAnswer = () => {
        unsubAnswer?.();
        const answerRef = child(viewerNodeRef, 'answer');
        let answerHandled = false;
        unsubAnswer = onValue(answerRef, async (answerSnap) => {
          const rawAnswer = answerSnap.val();
          if (
            answerHandled ||
            isStale() ||
            typeof rawAnswer !== 'string' ||
            !rawAnswer ||
            pc.signalingState !== 'have-local-offer' ||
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
            await flushLocalCandidates();
            // Arm TURN fallback timer ONLY after remote answer is applied and MappedPort candidates are flushed
            turnFallback?.arm();
            const isCapped = viewerPeerTurnCapped.get(viewerId) === true;
            const videoSender = pc.getSenders().find((s) => s.track?.kind === 'video');
            if (videoSender && !viewerAv1Senders.has(viewerId)) {
              await applyVideoSenderTuning(videoSender, {
                codec: hostFallbackCodec,
                maxFps: hostTargetFps,
                maxBitrateBps: isCapped ? TURN_MAX_BITRATE_BPS : hostAutoCapBps,
              });
            }
          } catch (err) {
            if (!isStale()) {
              console.error(`[Host] Failed to apply answer for ${viewerId}:`, err);
              errorMessage.value =
                err instanceof Error ? err.message : 'Lỗi thiết lập kết nối P2P với người xem.';
            }
          }
        });
      };

      const sendIceRestartOffer = async (reason: 'turn-fallback' | 'p2p-retry'): Promise<void> => {
        if (isStale() || viewerPeers.get(viewerId) !== pc || isPeerClosed(pc)) return;
        const restartOffer = await pc.createOffer({ iceRestart: true });
        if (restartOffer.sdp) {
          restartOffer.sdp = injectVideoBitrateSdp(restartOffer.sdp, sdpBitrateParams);
        }
        mappedPortHelper.reset('ice-restart');
        candidateSender.clearQueue();
        await pc.setLocalDescription(restartOffer);
        if (isStale() || viewerPeers.get(viewerId) !== pc || isPeerClosed(pc)) return;

        const restartSdp = mappedPortHelper.injectIntoSdp(
          injectVideoBitrateSdp(
            pc.localDescription?.sdp ?? restartOffer.sdp ?? '',
            sdpBitrateParams,
          ),
        );
        const restartOfferJson = JSON.stringify({
          type: pc.localDescription?.type ?? restartOffer.type,
          sdp: restartSdp,
        });

        listenForAnswer();
        await update(viewerNodeRef, {
          offer: restartOfferJson,
          broadcastSessionId: sessionId,
          answer: null,
        });
        console.log(
          `${formatLogTime()} [MappedPort][${viewerId}] sent ICE restart offer (reason=${reason}, policy=all)`,
        );
      };

      viewerP2pRetryFns.set(viewerId, async () => {
        try {
          // Keep iceTransportPolicy='all' and re-inject MappedPort for the new ufrag
          pc.restartIce();
          await sendIceRestartOffer('p2p-retry');
        } catch (err) {
          if (!isStale()) {
            console.error(`[MappedPort][${viewerId}] P2P retry failed:`, err);
          }
        }
      });

      // Stage 2: Only the room creator (offerer) starts the 9s checking timer after remote answer + MappedPort flush
      turnFallback = createOffererTurnFallbackController(
        pc,
        () => {
          if (isStale() || viewerPeers.get(viewerId) !== pc || isPeerClosed(pc)) return;
          void (async () => {
            try {
              candidateSender.clearQueue();
              const turnServers = await fetchTurnIceServers();
              if (isStale() || viewerPeers.get(viewerId) !== pc || isPeerClosed(pc)) return;
              if (turnServers.length === 0) {
                console.warn('[Host] TURN fallback triggered but worker returned no TURN servers');
                return;
              }
              applyTurnIceConfiguration(pc, turnServers);
              allowRelay = true;
              candidateSender.setAllowRelay(true);
              pc.restartIce();
              await sendIceRestartOffer('turn-fallback');
            } catch (err) {
              if (!isStale()) {
                console.error(`[Host] TURN fallback ICE restart failed for ${viewerId}:`, err);
              }
            }
          })();
        },
        TURN_FALLBACK_CHECKING_TIMEOUT_MS,
        { requireArm: true },
      );

      // Pre-warm lightweight control channel for instant isSharing / meta sync
      const controlDc = pc.createDataChannel('control', { ordered: true });
      controlDc.onopen = () => {
        if (isStale()) return;
        try {
          controlDc.send(
            JSON.stringify({
              type: 'share-state',
              isSharing: hostState.value === 'live' && Boolean(localStream.value),
              meta: meta.value,
            }),
          );
        } catch {
          // Ignore transient send errors
        }
      };
      viewerControlChannels.set(viewerId, controlDc);

      let ctrlDc: RTCDataChannel | null = null;
      let videoDc: RTCDataChannel | null = null;

      if (hostCanWebCodecsAv1) {
        ctrlDc = pc.createDataChannel('ctrl', { ordered: true });
        videoDc = pc.createDataChannel('av1-video', { ordered: false, maxRetransmits: 0 });
        videoDc.binaryType = 'arraybuffer';

        ctrlDc.onmessage = async (event) => {
          if (isStale() || typeof event.data !== 'string' || !ctrlDc || !videoDc) return;
          try {
            const msg = JSON.parse(event.data) as CtrlMessage;
            if (msg.type === 'viewer-caps') {
              if (msg.av1HwDecode && !viewerAv1Senders.has(viewerId) && hostVideoTrack) {
                const videoSender = pc.getSenders().find((s) => s.track?.kind === 'video');
                if (videoSender) {
                  await videoSender.replaceTrack(null).catch(() => {});
                }
                const initialCap =
                  viewerPeerTurnCapped.get(viewerId) === true
                    ? TURN_MAX_BITRATE_BPS
                    : hostAutoCapBps;
                const sender = new Av1Sender({
                  videoTrack: hostVideoTrack,
                  ctrlDc,
                  videoDc,
                  targetFps: hostTargetFps,
                  maxBitrateBps: initialCap,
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

      const cleanup = () => {
        stopDiagTimer();
        turnFallback?.dispose();
        turnFallback = null;
        disposeIce();
        unsubCandidates?.();
        unsubAnswer?.();
      };
      const stopDiagTimer = attachCheckingDiagTimer(pc, `host->${viewerId}`);
      viewerCleanups.set(viewerId, cleanup);

      // Always pre-allocate sendonly transceivers (track=null while waiting) so
      // starting/switching/stopping screen share only calls replaceTrack() without ICE restart.
      const videoTransceiver = pc.addTransceiver('video', { direction: 'sendonly' });
      const audioTransceiver = pc.addTransceiver('audio', { direction: 'sendonly' });
      viewerVideoTransceivers.set(viewerId, videoTransceiver);
      viewerAudioTransceivers.set(viewerId, audioTransceiver);

      if (stream) {
        await syncPrewarmedTracks(
          { video: videoTransceiver, audio: audioTransceiver },
          stream,
        );
      }

      applyVideoCodecPreferences(pc, hostFallbackCodec);

      const offer = await pc.createOffer();
      if (offer.sdp) {
        offer.sdp = injectVideoBitrateSdp(offer.sdp, sdpBitrateParams);
      }
      await pc.setLocalDescription(offer);

      if (isStale() || viewerPeers.get(viewerId) !== pc || isPeerClosed(pc)) {
        return;
      }

      const offerSdpRaw = injectVideoBitrateSdp(
        pc.localDescription?.sdp ?? offer.sdp ?? '',
        sdpBitrateParams,
      );
      const offerSdp = mappedPortHelper.injectIntoSdp(offerSdpRaw);
      if (offerSdp !== offerSdpRaw) {
        turnFallback.noteActivity();
      }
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
        // Always use update() so viewer's joinedAt field is preserved per Firebase Rules
        await update(viewerNodeRef, {
          offer: offerJson,
          broadcastSessionId: sessionId,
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

      if (isStale() || viewerPeers.get(viewerId) !== pc || isPeerClosed(pc)) {
        return;
      }

      errorMessage.value = null;
      unsubCandidates = attachRemoteCandidates();
      listenForAnswer();
      await flushLocalCandidates();
    } catch (err) {
      if (!isStale()) {
        console.error(`[Host] Failed to negotiate offer (path=${offerPath}):`, err);
        cleanupViewerEntry(viewerId);
        errorMessage.value = err instanceof Error ? err.message : 'Không thể tạo SDP Offer.';
      }
    } finally {
      if (negotiationIds.get(viewerId) === negId) {
        isNegotiating.delete(viewerId);
      }
    }
  }

  function handleHostViewerSnapshot(viewerId: string, val: unknown): void {
    if (!val || typeof val !== 'object' || role.value !== 'broadcaster') return;
    if (!activeBroadcastSessionId) return;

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
      // If peer is healthy and just pre-warmed waiting for screen share, keep its P2P connection intact
      if (isHealthyExisting && hostState.value === 'waiting') {
        return;
      }
    }

    handledViewerSession.set(viewerId, vSession);
    handledRejoinTs.set(viewerId, rejoinTs);
    void connectViewerPeer(viewerId, activeBroadcastSessionId);
  }

  async function initHostRoom(
    targetId: string,
    config: { codec: VideoCodecChoice; fps: StreamFps },
  ): Promise<string> {
    const cleanId = extractRoomId(targetId);
    if (!isValidCustomRoomId(cleanId)) {
      throw new Error('Mã phòng phải dài 4–20 ký tự, chỉ gồm a-z, 0-9 và dấu gạch ngang (-).');
    }

    if (role.value === 'broadcaster' && activeHostRoomId === cleanId && activeHostRoomRef) {
      return cleanId;
    }

    await stopStream(false);
    setHostRoomFlag(cleanId);

    const targetFps = normalizeStreamFps(config.fps);
    const roomMeta: RoomMeta = {
      roomId: cleanId,
      codec: config.codec,
      fps: targetFps,
      maxBitrateMbps: DEFAULT_MAX_BITRATE_MBPS,
    };

    const roomRef = dbRef(db, `rooms/${cleanId}`);
    activeHostRoomRef = roomRef;
    activeHostRoomId = cleanId;
    activeBroadcastSessionId = randomId(10);
    cachedHostPublicIp = null;
    role.value = 'broadcaster';
    status.value = 'idle';
    hostState.value = 'waiting';
    hostFallbackCodec = config.codec;
    hostTargetFps = targetFps;
    roomId.value = cleanId;
    meta.value = roomMeta;
    errorMessage.value = null;

    // Pre-probe host's public IPv4 as soon as the room opens so joining peers
    // immediately get MappedPort candidates before screen sharing starts.
    if (isMappedPortFixEnabled()) {
      void probeHostPublicIpv4().then((ip) => {
        if (ip && !cachedHostPublicIp && role.value === 'broadcaster' && activeHostRoomId === cleanId) {
          cachedHostPublicIp = ip;
          console.log(`${formatLogTime()} [MappedPort][Host] STUN probe cached public IPv4 (pre-warm): ${ip}`);
        }
      });
    }

    await onDisconnect(roomRef).update({ hostState: 'ended' });

    const snap = await get(roomRef);
    if (!snap.exists()) {
      await set(roomRef, {
        createdAt: Date.now(),
        broadcastSessionId: activeBroadcastSessionId,
        hostState: 'waiting' as HostState,
        hostHeartbeat: Date.now(),
        meta: roomMeta,
      });
    } else {
      await update(roomRef, {
        broadcastSessionId: activeBroadcastSessionId,
        hostState: 'waiting' as HostState,
        hostHeartbeat: Date.now(),
        meta: roomMeta,
      });
    }

    const connectedRef = dbRef(db, '.info/connected');
    let firstConnectedEvent = true;
    const unsubConnected = onValue(connectedRef, (connSnap) => {
      if (role.value !== 'broadcaster' || activeHostRoomId !== cleanId) return;
      if (connSnap.val() !== true) return;
      if (firstConnectedEvent) {
        firstConnectedEvent = false;
        return;
      }
      const nextState: HostState = hostState.value === 'live' ? 'live' : 'waiting';
      void onDisconnect(roomRef)
        .update({ hostState: 'ended' })
        .then(() =>
          update(roomRef, {
            hostState: nextState,
            hostHeartbeat: Date.now(),
          }),
        )
        .catch((err) => {
          console.error('[Host] Failed to restore hostState on reconnect:', err);
        });
    });

    heartbeatTimer = setInterval(() => {
      if (role.value !== 'broadcaster' || activeHostRoomId !== cleanId) return;
      void set(child(roomRef, 'hostHeartbeat'), Date.now()).catch(() => {});
    }, HOST_HEARTBEAT_MS);

    const viewersRef = child(roomRef, 'viewers');
    const unsubViewers = onValue(viewersRef, (vSnap) => {
      if (role.value !== 'broadcaster' || activeHostRoomId !== cleanId) return;
      const val = vSnap.val() as Record<string, unknown> | null;
      const currentIds = new Set(val ? Object.keys(val) : []);
      viewerCount.value = currentIds.size;

      for (const existingId of [...viewerPeers.keys()]) {
        if (!currentIds.has(existingId)) {
          handledViewerSession.delete(existingId);
          handledRejoinTs.delete(existingId);
          negotiationIds.delete(existingId);
          isNegotiating.delete(existingId);
          cleanupViewerEntry(existingId);
        }
      }

      if (val) {
        for (const [vId, vData] of Object.entries(val)) {
          handleHostViewerSnapshot(vId, vData);
        }
      }
    });

    unsubscribers.push(unsubConnected, unsubViewers);
    startStatsPolling();
    return cleanId;
  }

  async function updateHostMeta(codec: VideoCodecChoice, fps: StreamFps): Promise<void> {
    if (role.value !== 'broadcaster' || !activeHostRoomRef || !activeHostRoomId) return;
    const roomMeta: RoomMeta = {
      roomId: activeHostRoomId,
      codec,
      fps: normalizeStreamFps(fps),
      maxBitrateMbps: DEFAULT_MAX_BITRATE_MBPS,
    };
    meta.value = roomMeta;
    try {
      await update(activeHostRoomRef, { meta: roomMeta });
    } catch {
      // Ignore transient meta update errors
    }
  }

  async function startBroadcast(config: BroadcastConfig): Promise<string> {
    const rawCustomId = config.customRoomId?.trim() ?? '';
    const targetRoomId = rawCustomId || activeHostRoomId || generateRoomId();
    if (!isValidCustomRoomId(targetRoomId)) {
      throw new Error(
        'Mã phòng tùy chỉnh phải dài 4–20 ký tự, chỉ gồm chữ thường a-z, số 0-9 và dấu gạch ngang (-).',
      );
    }

    const targetFps = normalizeStreamFps(config.fps);
    if (role.value !== 'broadcaster' || activeHostRoomId !== targetRoomId || !activeHostRoomRef) {
      await initHostRoom(targetRoomId, { codec: config.codec, fps: targetFps });
    }

    errorMessage.value = null;

    const displayOptions: IsolatedDisplayMediaOptions = {
      video: {
        // Omit fixed width/height so Windows DPI scaling never downscales physical resolution
        frameRate: { ideal: targetFps, max: targetFps },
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

    const stream = await navigator.mediaDevices.getDisplayMedia(displayOptions);
    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack && 'contentHint' in videoTrack) {
      videoTrack.contentHint = 'motion';
    }
    if (!videoTrack || videoTrack.readyState === 'ended') {
      for (const track of stream.getTracks()) track.stop();
      throw new Error('Bạn đã dừng chia sẻ màn hình.');
    }

    const settings = videoTrack.getSettings();
    const nativeWidth = settings?.width || 1920;
    const nativeHeight = settings?.height || 1080;

    const profile = resolveResolutionBitrateProfile(nativeWidth, nativeHeight, config.codec);
    const resolvedTargetBps = Math.min(GLOBAL_MAX_BITRATE_BPS, profile.defaultBps);

    const canAv1 =
      config.codec === 'av1' &&
      'MediaStreamTrackProcessor' in globalThis &&
      Boolean(
        await probeAv1HwEncoder(
          nativeWidth,
          nativeHeight,
          targetFps,
          resolvedTargetBps,
        ),
      );
    const fallbackCodec: VideoCodecChoice = config.codec === 'av1' && canAv1 ? 'h265' : config.codec;

    if ((videoTrack.readyState as string) === 'ended' || !activeHostRoomRef) {
      for (const track of stream.getTracks()) track.stop();
      throw new Error('Bạn đã dừng chia sẻ màn hình.');
    }

    // Detach previous screen-share tracks WITHOUT tearing down pre-warmed / active P2P connections
    if (hostVideoTrack && hostTrackEndedListener) {
      hostVideoTrack.removeEventListener('ended', hostTrackEndedListener);
    }
    if (localStream.value) {
      for (const oldTrack of localStream.value.getTracks()) {
        oldTrack.stop();
      }
    }
    for (const sender of viewerAv1Senders.values()) {
      sender.dispose();
    }
    viewerAv1Senders.clear();
    viewerAv1Stats.clear();

    if (!activeBroadcastSessionId) {
      activeBroadcastSessionId = randomId(10);
    }
    const sessionId = activeBroadcastSessionId;
    if (!cachedHostPublicIp && isMappedPortFixEnabled()) {
      void probeHostPublicIpv4().then((ip) => {
        if (ip && !cachedHostPublicIp && role.value === 'broadcaster') {
          cachedHostPublicIp = ip;
          console.log(`${formatLogTime()} [MappedPort][Host] STUN probe cached public IPv4: ${ip}`);
        }
      });
    }

    const roomMeta: RoomMeta = {
      roomId: targetRoomId,
      codec: config.codec,
      fps: targetFps,
      maxBitrateMbps: DEFAULT_MAX_BITRATE_MBPS,
    };

    hostCanWebCodecsAv1 = canAv1;
    hostFallbackCodec = fallbackCodec;
    hostTargetFps = targetFps;
    hostTargetBitrateBps = resolvedTargetBps;
    hostAutoCapBps = resolvedTargetBps;
    hostBaselineRttMs = null;
    hostCongestedCycles = 0;
    hostCleanCycles = 0;
    hostVideoTrack = videoTrack;
    hostTrackEndedListener = () => {
      void stopBroadcast({ stayInRoom: true });
    };
    videoTrack.addEventListener('ended', hostTrackEndedListener);

    localStream.value = stream;
    meta.value = roomMeta;
    hostState.value = 'live';
    status.value = 'live';
    hasBroadcastOnce.value = true;
    activeMode.value = 'webrtc';

    const roomRef = activeHostRoomRef;
    await onDisconnect(roomRef).update({ hostState: 'ended' });
    await update(roomRef, {
      broadcastSessionId: sessionId,
      hostState: 'live' as HostState,
      hostHeartbeat: Date.now(),
      meta: roomMeta,
    });

    // Swap tracks in place via replaceTrack() on all existing pre-warmed/connected peers
    const peersToReconnect: string[] = [];
    for (const [vId, pc] of viewerPeers.entries()) {
      if (isPeerClosed(pc)) {
        peersToReconnect.push(vId);
        continue;
      }
      const isCapped = viewerPeerTurnCapped.get(vId) === true;
      const res = await syncPrewarmedTracks(
        {
          video: viewerVideoTransceivers.get(vId),
          audio: viewerAudioTransceivers.get(vId),
        },
        stream,
        {
          codec: hostFallbackCodec,
          maxFps: hostTargetFps,
          maxBitrateBps: isCapped ? TURN_MAX_BITRATE_BPS : hostAutoCapBps,
        },
      );
      if (!res.videoOk) {
        peersToReconnect.push(vId);
      }
    }
    broadcastControlState(true);

    // Connect any viewer that has no open PC yet or failed replaceTrack
    try {
      const viewersSnap = await get(child(roomRef, 'viewers'));
      if (viewersSnap.exists() && activeBroadcastSessionId === sessionId) {
        const val = viewersSnap.val() as Record<string, unknown>;
        viewerCount.value = Object.keys(val).length;
        for (const [vId, vData] of Object.entries(val)) {
          if (!viewerPeers.has(vId) || peersToReconnect.includes(vId)) {
            handledViewerSession.delete(vId);
            handleHostViewerSnapshot(vId, vData);
          }
        }
      }
    } catch (err) {
      console.error('[Host] Failed to scan viewers on broadcast start:', err);
    }

    return targetRoomId;
  }

  async function stopBroadcast(options?: { stayInRoom?: boolean }): Promise<void> {
    if (!options?.stayInRoom) {
      await stopStream(true);
      return;
    }

    if (role.value !== 'broadcaster' || !activeHostRoomRef) return;

    // Keep all RTCPeerConnections, UDP ports, and MappedPort helpers alive!
    if (hostVideoTrack && hostTrackEndedListener) {
      hostVideoTrack.removeEventListener('ended', hostTrackEndedListener);
    }
    hostVideoTrack = null;
    hostTrackEndedListener = null;

    for (const sender of viewerAv1Senders.values()) {
      sender.dispose();
    }
    viewerAv1Senders.clear();
    viewerAv1Stats.clear();

    if (localStream.value) {
      for (const track of localStream.value.getTracks()) {
        track.stop();
      }
      localStream.value = null;
    }

    for (const vId of viewerPeers.keys()) {
      await syncPrewarmedTracks(
        {
          video: viewerVideoTransceivers.get(vId),
          audio: viewerAudioTransceivers.get(vId),
        },
        null,
      );
    }

    hostState.value = 'waiting';
    status.value = 'idle';
    activeMode.value = 'webrtc';
    errorMessage.value = null;
    broadcastControlState(false);

    const roomRef = activeHostRoomRef;
    try {
      await update(roomRef, {
        hostState: 'waiting' as HostState,
        hostHeartbeat: Date.now(),
      });
    } catch (err) {
      console.error('[Host] Failed to update room back to waiting:', err);
    }
  }

  async function joinRoom(targetId: string): Promise<void> {
    const cleanId = extractRoomId(targetId);
    if (!cleanId) {
      status.value = 'error';
      errorMessage.value = 'Mã phòng không hợp lệ.';
      return;
    }

    // Always clear any stale host state/tokens when explicitly joining as viewer
    clearHostRoomFlag(cleanId);
    // Lock viewer role synchronously before any await so a stale broadcaster
    // role from a previous room can never flash for even a single render tick.
    role.value = 'viewer';
    status.value = 'connecting';
    hostState.value = 'waiting';
    lastHostHeartbeat.value = 0;
    hasReceivedOffer.value = false;
    hasBroadcastOnce.value = false;
    roomId.value = cleanId;
    meta.value = null;
    errorMessage.value = null;
    clearListenersAndPeers();
    await cleanupFirebaseNode(false);
    if (role.value !== 'viewer' || roomId.value !== cleanId) return;

    const roomRef = dbRef(db, `rooms/${cleanId}`);
    const viewersRef = child(roomRef, 'viewers');
    const viewerId = getOrCreateViewerId(cleanId);
    let viewerSessionId = randomId(8);
    const myViewerRef = child(viewersRef, viewerId);
    activeDisconnectRef = myViewerRef;

    await onDisconnect(myViewerRef).remove();
    const existingViewer = await get(myViewerRef);
    if (
      existingViewer.exists() &&
      typeof (existingViewer.val() as { joinedAt?: unknown })?.joinedAt === 'number'
    ) {
      await update(myViewerRef, {
        viewerSessionId,
      });
    } else {
      await set(myViewerRef, {
        viewerSessionId,
        joinedAt: Date.now(),
      });
    }

    let currentHostState: HostState = 'waiting';
    let currentBroadcastSessionId = '';
    let activeOfferKey = '';
    let lastOfferUfrag = '';
    let liveSinceMs: number | null = null;
    let lastOfferHandledAt = 0;
    let lastRejoinSentAt = 0;
    let rejoinBackoffCount = 0;
    let unsubCandidateListener: Unsubscribe | null = null;
    let viewerIceDispose: (() => void) | null = null;
    let viewerDiagDispose: (() => void) | null = null;
    let viewerCandidateSender: PrioritizedCandidateSender | null = null;
    let viewerMappedPortHelper: MappedPortCandidateHelper | null = null;
    let viewerFlushRemoteCandidates: (() => Promise<void>) | null = null;
    let viewerTurnLoaded = false;
    let viewerAllowRelay = false;

    const cleanupCurrentPeer = () => {
      if (iceDisconnectedTimer !== null) {
        clearTimeout(iceDisconnectedTimer);
        iceDisconnectedTimer = null;
      }
      unsubCandidateListener?.();
      unsubCandidateListener = null;
      viewerDiagDispose?.();
      viewerDiagDispose = null;
      viewerIceDispose?.();
      viewerIceDispose = null;
      viewerCandidateSender = null;
      viewerMappedPortHelper = null;
      viewerFlushRemoteCandidates = null;
      viewerTurnLoaded = false;
      viewerAllowRelay = false;
      lastOfferUfrag = '';
      lastOfferHandledAt = 0;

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
      iceState.value = 'new';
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

    const sendRejoinRequest = async (resetSession = false, reason = 'watchdog'): Promise<void> => {
      if (role.value !== 'viewer' || roomId.value !== cleanId) return;
      if (currentHostState !== 'live') return;
      if (rejoinBackoffCount >= MAX_REJOIN_RETRIES) return;
      if (viewerPc && !isPeerClosed(viewerPc) && viewerPc.iceGatheringState === 'gathering') {
        return;
      }
      const now = Date.now();
      const cooldown = Math.min(20_000, REJOIN_MIN_COOLDOWN_MS + rejoinBackoffCount * 5000);
      if (now - lastRejoinSentAt < cooldown) return;

      lastRejoinSentAt = now;
      rejoinBackoffCount++;
      if (resetSession) {
        viewerSessionId = randomId(8);
        activeOfferKey = '';
      }
      const elapsedMs = lastOfferHandledAt > 0 ? now - lastOfferHandledAt : liveSinceMs ? now - liveSinceMs : 0;
      try {
        console.log(
          `${formatLogTime()} [Viewer] Sending rejoinRequest room=${cleanId} viewer=${viewerId} resetSession=${resetSession} reason=${reason} retry=${rejoinBackoffCount}/${MAX_REJOIN_RETRIES} ice=${viewerPc?.iceConnectionState ?? 'none'} conn=${viewerPc?.connectionState ?? 'none'} sig=${viewerPc?.signalingState ?? 'none'} elapsedMs=${elapsedMs}`,
        );
        await update(myViewerRef, {
          viewerSessionId,
          rejoinRequest: now,
        });
      } catch {
        // Ignore transient write errors
      }
    };

    const applyOfferAndAnswer = async (
      pc: RTCPeerConnection,
      offer: OfferPayload,
      roomMeta: RoomMeta,
      isRestart: boolean,
    ): Promise<void> => {
      try {
        lastOfferHandledAt = Date.now();
        const incomingUfrag = extractIceUfragFromSdp(offer.sdp);
        if (isRestart) {
          if (incomingUfrag && incomingUfrag !== lastOfferUfrag) {
            viewerMappedPortHelper?.reset('ice-restart');
          }
          viewerCandidateSender?.clearQueue();
          if (!viewerTurnLoaded) {
            const turnServers = await fetchTurnIceServers();
            if (viewerPc !== pc || isPeerClosed(pc)) return;
            if (turnServers.length > 0) {
              applyTurnIceConfiguration(pc, turnServers);
              viewerAllowRelay = true;
              viewerCandidateSender?.setAllowRelay(true);
              viewerTurnLoaded = true;
            }
          }
        }
        if (incomingUfrag) {
          lastOfferUfrag = incomingUfrag;
        }

        const sdpParams = getVideoBitrateSdpParams(roomMeta.fps, roomMeta.maxBitrateMbps);
        const offerSdp = injectVideoBitrateSdp(offer.sdp, sdpParams);
        await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
        await viewerFlushRemoteCandidates?.();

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

        const answerSdpRaw = injectVideoBitrateSdp(
          pc.localDescription?.sdp ?? answer.sdp ?? '',
          sdpParams,
        );
        const answerSdp = viewerMappedPortHelper
          ? viewerMappedPortHelper.injectIntoSdp(answerSdpRaw)
          : answerSdpRaw;
        await update(myViewerRef, { answer: answerSdp });
      } catch (err) {
        if (viewerPc === pc) {
          errorMessage.value =
            err instanceof Error ? err.message : 'Không thể phản hồi SDP Answer tới người phát.';
          void sendRejoinRequest(true, 'offer-answer-error');
        }
      }
    };

    const setupOfferPeer = async (offer: OfferPayload, roomMeta: RoomMeta): Promise<void> => {
      // If same session already has an open PC, handle offerer's ICE restart / renegotiation in place
      if (
        viewerPc &&
        !isPeerClosed(viewerPc) &&
        offer.broadcastSessionId === currentBroadcastSessionId
      ) {
        await applyOfferAndAnswer(viewerPc, offer, roomMeta, true);
        return;
      }

      cleanupCurrentPeer();
      if (role.value !== 'viewer' || roomId.value !== cleanId || currentHostState === 'ended') {
        return;
      }

      status.value = 'connecting';
      errorMessage.value = null;

      // Stage 1: STUN-only. Answerer never runs the 5s checking TURN fallback timer.
      const pc = createStunOnlyPeerConnection();
      viewerPc = pc;
      iceState.value = pc.iceConnectionState;

      const {
        candidateSender,
        mappedPortHelper,
        flushRemoteCandidates,
        attachRemoteCandidates,
        dispose: disposeIce,
      } = bindTrickleIce(
        pc,
        child(myViewerRef, 'viewerCandidates'),
        child(myViewerRef, 'broadcasterCandidates'),
        {
          peerId: viewerId,
          roleTag: 'Viewer',
          getAllowRelay: () => viewerAllowRelay,
          isStale: () => viewerPc !== pc,
        },
      );
      viewerCandidateSender = candidateSender;
      viewerMappedPortHelper = mappedPortHelper;
      viewerFlushRemoteCandidates = flushRemoteCandidates;
      viewerIceDispose = disposeIce;
      viewerDiagDispose = attachCheckingDiagTimer(pc, `viewer:${viewerId}`);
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

      const rebuildRemoteStreamsFromReceivers = (peer: RTCPeerConnection) => {
        const nextStream = new MediaStream();
        const nextAudio = new MediaStream();
        for (const r of peer.getReceivers()) {
          if (r.track && r.track.readyState !== 'ended') {
            nextStream.addTrack(r.track);
            if (r.track.kind === 'audio') nextAudio.addTrack(r.track);
          }
        }
        if (nextStream.getVideoTracks().length > 0) {
          remoteStream.value = nextStream;
          remoteAudioStream.value = nextAudio;
          status.value = 'live';
        }
      };

      pc.ondatachannel = (event) => {
        const dc = event.channel;
        if (dc.label === 'control') {
          dc.onmessage = (msgEv) => {
            if (typeof msgEv.data !== 'string' || viewerPc !== pc) return;
            try {
              const parsed = JSON.parse(msgEv.data) as {
                type?: string;
                isSharing?: boolean;
                meta?: unknown;
              };
              if (parsed.type === 'share-state') {
                const m = normalizeMeta(parsed.meta, cleanId);
                if (m) meta.value = m;
                if (parsed.isSharing) {
                  currentHostState = 'live';
                  hostState.value = 'live';
                  rebuildRemoteStreamsFromReceivers(pc);
                } else {
                  currentHostState = 'waiting';
                  hostState.value = 'waiting';
                  remoteStream.value = null;
                  remoteAudioStream.value = null;
                  status.value = 'connecting';
                }
              }
            } catch {
              // Ignore malformed control message
            }
          };
          return;
        }
        if (dc.label === 'ctrl') {
          ctrlDc = dc;
          dc.onopen = async () => {
            const av1HwDecode = await probeAv1HwDecoder(1920, 1080);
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
        if (viewerPc !== pc) return;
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
            if (viewerPc === pc && activeMode.value === 'webrtc') {
              remoteStream.value = new MediaStream(nextStream.getTracks());
            }
          };
        }

        const hasVideo = nextStream.getVideoTracks().length > 0;
        if (currentHostState === 'live' && hasVideo) {
          remoteStream.value = nextStream;
          remoteAudioStream.value = nextAudio;
          rejoinBackoffCount = 0;
          status.value = 'live';
        } else {
          remoteAudioStream.value = nextAudio;
        }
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

      await applyOfferAndAnswer(pc, offer, roomMeta, false);
    };

    const unsubRoom = onValue(roomRef, (snap) => {
      if (role.value !== 'viewer' || roomId.value !== cleanId) return;
      if (!snap.exists()) {
        currentHostState = 'waiting';
        hostState.value = 'waiting';
        hasReceivedOffer.value = false;
        activeOfferKey = '';
        currentBroadcastSessionId = '';
        liveSinceMs = null;
        cleanupCurrentPeer();
        status.value = 'connecting';
        errorMessage.value = null;
        return;
      }

      const data = snap.val() as {
        meta?: unknown;
        hostState?: HostState;
        hostHeartbeat?: number;
        broadcastSessionId?: string;
      };

      const normalizedMeta = normalizeMeta(data.meta, cleanId);
      if (normalizedMeta) {
        meta.value = normalizedMeta;
      }
      if (typeof data.hostHeartbeat === 'number') {
        lastHostHeartbeat.value = data.hostHeartbeat;
      }

      const nextHostState: HostState = data.hostState ?? (normalizedMeta ? 'live' : 'waiting');
      const nextSessionId = data.broadcastSessionId ?? '';
      const heartbeatRecent =
        lastHostHeartbeat.value > 0 &&
        Date.now() - lastHostHeartbeat.value <= HOST_HEARTBEAT_STALE_MS;

      if (nextHostState === 'ended') {
        if (heartbeatRecent) {
          currentHostState = 'waiting';
          hostState.value = 'waiting';
          status.value = 'connecting';
          return;
        }
        currentHostState = 'ended';
        hostState.value = 'ended';
        hasReceivedOffer.value = false;
        activeOfferKey = '';
        liveSinceMs = null;
        cleanupCurrentPeer();
        status.value = 'ended';
        errorMessage.value = null;
        return;
      }

      if (nextHostState === 'live') {
        const sessionChanged = Boolean(
          nextSessionId && currentBroadcastSessionId && nextSessionId !== currentBroadcastSessionId,
        );

        if (sessionChanged) {
          cleanupCurrentPeer();
          activeOfferKey = '';
          hasReceivedOffer.value = false;
          liveSinceMs = Date.now();
          rejoinBackoffCount = 0;
          errorMessage.value = null;
          status.value = 'connecting';
        } else if (currentHostState !== 'live') {
          liveSinceMs = Date.now();
          rejoinBackoffCount = 0;
          errorMessage.value = null;
          // Reuse the pre-warmed peer connection and attach any live tracks already received
          if (viewerPc && !isPeerClosed(viewerPc)) {
            const nextStream = new MediaStream();
            const nextAudio = new MediaStream();
            for (const r of viewerPc.getReceivers()) {
              if (r.track && r.track.readyState !== 'ended') {
                nextStream.addTrack(r.track);
                if (r.track.kind === 'audio') nextAudio.addTrack(r.track);
              }
            }
            if (nextStream.getVideoTracks().length > 0) {
              remoteStream.value = nextStream;
              remoteAudioStream.value = nextAudio;
              status.value = 'live';
            }
          }
        }
        currentHostState = 'live';
        hostState.value = 'live';
        if (nextSessionId) {
          currentBroadcastSessionId = nextSessionId;
        }
      } else {
        // Host stopped sharing inside room: keep pre-warmed viewerPc alive, clear displayed media
        if (currentBroadcastSessionId && nextSessionId && nextSessionId !== currentBroadcastSessionId) {
          cleanupCurrentPeer();
          activeOfferKey = '';
          hasReceivedOffer.value = false;
        } else {
          remoteStream.value = null;
          remoteAudioStream.value = null;
        }
        if (nextSessionId) {
          currentBroadcastSessionId = nextSessionId;
        }
        currentHostState = 'waiting';
        hostState.value = 'waiting';
        liveSinceMs = null;
        status.value = 'connecting';
        errorMessage.value = null;
      }
    });

    const unsubMyViewer = onValue(myViewerRef, (vSnap) => {
      if (role.value !== 'viewer' || roomId.value !== cleanId) return;
      if (currentHostState === 'ended') return;
      const roomMeta = meta.value;
      if (!roomMeta) return;

      const val = vSnap.val() as { offer?: unknown; broadcastSessionId?: unknown } | null;
      if (!val?.offer) return;

      const offerSessionId =
        typeof val.broadcastSessionId === 'string' ? val.broadcastSessionId : '';
      // Ignore stale offers from a previous broadcastSessionId
      if (
        currentBroadcastSessionId &&
        offerSessionId &&
        offerSessionId !== currentBroadcastSessionId
      ) {
        return;
      }

      const parsed = parseOfferPayload(val.offer, offerSessionId || currentBroadcastSessionId);
      if (!parsed) return;

      const offerKey = `${parsed.broadcastSessionId}:${parsed.sdp}`;
      if (offerKey === activeOfferKey) return;
      activeOfferKey = offerKey;
      hasReceivedOffer.value = true;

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
      if (currentHostState !== 'live' || liveSinceMs === null) return;
      if (isViewerHealthy()) {
        rejoinBackoffCount = 0;
        return;
      }
      const now = Date.now();
      const refTime = lastOfferHandledAt > 0 ? lastOfferHandledAt : liveSinceMs;
      if (now - refTime >= WATCHDOG_STALL_MS) {
        void sendRejoinRequest(false, 'watchdog-stall');
      }
    }, WATCHDOG_INTERVAL_MS);

    const handleResumeCheck = () => {
      if (role.value !== 'viewer' || roomId.value !== cleanId) return;
      if (
        document.visibilityState === 'visible' &&
        currentHostState === 'live' &&
        !isViewerHealthy()
      ) {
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

    unsubscribers.push(unsubRoom, unsubMyViewer, unsubViewerAdded, unsubViewerRemoved);
    startStatsPolling();
  }

  async function retryPeerP2p(viewerId: string): Promise<void> {
    const fn = viewerP2pRetryFns.get(viewerId);
    if (!fn) return;
    viewerP2pRetried.add(viewerId);
    await fn();
  }

  async function retryActiveRelayPeer(): Promise<void> {
    for (const [vId, pc] of viewerPeers.entries()) {
      if (isPeerClosed(pc)) continue;
      const path = await detectActiveIcePath(pc);
      if (path.mode === 'turn-relay') {
        await retryPeerP2p(vId);
      }
    }
  }

  return {
    role,
    status,
    hostState,
    lastHostHeartbeat,
    hasReceivedOffer,
    hasBroadcastOnce,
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
    initHostRoom,
    updateHostMeta,
    startBroadcast,
    stopBroadcast,
    retryPeerP2p,
    retryActiveRelayPeer,
    joinRoom,
    stopStream,
  };
});
