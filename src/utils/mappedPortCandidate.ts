import { isPublicIpv4 } from './ice.ts';

export const DEFAULT_PORT_MIN = 50010;
export const DEFAULT_PORT_MAX = 50050;
export const MAPPED_PORT_STORAGE_KEY = 'st_mapped_port_fix';

const MAX_UINT32 = 4294967295;

// Matches candidate line with or without leading "a=" for IPv4 UDP srflx candidates
const SRFLX_IPV4_RE =
  /^(a=)?candidate:(\S+)\s+(1)\s+(udp)\s+(\d+)\s+(\d{1,3}(?:\.\d{1,3}){3})\s+(\d+)\s+typ\s+srflx(\b.*)$/i;

// Matches component 1 UDP host candidate, including mDNS (.local) addresses
const HOST_UDP_RE =
  /^(?:a=)?candidate:\S+\s+1\s+udp\s+\d+\s+(\S+)\s+(\d+)\s+typ\s+host\b/i;

const UFRAG_ATTR_RE = /\bufrag\s+(\S+)/i;
const BUNDLE_GROUP_RE = /^a=group:BUNDLE\s+(.+)$/i;

export function isMappedPortFixEnabled(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(MAPPED_PORT_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export interface MappedPortDebugState {
  enabled: boolean;
  peerId: string;
  portMin: number;
  portMax: number;
  lastUfrag: string;
  boundHostPort: number | null;
  pendingCount: number;
  injectedCount: number;
}

export interface MappedPortCandidateHelper {
  processCandidate: (candidate: RTCIceCandidate) => RTCIceCandidateInit[];
  injectIntoSdp: (sdp: string) => string;
  reset: (reason?: string) => void;
  getDebugState: () => MappedPortDebugState;
}

function extractUfragFromCandidate(candidateStr: string): string {
  const m = UFRAG_ATTR_RE.exec(candidateStr);
  return m ? m[1] : '';
}

function formatLogTime(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function rewriteSrflxLine(line: string, hostPort: number): {
  rewritten: string;
  ipv4: string;
  origPort: number;
} | null {
  const m = SRFLX_IPV4_RE.exec(line);
  if (!m) return null;

  const prefix = m[1] ?? '';
  const foundation = m[2];
  const component = m[3];
  const proto = m[4];
  const priority = Number(m[5]);
  const ipv4 = m[6];
  const origPort = Number(m[7]);
  const tail = m[8];

  if (!Number.isFinite(priority) || !Number.isFinite(origPort) || origPort === hostPort) {
    return null;
  }

  const nextFoundation = `${foundation}9`.slice(0, 32);
  // Bump local_pref (+256 / 0x100) so the low byte (256 - component_id = 0xff) never overflows
  const nextPriority = priority + 256 <= MAX_UINT32 ? priority + 256 : priority;
  const rewritten = `${prefix}candidate:${nextFoundation} ${component} ${proto} ${nextPriority} ${ipv4} ${hostPort} typ srflx${tail}`;
  return { rewritten, ipv4, origPort };
}

export interface MappedPortOptions {
  getCachedPublicIp?: () => string | null;
  onPublicIpDiscovered?: (ipv4: string) => void;
  getLocalUfrag?: () => string;
}

export function createMappedPortCandidateHelper(
  portMin: number = DEFAULT_PORT_MIN,
  portMax: number = DEFAULT_PORT_MAX,
  peerId: string = 'peer',
  options: MappedPortOptions = {},
): MappedPortCandidateHelper {
  const tag = `[MappedPort][${peerId}]`;
  let lastUfrag = '';
  let boundHostPort: number | null = null;
  let boundHostPortSource: string | null = null;
  // Track ufrag per media section so alternating mid=0/mid=1 ufrags never ping-pong reset
  const ufragByMedia = new Map<string, string>();
  const hostPortByMedia = new Map<string, number>();
  const pendingSrflxByMedia = new Map<string, RTCIceCandidateInit[]>();
  const injectedKeys = new Set<string>();
  // Parsed from the latest local SDP: null = not seen yet (max-bundle default),
  // empty set = description has separate transports / no BUNDLE group.
  let bundleMids: Set<string> | null = null;
  let bundleOrder: string[] = [];

  const logReset = (reason: string, prevUfrag: string, prevPort: number | null): void => {
    console.log(
      `${formatLogTime()} ${tag} reset (reason=${reason}, prevUfrag=${prevUfrag || '—'}, prevHostPort=${prevPort ?? '—'})`,
    );
  };

  const reset = (reason = 'manual'): void => {
    const prevUfrag = lastUfrag || '—';
    const prevPort = boundHostPort;
    boundHostPort = null;
    boundHostPortSource = null;
    ufragByMedia.clear();
    hostPortByMedia.clear();
    pendingSrflxByMedia.clear();
    injectedKeys.clear();
    bundleMids = null;
    bundleOrder = [];
    lastUfrag = '';
    logReset(reason, prevUfrag, prevPort);
  };

  const recomputeBoundFallback = (): void => {
    boundHostPort = null;
    boundHostPortSource = null;
    for (const [mediaKey, port] of hostPortByMedia.entries()) {
      boundHostPort = port;
      boundHostPortSource = mediaKey;
      break;
    }
  };

  const clearMediaState = (mediaKey: string, prevUfrag: string): void => {
    ufragByMedia.delete(mediaKey);
    hostPortByMedia.delete(mediaKey);
    pendingSrflxByMedia.delete(mediaKey);
    for (const k of [...injectedKeys]) {
      if (k.startsWith(`${prevUfrag}|${mediaKey}|`)) {
        injectedKeys.delete(k);
      }
    }
    if (boundHostPortSource === mediaKey) {
      recomputeBoundFallback();
    }
  };

  const bindHostPort = (mediaKey: string, port: number): void => {
    if (!hostPortByMedia.has(mediaKey)) {
      hostPortByMedia.set(mediaKey, port);
    }
    if (boundHostPort === null) {
      boundHostPort = port;
      boundHostPortSource = mediaKey;
    }
  };

  /**
   * Resolve the mapped host port for a media section:
   * - always prefer this mid's own host port;
   * - while no SDP BUNDLE group has been observed yet, keep max-bundle fallback
   *   to the first valid host port (candidate events can arrive before offer SDP);
   * - once SDP says a=group:BUNDLE, only mids in that group may share a port;
   * - without BUNDLE (separate transports), never borrow another mid's port.
   */
  const resolveEffectivePort = (mediaKey: string): number | null => {
    const own = hostPortByMedia.get(mediaKey);
    if (own !== undefined) return own;
    if (bundleMids === null) return boundHostPort;
    if (!bundleMids.has(mediaKey)) return null;
    for (const mid of bundleOrder) {
      if (mid === mediaKey) continue;
      const port = hostPortByMedia.get(mid);
      if (port !== undefined) return port;
    }
    if (
      boundHostPort !== null &&
      boundHostPortSource !== null &&
      bundleMids.has(boundHostPortSource)
    ) {
      return boundHostPort;
    }
    return null;
  };

  const makeKey = (
    ufrag: string,
    media: string | number | null | undefined,
    ipv4: string,
    hostPort: number,
  ): string => `${ufrag}|${media ?? ''}|${ipv4}:${hostPort}`;

  const tryBuildExtra = (
    base: RTCIceCandidateInit,
    hostPort: number,
    ufragOverride?: string,
  ): RTCIceCandidateInit | null => {
    const raw = base.candidate;
    if (!raw) return null;

    const result = rewriteSrflxLine(raw, hostPort);
    if (!result) return null;

    const ufrag = ufragOverride || base.usernameFragment || extractUfragFromCandidate(raw);
    const media = base.sdpMid ?? base.sdpMLineIndex ?? '';
    const key = makeKey(ufrag, media, result.ipv4, hostPort);
    if (injectedKeys.has(key)) return null;

    injectedKeys.add(key);
    const extra: RTCIceCandidateInit = {
      candidate: result.rewritten,
      sdpMid: base.sdpMid ?? null,
      sdpMLineIndex: base.sdpMLineIndex ?? null,
    };
    if (base.usernameFragment !== undefined && base.usernameFragment !== null) {
      extra.usernameFragment = base.usernameFragment;
    }
    return extra;
  };

  const flushPendingWithAvailablePorts = (onlyMedia?: string): RTCIceCandidateInit[] => {
    const extras: RTCIceCandidateInit[] = [];
    const keys = onlyMedia
      ? pendingSrflxByMedia.has(onlyMedia)
        ? [onlyMedia]
        : []
      : [...pendingSrflxByMedia.keys()];

    for (const mediaKey of keys) {
      const portToUse = resolveEffectivePort(mediaKey);
      if (portToUse === null) continue;

      const queued = pendingSrflxByMedia.get(mediaKey) ?? [];
      pendingSrflxByMedia.delete(mediaKey);
      for (const srflxBase of queued) {
        const extra = tryBuildExtra(srflxBase, portToUse);
        if (extra) {
          console.log(
            `${formatLogTime()} ${tag} P2P candidate injected (flush, ufrag=${extra.usernameFragment ?? (lastUfrag || '—')}, mid=${mediaKey}, hostPort=${portToUse}): ${extra.candidate?.split(' ').slice(4, 6).join(':')}`,
          );
          extras.push(extra);
        }
      }
    }
    return extras;
  };

  const tryBuildFromCachedIp = (
    hostBase: RTCIceCandidateInit,
    hostRaw: string,
    hostPort: number,
    mediaKey: string,
    ufrag: string,
  ): RTCIceCandidateInit | null => {
    const cachedIp = options.getCachedPublicIp?.();
    if (!cachedIp || !isPublicIpv4(cachedIp)) return null;

    const hostMatch = /^(?:a=)?candidate:(\S+)\s+1\s+udp\s+(\d+)\s+\S+\s+\d+\s+typ\s+host\b/i.exec(hostRaw);
    if (!hostMatch) return null;

    const localUfrag = options.getLocalUfrag?.() || ufrag || lastUfrag;
    const mid = bundleMids === null || bundleMids.has('0') ? '0' : String(hostBase.sdpMid ?? mediaKey);
    const sdpMLineIndex = mid === '0' ? 0 : (hostBase.sdpMLineIndex ?? 0);
    const key = makeKey(localUfrag, mid, cachedIp, hostPort);
    if (injectedKeys.has(key)) return null;

    const foundation = `${hostMatch[1]}9`.slice(0, 32);
    // Keep srflx-tier priority strictly preserving component byte 0xff
    const basePrio = Math.min(1686052607, Number(hostMatch[2]) || 1686052607);
    const prio = (basePrio & ~0xff) | 0xff;
    const nextPriority = prio + 256 <= MAX_UINT32 ? prio + 256 : prio;
    const tail = localUfrag
      ? ` raddr 0.0.0.0 rport 0 generation 0 ufrag ${localUfrag}`
      : ' raddr 0.0.0.0 rport 0 generation 0';
    const candidate = `candidate:${foundation} 1 udp ${nextPriority} ${cachedIp} ${hostPort} typ srflx${tail}`;

    injectedKeys.add(key);
    const extra: RTCIceCandidateInit = {
      candidate,
      sdpMid: mid,
      sdpMLineIndex,
    };
    if (localUfrag) {
      extra.usernameFragment = localUfrag;
    }
    return extra;
  };

  const processCandidate = (candidate: RTCIceCandidate): RTCIceCandidateInit[] => {
    const base = candidate.toJSON();
    if (!isMappedPortFixEnabled()) {
      return [base];
    }

    const raw = base.candidate ?? '';
    if (!raw) return [base];

    const mediaKey = String(base.sdpMid ?? base.sdpMLineIndex ?? '0');
    const ufrag = candidate.usernameFragment ?? base.usernameFragment ?? extractUfragFromCandidate(raw);

    // Only reset this media section when its own ufrag changes (prevents mid=0/mid=1 ping-pong)
    if (ufrag) {
      const prevMediaUfrag = ufragByMedia.get(mediaKey);
      if (prevMediaUfrag && prevMediaUfrag !== ufrag) {
        clearMediaState(mediaKey, prevMediaUfrag);
        console.log(
          `${formatLogTime()} ${tag} media reset (reason=ufrag-changed, mid=${mediaKey}, prevUfrag=${prevMediaUfrag}, nextUfrag=${ufrag})`,
        );
      }
      ufragByMedia.set(mediaKey, ufrag);
      lastUfrag = ufrag;
    }

    const out: RTCIceCandidateInit[] = [base];

    const hostMatch = HOST_UDP_RE.exec(raw);
    if (hostMatch) {
      const port = Number(hostMatch[2]);
      if (!Number.isFinite(port) || port < portMin || port > portMax) {
        console.warn(`${formatLogTime()} ${tag} port out of range: ${port} (expected ${portMin}-${portMax})`);
      } else {
        bindHostPort(mediaKey, port);
        // Fast path: if the host's public IPv4 is already cached, emit mapped candidate immediately
        const cachedExtra = tryBuildFromCachedIp(base, raw, port, mediaKey, ufrag);
        if (cachedExtra) {
          console.log(
            `${formatLogTime()} ${tag} P2P candidate injected (cached-ip, ufrag=${cachedExtra.usernameFragment ?? (ufrag || lastUfrag || '—')}, mid=${cachedExtra.sdpMid ?? mediaKey}, hostPort=${port}): ${cachedExtra.candidate?.split(' ').slice(4, 6).join(':')}`,
          );
          out.push(cachedExtra);
        }
      }

      // Flush every pending media that can resolve a port now (bundled mids included),
      // so a single valid host candidate on mid=0 never leaves mid=1 srflx queued forever.
      out.push(...flushPendingWithAvailablePorts());
      return out;
    }

    const srflxMatch = SRFLX_IPV4_RE.exec(raw);
    if (srflxMatch) {
      const discoveredIp = srflxMatch[6];
      if (isPublicIpv4(discoveredIp)) {
        options.onPublicIpDiscovered?.(discoveredIp);
      }
      const effectivePort = resolveEffectivePort(mediaKey);
      if (effectivePort === null) {
        console.log(
          `${formatLogTime()} ${tag} queued srflx ${discoveredIp}:${srflxMatch[7]} (waiting for host UDP port in ${portMin}-${portMax})`,
        );
        const list = pendingSrflxByMedia.get(mediaKey) ?? [];
        list.push(base);
        pendingSrflxByMedia.set(mediaKey, list);
        return out;
      }
      const extra = tryBuildExtra(base, effectivePort, ufrag);
      if (extra) {
        console.log(
          `${formatLogTime()} ${tag} P2P candidate injected (ufrag=${ufrag || lastUfrag || '—'}, mid=${mediaKey}, hostPort=${effectivePort}): ${extra.candidate?.split(' ').slice(4, 6).join(':')}`,
        );
        out.push(extra);
      }
    }

    return out;
  };

  const injectIntoSdp = (sdp: string): string => {
    if (!sdp || !isMappedPortFixEnabled()) return sdp;

    const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
    const lines = sdp.split(/\r?\n/);

    const sections: string[][] = [];
    let current: string[] = [];
    for (const line of lines) {
      if (line.startsWith('m=')) {
        sections.push(current);
        current = [line];
      } else {
        current.push(line);
      }
    }
    sections.push(current);

    let sessionUfrag = '';
    for (const line of sections[0]) {
      if (line.startsWith('a=ice-ufrag:')) {
        sessionUfrag = line.slice('a=ice-ufrag:'.length).trim();
        break;
      }
    }

    let parsedBundleOrder: string[] = [];
    for (const section of sections) {
      for (const line of section) {
        const groupMatch = BUNDLE_GROUP_RE.exec(line);
        if (groupMatch) {
          parsedBundleOrder = groupMatch[1].trim().split(/\s+/).filter(Boolean);
          break;
        }
      }
      if (parsedBundleOrder.length > 0) break;
    }
    bundleOrder = parsedBundleOrder;
    bundleMids = new Set(parsedBundleOrder);

    interface MediaSectionInfo {
      block: string[];
      mid: string;
      mediaKey: string;
      mediaOrderKey: string;
      mediaUfrag: string;
      ownHostPort: number | null;
      existingSrflxEndpoints: Set<string>;
      effectivePort: number | null;
    }

    const infos: MediaSectionInfo[] = [];

    // Pass 1: gather mid, per-media ufrag, own host port, existing endpoints for ALL sections.
    for (let s = 1; s < sections.length; s++) {
      const block = sections[s];
      const mediaOrderKey = String(s - 1);
      let mid = '';
      let foundMediaUfrag = '';
      let ownHostPort: number | null = null;
      const existingSrflxEndpoints = new Set<string>();

      for (const line of block) {
        if (line.startsWith('a=mid:')) {
          mid = line.slice('a=mid:'.length).trim();
          continue;
        }
        if (line.startsWith('a=ice-ufrag:')) {
          foundMediaUfrag = line.slice('a=ice-ufrag:'.length).trim();
          continue;
        }
        const hostMatch = HOST_UDP_RE.exec(line);
        if (hostMatch) {
          if (ownHostPort === null) {
            const port = Number(hostMatch[2]);
            if (Number.isFinite(port) && port >= portMin && port <= portMax) {
              ownHostPort = port;
            } else if (Number.isFinite(port)) {
              console.warn(
                `${formatLogTime()} ${tag} port out of range: ${port} (expected ${portMin}-${portMax})`,
              );
            }
          }
          continue;
        }
        const srflxMatch = SRFLX_IPV4_RE.exec(line);
        if (srflxMatch) {
          existingSrflxEndpoints.add(`${srflxMatch[6]}:${srflxMatch[7]}`);
          if (isPublicIpv4(srflxMatch[6])) {
            options.onPublicIpDiscovered?.(srflxMatch[6]);
          }
        }
      }

      const mediaKey = mid || mediaOrderKey;
      const mediaUfrag = foundMediaUfrag || ufragByMedia.get(mediaKey) || sessionUfrag;

      if (mediaUfrag) {
        const prevMediaUfrag = ufragByMedia.get(mediaKey);
        if (prevMediaUfrag && prevMediaUfrag !== mediaUfrag) {
          clearMediaState(mediaKey, prevMediaUfrag);
          console.log(
            `${formatLogTime()} ${tag} media reset (reason=ufrag-changed, mid=${mediaKey}, prevUfrag=${prevMediaUfrag}, nextUfrag=${mediaUfrag})`,
          );
        }
        ufragByMedia.set(mediaKey, mediaUfrag);
        lastUfrag = mediaUfrag;
      }

      infos.push({
        block,
        mid,
        mediaKey,
        mediaOrderKey,
        mediaUfrag,
        ownHostPort,
        existingSrflxEndpoints,
        effectivePort: null,
      });
    }

    // Register every own host port first so section order never matters.
    for (const info of infos) {
      if (info.ownHostPort === null) continue;
      hostPortByMedia.set(info.mediaKey, info.ownHostPort);
      if (boundHostPort === null) {
        boundHostPort = info.ownHostPort;
        boundHostPortSource = info.mediaKey;
      }
    }

    // Resolve port per media (BUNDLE shares a transport; unbundled mids must use their own).
    for (const info of infos) {
      info.effectivePort = resolveEffectivePort(info.mediaKey);
    }

    const outLines: string[] = [...sections[0]];

    // Pass 2: insert rewritten srflx candidate immediately below each matching IPv4 srflx line
    for (const info of infos) {
      for (const line of info.block) {
        outLines.push(line);
        if (info.effectivePort === null) continue;
        const result = rewriteSrflxLine(line, info.effectivePort);
        if (!result) continue;

        const targetEndpoint = `${result.ipv4}:${info.effectivePort}`;
        if (info.existingSrflxEndpoints.has(targetEndpoint)) continue;

        const dedupeKey = makeKey(info.mediaUfrag, info.mediaKey, result.ipv4, info.effectivePort);
        if (injectedKeys.has(dedupeKey)) continue;

        injectedKeys.add(dedupeKey);
        info.existingSrflxEndpoints.add(targetEndpoint);
        console.log(
          `${formatLogTime()} ${tag} SDP candidate injected (ufrag=${info.mediaUfrag || '—'}, mid=${info.mediaKey}, hostPort=${info.effectivePort}): ${targetEndpoint}`,
        );
        outLines.push(result.rewritten);
      }
    }

    return outLines.join(eol);
  };

  const getDebugState = (): MappedPortDebugState => {
    let pendingCount = 0;
    for (const list of pendingSrflxByMedia.values()) {
      pendingCount += list.length;
    }
    return {
      enabled: isMappedPortFixEnabled(),
      peerId,
      portMin,
      portMax,
      lastUfrag,
      boundHostPort,
      pendingCount,
      injectedCount: injectedKeys.size,
    };
  };

  return {
    processCandidate,
    injectIntoSdp,
    reset,
    getDebugState,
  };
}
