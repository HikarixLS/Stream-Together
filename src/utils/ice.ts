import { CLOUDFLARE_TURN_WORKER_URL } from '../config/turn.ts';

export const STUN_ONLY_SERVERS: readonly RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

export const TURN_FALLBACK_CHECKING_TIMEOUT_MS = 9_000;
export const TURN_FALLBACK_EXTEND_MS = 4_000;
export const MAPPED_PORT_RECENT_WINDOW_MS = 4_000;
export const IPV4_CANDIDATE_FLUSH_DELAY_MS = 80;
export const TURN_MAX_BITRATE_MBPS = 40 as const;
export const TURN_MAX_BITRATE_BPS = 40_000_000 as const;

export type IcePathMode = 'ipv6-p2p' | 'ipv4-p2p' | 'turn-relay' | 'unknown';

export interface ActiveIcePath {
  mode: IcePathMode;
  local: string;
  remote: string;
  relayProtocol?: string;
  rttMs: number | null;
}

export function isPublicIpv4(ip: string): boolean {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a >= 224) return false;
  return true;
}

export function createStunOnlyPeerConnection(): RTCPeerConnection {
  return new RTCPeerConnection({
    iceServers: STUN_ONLY_SERVERS.map((s) => ({ ...s })),
    iceTransportPolicy: 'all',
    iceCandidatePoolSize: 2,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  });
}

export async function probeHostPublicIpv4(timeoutMs = 2500): Promise<string | null> {
  if (typeof RTCPeerConnection === 'undefined') return null;
  let pc: RTCPeerConnection | null = null;
  try {
    pc = createStunOnlyPeerConnection();
    const ip = await new Promise<string | null>((resolve) => {
      let settled = false;
      const done = (val: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      pc!.onicecandidate = (ev) => {
        const cand = ev.candidate?.candidate ?? '';
        if (!cand || !/\btyp\s+srflx\b/i.test(cand)) return;
        const addr = cand.trim().split(/\s+/)[4] ?? '';
        if (isPublicIpv4(addr)) {
          done(addr);
        }
      };
      pc!.createDataChannel('stun-probe');
      void pc!
        .createOffer()
        .then((offer) => pc!.setLocalDescription(offer))
        .catch(() => done(null));
    });
    return ip;
  } catch {
    return null;
  } finally {
    if (pc) {
      pc.onicecandidate = null;
      pc.close();
    }
  }
}

export function isRelayIceCandidate(candidateStr: string): boolean {
  return candidateStr.includes(' typ relay');
}

export function isIpv6IceCandidate(candidateStr: string): boolean {
  const parts = candidateStr.trim().split(/\s+/);
  return parts.length > 4 && parts[4].includes(':');
}

export async function fetchTurnIceServers(
  workerUrl: string = CLOUDFLARE_TURN_WORKER_URL,
): Promise<RTCIceServer[]> {
  const url = workerUrl.trim();
  if (!url) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return [];

    const data = (await res.json()) as { iceServers?: unknown };
    const raw = Array.isArray(data?.iceServers)
      ? data.iceServers
      : data?.iceServers && typeof data.iceServers === 'object'
        ? [data.iceServers]
        : [];
    return raw.filter(
      (server): server is RTCIceServer =>
        Boolean(server && typeof server === 'object' && 'urls' in server),
    );
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function applyTurnIceConfiguration(
  pc: RTCPeerConnection,
  turnServers: readonly RTCIceServer[],
): void {
  const currentConfig = typeof pc.getConfiguration === 'function' ? pc.getConfiguration() : {};
  pc.setConfiguration({
    ...currentConfig,
    iceServers: [
      ...STUN_ONLY_SERVERS.map((s) => ({ ...s })),
      ...turnServers.map((s) => ({ ...s })),
    ],
    iceTransportPolicy: 'all',
  });
}

export interface PrioritizedCandidateSender {
  handleCandidate: (candidate: RTCIceCandidateInit) => void;
  setAllowRelay: (allow: boolean) => void;
  clearQueue: () => void;
  flushNow: () => void;
  dispose: () => void;
}

export function createPrioritizedCandidateSender(
  sendCandidate: (json: string) => void,
  flushDelayMs: number = IPV4_CANDIDATE_FLUSH_DELAY_MS,
): PrioritizedCandidateSender {
  let allowRelay = false;
  let disposed = false;
  let ipv4Queue: string[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const clearQueue = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    ipv4Queue = [];
  };

  const flushNow = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (disposed || ipv4Queue.length === 0) {
      ipv4Queue = [];
      return;
    }
    const batch = ipv4Queue;
    ipv4Queue = [];
    for (const json of batch) {
      if (disposed) break;
      sendCandidate(json);
    }
  };

  const handleCandidate = (candidate: RTCIceCandidateInit): void => {
    if (disposed || !candidate.candidate) return;
    if (!allowRelay && isRelayIceCandidate(candidate.candidate)) return;

    const json = JSON.stringify(candidate);
    if (isIpv6IceCandidate(candidate.candidate)) {
      sendCandidate(json);
      return;
    }

    ipv4Queue.push(json);
    if (flushTimer === null) {
      flushTimer = setTimeout(flushNow, flushDelayMs);
    }
  };

  const setAllowRelay = (allow: boolean): void => {
    allowRelay = allow;
  };

  const dispose = (): void => {
    disposed = true;
    clearQueue();
  };

  return {
    handleCandidate,
    setAllowRelay,
    clearQueue,
    flushNow,
    dispose,
  };
}

export interface TurnFallbackControllerOptions {
  requireArm?: boolean;
  extendMs?: number;
  recentWindowMs?: number;
}

export interface TurnFallbackController {
  arm: () => void;
  isArmed: () => boolean;
  hasTriggered: () => boolean;
  noteActivity: () => void;
  reset: () => void;
  dispose: () => void;
}

/**
 * Only the room creator (offerer) may instantiate this controller.
 * Timer starts strictly on `checking` (never on `new`) and fires at most once.
 * When `requireArm` is true, countdown waits until `arm()` is called (after
 * remote answer is applied and MappedPort candidates are flushed).
 * If a MappedPort candidate was injected recently when timeout expires while
 * still checking, the timer extends by one extra beat before falling back.
 */
export function createOffererTurnFallbackController(
  pc: RTCPeerConnection,
  onTriggerFallback: () => void,
  timeoutMs: number = TURN_FALLBACK_CHECKING_TIMEOUT_MS,
  options: TurnFallbackControllerOptions = {},
): TurnFallbackController {
  const requireArm = Boolean(options.requireArm);
  const extendMs = options.extendMs ?? Math.min(TURN_FALLBACK_EXTEND_MS, timeoutMs);
  const recentWindowMs =
    options.recentWindowMs ?? Math.min(MAPPED_PORT_RECENT_WINDOW_MS, Math.floor(timeoutMs * 0.5));

  let checkingTimer: ReturnType<typeof setTimeout> | null = null;
  let hasTurnFallbackStarted = false;
  let armed = !requireArm;
  let extendedOnce = false;
  let lastActivityAt = 0;
  let disposed = false;

  const clearTimer = (): void => {
    if (checkingTimer !== null) {
      clearTimeout(checkingTimer);
      checkingTimer = null;
    }
  };

  const armCheckingTimer = (delayMs: number = timeoutMs): void => {
    clearTimer();
    checkingTimer = setTimeout(() => {
      checkingTimer = null;
      if (
        disposed ||
        hasTurnFallbackStarted ||
        pc.signalingState === 'closed' ||
        pc.iceConnectionState === 'connected' ||
        pc.iceConnectionState === 'completed'
      ) {
        return;
      }
      if (
        pc.iceConnectionState === 'checking' &&
        !extendedOnce &&
        lastActivityAt > 0 &&
        Date.now() - lastActivityAt <= recentWindowMs
      ) {
        extendedOnce = true;
        armCheckingTimer(extendMs);
        return;
      }
      triggerOnce();
    }, delayMs);
  };

  const triggerOnce = (): void => {
    if (disposed || hasTurnFallbackStarted || pc.signalingState === 'closed') return;
    hasTurnFallbackStarted = true;
    clearTimer();
    onTriggerFallback();
  };

  const evaluate = (): void => {
    if (disposed || pc.signalingState === 'closed') {
      clearTimer();
      return;
    }
    const state = pc.iceConnectionState;
    if (state === 'connected' || state === 'completed' || state === 'closed') {
      clearTimer();
      return;
    }
    if (hasTurnFallbackStarted || !armed) {
      clearTimer();
      return;
    }
    if (state === 'failed') {
      triggerOnce();
      return;
    }
    // Start countdown strictly when entering `checking`; never reset on plain state repeats
    if (state === 'checking' && checkingTimer === null) {
      armCheckingTimer(timeoutMs);
    }
  };

  const noteActivity = (): void => {
    lastActivityAt = Date.now();
    if (disposed || hasTurnFallbackStarted || !armed) return;
    if (pc.signalingState === 'closed') return;
    if (pc.iceConnectionState !== 'checking') return;
    armCheckingTimer(timeoutMs);
  };

  const arm = (): void => {
    if (disposed || armed) return;
    armed = true;
    evaluate();
  };

  pc.addEventListener('iceconnectionstatechange', evaluate);
  evaluate();

  return {
    arm,
    isArmed: () => armed,
    hasTriggered: () => hasTurnFallbackStarted,
    noteActivity,
    reset: () => {
      hasTurnFallbackStarted = false;
      extendedOnce = false;
      lastActivityAt = 0;
      armed = !requireArm;
      clearTimer();
      evaluate();
    },
    dispose: () => {
      disposed = true;
      clearTimer();
      pc.removeEventListener('iceconnectionstatechange', evaluate);
    },
  };
}

interface RawTransportStats extends RTCStats {
  selectedCandidatePairId?: string;
}

interface RawCandidatePairStats extends RTCStats {
  state?: string;
  nominated?: boolean;
  localCandidateId?: string;
  remoteCandidateId?: string;
  currentRoundTripTime?: number;
}

interface RawCandidateStats extends RTCStats {
  address?: string;
  ip?: string;
  port?: number;
  candidateType?: string;
  protocol?: string;
  relayProtocol?: string;
}

function formatCandidateEndpoint(cand: RawCandidateStats | undefined): string {
  if (!cand) return '—';
  const addr = cand.address ?? cand.ip ?? '?';
  const port = typeof cand.port === 'number' ? String(cand.port) : '?';
  const type = cand.candidateType ?? '?';
  const proto = cand.protocol ?? '?';
  return `${addr}:${port} (${type}/${proto})`;
}

export function detectActiveIcePathFromReport(report: Iterable<RTCStats>): ActiveIcePath {
  const transports: RawTransportStats[] = [];
  const pairsById = new Map<string, RawCandidatePairStats>();
  const candidatesById = new Map<string, RawCandidateStats>();

  for (const raw of report) {
    if (raw.type === 'transport') {
      transports.push(raw as RawTransportStats);
    } else if (raw.type === 'candidate-pair') {
      pairsById.set(raw.id, raw as RawCandidatePairStats);
    } else if (raw.type === 'local-candidate' || raw.type === 'remote-candidate') {
      candidatesById.set(raw.id, raw as RawCandidateStats);
    }
  }

  let selectedPair: RawCandidatePairStats | undefined;
  for (const t of transports) {
    if (t.selectedCandidatePairId && pairsById.has(t.selectedCandidatePairId)) {
      selectedPair = pairsById.get(t.selectedCandidatePairId);
      break;
    }
  }

  if (!selectedPair) {
    for (const pair of pairsById.values()) {
      if (pair.state === 'succeeded') {
        if (pair.nominated) {
          selectedPair = pair;
          break;
        }
        if (!selectedPair) selectedPair = pair;
      }
    }
  }

  if (!selectedPair) {
    return {
      mode: 'unknown',
      local: '—',
      remote: '—',
      rttMs: null,
    };
  }

  const localCand = selectedPair.localCandidateId
    ? candidatesById.get(selectedPair.localCandidateId)
    : undefined;
  const remoteCand = selectedPair.remoteCandidateId
    ? candidatesById.get(selectedPair.remoteCandidateId)
    : undefined;

  let mode: IcePathMode = 'unknown';
  if (localCand?.candidateType === 'relay' || remoteCand?.candidateType === 'relay') {
    mode = 'turn-relay';
  } else if (localCand && remoteCand) {
    const localAddr = localCand.address ?? localCand.ip ?? '';
    const remoteAddr = remoteCand.address ?? remoteCand.ip ?? '';
    mode = localAddr.includes(':') && remoteAddr.includes(':') ? 'ipv6-p2p' : 'ipv4-p2p';
  }

  return {
    mode,
    local: formatCandidateEndpoint(localCand),
    remote: formatCandidateEndpoint(remoteCand),
    relayProtocol: localCand?.relayProtocol ?? remoteCand?.relayProtocol,
    rttMs:
      typeof selectedPair.currentRoundTripTime === 'number'
        ? Math.round(selectedPair.currentRoundTripTime * 1000)
        : null,
  };
}

export async function detectActiveIcePath(pc: RTCPeerConnection): Promise<ActiveIcePath> {
  try {
    const report = await pc.getStats();
    return detectActiveIcePathFromReport(report.values());
  } catch {
    return {
      mode: 'unknown',
      local: '—',
      remote: '—',
      rttMs: null,
    };
  }
}
