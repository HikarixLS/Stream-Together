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
  type Unsubscribe,
} from 'firebase/database';
import { db } from '../config/firebase';
import {
  applySenderQuality,
  calculateBalancedBitrateMbps,
  calculateOptimalBitrateMbps,
  createPeerConnection,
  fetchIceServers,
  isValidCustomRoomId,
  lockSelectedVideoCodec,
  unlockSdpVideoBitrate,
  type StreamFps,
  type VideoCodec,
  type VideoCodecMime,
} from '../utils/webrtc';
import {
  collectPeerStats,
  type StatsByteSample,
  type StreamStatsSnapshot,
} from '../utils/stats';

export interface RoomMeta {
  roomId: string;
  codec: VideoCodec;
  fps: StreamFps;
  maxBitrateMbps: number;
}

export interface BroadcastConfig {
  codec: VideoCodec;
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

const ROOM_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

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

export function extractRoomId(raw: string): string {
  const trimmed = raw.trim();
  const match = /\/room\/([a-zA-Z0-9_-]+)/.exec(trimmed);
  if (match) return match[1].toLowerCase();
  return trimmed.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
}

export const useStreamStore = defineStore('stream', () => {
  const role = ref<StreamRole>('idle');
  const status = ref<SessionStatus>('idle');
  const iceState = ref<string>('new');
  const roomId = ref<string>('');
  const meta = ref<RoomMeta | null>(null);
  const viewerCount = ref<number>(0);
  const errorMessage = ref<string | null>(null);
  const stats = ref<StreamStatsSnapshot | null>(null);

  const localStream = shallowRef<MediaStream | null>(null);
  const remoteStream = shallowRef<MediaStream | null>(null);

  const isBroadcaster = computed(() => role.value === 'broadcaster');
  const isViewer = computed(() => role.value === 'viewer');

  const viewerPeers = new Map<string, RTCPeerConnection>();
  let viewerPc: RTCPeerConnection | null = null;
  let unsubscribers: Unsubscribe[] = [];
  let activeDisconnectRef: ReturnType<typeof dbRef> | null = null;
  let statsTimer: ReturnType<typeof setInterval> | null = null;
  let prevStatsSample: StatsByteSample | null = null;
  let prevStatsPeer: RTCPeerConnection | null = null;

  function stopStatsPolling(): void {
    if (statsTimer !== null) {
      clearInterval(statsTimer);
      statsTimer = null;
    }
    prevStatsSample = null;
    prevStatsPeer = null;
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
  ): { flushRemoteCandidates: () => Promise<void>; unsubCandidates: Unsubscribe } {
    const pendingCandidates: RTCIceCandidateInit[] = [];
    let remoteReady = false;

    pc.onicecandidate = (event) => {
      if (!event.candidate || isPeerClosed(pc)) return;
      void push(localCandidatesRef, JSON.stringify(event.candidate.toJSON())).catch(() => {
        // Ignore transient candidate write errors during teardown
      });
    };

    const addCandidateSafe = async (candidateInit: RTCIceCandidateInit): Promise<void> => {
      if (isPeerClosed(pc)) return;
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidateInit));
      } catch {
        // Ignore stale or incompatible ICE candidates
      }
    };

    const unsubCandidates = onChildAdded(remoteCandidatesRef, (snap) => {
      const raw = snap.val();
      if (typeof raw !== 'string' || !raw || isPeerClosed(pc)) return;
      try {
        const parsed = JSON.parse(raw) as RTCIceCandidateInit;
        if (!remoteReady || !pc.remoteDescription) {
          pendingCandidates.push(parsed);
          return;
        }
        void addCandidateSafe(parsed);
      } catch {
        // Ignore malformed ICE candidate payloads
      }
    });

    const flushRemoteCandidates = async (): Promise<void> => {
      remoteReady = true;
      while (pendingCandidates.length > 0 && !isPeerClosed(pc)) {
        const next = pendingCandidates.shift();
        if (next) {
          await addCandidateSafe(next);
        }
      }
    };

    return { flushRemoteCandidates, unsubCandidates };
  }

  function closePeer(pc: RTCPeerConnection): void {
    pc.onicecandidate = null;
    pc.oniceconnectionstatechange = null;
    pc.onconnectionstatechange = null;
    pc.ontrack = null;
    pc.close();
  }

  function clearListenersAndPeers(): void {
    stopStatsPolling();

    for (const unsub of unsubscribers) {
      unsub();
    }
    unsubscribers = [];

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

    if (localStream.value) {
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
  }

  async function cleanupFirebaseNode(): Promise<void> {
    const nodeRef = activeDisconnectRef;
    activeDisconnectRef = null;
    if (!nodeRef) return;

    try {
      await onDisconnect(nodeRef).cancel();
    } catch {
      // Ignore cancel errors if offline
    }
    try {
      await remove(nodeRef);
    } catch {
      // Ignore remove errors if already deleted
    }
  }

  async function stopStream(): Promise<void> {
    clearListenersAndPeers();
    await cleanupFirebaseNode();
    role.value = 'idle';
    status.value = 'idle';
    roomId.value = '';
    meta.value = null;
    errorMessage.value = null;
  }

  async function startBroadcast(config: BroadcastConfig): Promise<string> {
    const rawCustomId = config.customRoomId?.trim() ?? '';
    if (rawCustomId) {
      if (!isValidCustomRoomId(rawCustomId)) {
        throw new Error(
          'Mã phòng tùy chỉnh phải dài 4–20 ký tự, chỉ gồm chữ thường a-z, số 0-9 và dấu gạch ngang (-).',
        );
      }
      const existingSnap = await get(dbRef(db, `rooms/${rawCustomId}/meta`));
      if (existingSnap.exists()) {
        throw new Error('Mã phòng này đang được sử dụng, vui lòng chọn mã khác.');
      }
    }

    await stopStream();
    errorMessage.value = null;

    const displayOptions: IsolatedDisplayMediaOptions = {
      video: {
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

    const stream = await navigator.mediaDevices.getDisplayMedia(displayOptions);
    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack && 'contentHint' in videoTrack) {
      videoTrack.contentHint = 'motion';
    }

    const settings = videoTrack?.getSettings();
    const nativeWidth = settings?.width || 1920;
    const nativeHeight = settings?.height || 1080;
    const codecMime: VideoCodecMime = `video/${config.codec}`;
    const baseMaxBitrateMbps = calculateOptimalBitrateMbps(
      nativeWidth,
      nativeHeight,
      config.fps,
      codecMime,
    );

    const iceServers = await fetchIceServers();
    if (videoTrack?.readyState === 'ended') {
      for (const track of stream.getTracks()) track.stop();
      throw new Error('Bạn đã dừng chia sẻ màn hình.');
    }

    const newRoomId = rawCustomId || randomId(6);
    const roomRef = dbRef(db, `rooms/${newRoomId}`);
    if (rawCustomId && (await get(child(roomRef, 'meta'))).exists()) {
      for (const track of stream.getTracks()) track.stop();
      throw new Error('Mã phòng này đang được sử dụng, vui lòng chọn mã khác.');
    }

    const roomMeta: RoomMeta = {
      roomId: newRoomId,
      codec: config.codec,
      fps: config.fps,
      maxBitrateMbps: baseMaxBitrateMbps,
    };

    role.value = 'broadcaster';
    status.value = 'live';
    roomId.value = newRoomId;
    meta.value = roomMeta;
    localStream.value = stream;

    if (videoTrack) {
      videoTrack.onended = () => {
        void stopStream().then(() => {
          status.value = 'ended';
          errorMessage.value = 'Bạn đã dừng chia sẻ màn hình.';
        });
      };
    }

    activeDisconnectRef = roomRef;
    await onDisconnect(roomRef).remove();
    await set(roomRef, {
      createdAt: Date.now(),
      meta: roomMeta,
    });

    const viewersRef = child(roomRef, 'viewers');
    const viewerCleanups = new Map<string, () => void>();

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
      if (meta.value && role.value === 'broadcaster' && roomId.value === newRoomId) {
        meta.value = { ...meta.value, maxBitrateMbps: effectiveBitrate };
      }
      await Promise.all(
        [...viewerPeers.values()].map(async (peer) => {
          if (isPeerClosed(peer) || !peer.currentRemoteDescription) return;
          try {
            await applySenderQuality(peer, effectiveBitrate, config.fps, config.codec);
          } catch {
            // Ignore transient sender parameter errors during peer churn
          }
        }),
      );
    };

    const unsubAdded = onChildAdded(viewersRef, async (viewerSnap) => {
      const viewerId = viewerSnap.key;
      if (!viewerId || viewerPeers.has(viewerId) || role.value !== 'broadcaster') return;

      const pc = createPeerConnection(iceServers);
      viewerPeers.set(viewerId, pc);
      viewerCount.value = viewerPeers.size;
      pc.oniceconnectionstatechange = syncBroadcasterIceState;
      syncBroadcasterIceState();
      void rebalancePeers();

      const viewerNodeRef = child(viewersRef, viewerId);
      const { flushRemoteCandidates, unsubCandidates } = bindTrickleIce(
        pc,
        child(viewerNodeRef, 'broadcasterCandidates'),
        child(viewerNodeRef, 'viewerCandidates'),
      );
      let unsubAnswer: Unsubscribe | null = null;
      const cleanupViewer = () => {
        unsubCandidates();
        unsubAnswer?.();
      };
      viewerCleanups.set(viewerId, cleanupViewer);
      unsubscribers.push(cleanupViewer);

      for (const track of stream.getTracks()) {
        pc.addTrack(track, stream);
      }

      lockSelectedVideoCodec(pc, roomMeta.codec);

      try {
        const offer = await pc.createOffer();
        if (offer.sdp) {
          offer.sdp = unlockSdpVideoBitrate(offer.sdp, baseMaxBitrateMbps);
        }
        await pc.setLocalDescription(offer);

        if (
          role.value !== 'broadcaster' ||
          roomId.value !== newRoomId ||
          viewerPeers.get(viewerId) !== pc ||
          isPeerClosed(pc)
        ) {
          return;
        }

        const offerSdp = unlockSdpVideoBitrate(
          pc.localDescription?.sdp ?? offer.sdp ?? '',
          baseMaxBitrateMbps,
        );
        await set(child(viewerNodeRef, 'offer'), offerSdp);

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
            const answerSdp = unlockSdpVideoBitrate(rawAnswer, baseMaxBitrateMbps);
            await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
            await flushRemoteCandidates();
            const effectiveBitrate = calculateBalancedBitrateMbps(
              baseMaxBitrateMbps,
              viewerPeers.size,
            );
            await applySenderQuality(pc, effectiveBitrate, roomMeta.fps, roomMeta.codec);
          } catch (err) {
            errorMessage.value =
              err instanceof Error ? err.message : 'Lỗi thiết lập kết nối P2P với người xem.';
          }
        });
      } catch (err) {
        cleanupViewer();
        viewerCleanups.delete(viewerId);
        viewerPeers.delete(viewerId);
        viewerCount.value = viewerPeers.size;
        closePeer(pc);
        syncBroadcasterIceState();
        void rebalancePeers();
        errorMessage.value = err instanceof Error ? err.message : 'Không thể tạo SDP Offer.';
      }
    });

    const unsubRemoved = onChildRemoved(viewersRef, (viewerSnap) => {
      const viewerId = viewerSnap.key;
      if (!viewerId) return;
      viewerCleanups.get(viewerId)?.();
      viewerCleanups.delete(viewerId);
      const pc = viewerPeers.get(viewerId);
      if (pc) {
        closePeer(pc);
        viewerPeers.delete(viewerId);
      }
      viewerCount.value = viewerPeers.size;
      syncBroadcasterIceState();
      void rebalancePeers();
    });

    unsubscribers.push(unsubAdded, unsubRemoved);
    startStatsPolling();
    return newRoomId;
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
    const metaRef = child(roomRef, 'meta');
    const metaSnap = await get(metaRef);

    if (!metaSnap.exists()) {
      role.value = 'idle';
      status.value = 'ended';
      errorMessage.value = 'Phòng không tồn tại hoặc người phát đã kết thúc buổi chia sẻ.';
      return;
    }

    const roomMeta = metaSnap.val() as RoomMeta;
    meta.value = roomMeta;

    const iceServers = await fetchIceServers();
    if (role.value !== 'viewer' || roomId.value !== cleanId) {
      return;
    }

    const viewerId = randomId(8);
    const viewersRef = child(roomRef, 'viewers');
    const myViewerRef = child(viewersRef, viewerId);
    activeDisconnectRef = myViewerRef;

    await onDisconnect(myViewerRef).remove();
    await set(myViewerRef, { joinedAt: Date.now() });

    const pc = createPeerConnection(iceServers);
    viewerPc = pc;
    iceState.value = pc.iceConnectionState;

    const { flushRemoteCandidates, unsubCandidates } = bindTrickleIce(
      pc,
      child(myViewerRef, 'viewerCandidates'),
      child(myViewerRef, 'broadcasterCandidates'),
    );

    pc.ontrack = (event) => {
      const nextStream = new MediaStream(remoteStream.value ? remoteStream.value.getTracks() : []);
      const incomingTracks = event.streams[0]?.getTracks() ?? [event.track];
      for (const track of incomingTracks) {
        if (!nextStream.getTracks().some((t) => t.id === track.id)) {
          nextStream.addTrack(track);
        }
      }
      remoteStream.value = nextStream;
      status.value = 'live';
    };

    pc.oniceconnectionstatechange = () => {
      iceState.value = pc.iceConnectionState;
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        status.value = 'live';
        errorMessage.value = null;
      } else if (pc.connectionState === 'failed') {
        status.value = 'error';
        errorMessage.value =
          'Kết nối thất bại. Vui lòng kiểm tra kết nối mạng hoặc cấu hình Cloudflare TURN Worker.';
      } else if (pc.connectionState === 'disconnected') {
        errorMessage.value =
          'Tín hiệu kết nối tạm gián đoạn. Kiểm tra kết nối mạng hoặc cấu hình Cloudflare TURN Worker...';
      }
    };

    const unsubMeta = onValue(metaRef, (snap) => {
      if (!snap.exists()) {
        clearListenersAndPeers();
        activeDisconnectRef = null;
        role.value = 'idle';
        status.value = 'ended';
        errorMessage.value = 'Người phát đã dừng chia sẻ màn hình.';
      }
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

    const offerRef = child(myViewerRef, 'offer');
    let offerHandled = false;
    const unsubOffer = onValue(offerRef, async (offerSnap) => {
      const rawOffer = offerSnap.val();
      if (
        offerHandled ||
        typeof rawOffer !== 'string' ||
        !rawOffer ||
        pc.currentRemoteDescription ||
        isPeerClosed(pc)
      ) {
        return;
      }

      offerHandled = true;
      unsubOffer();

      try {
        const offerSdp = unlockSdpVideoBitrate(rawOffer, roomMeta.maxBitrateMbps);
        await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
        await flushRemoteCandidates();

        const answer = await pc.createAnswer();
        if (answer.sdp) {
          answer.sdp = unlockSdpVideoBitrate(answer.sdp, roomMeta.maxBitrateMbps);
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

        const answerSdp = unlockSdpVideoBitrate(
          pc.localDescription?.sdp ?? answer.sdp ?? '',
          roomMeta.maxBitrateMbps,
        );
        await set(child(myViewerRef, 'answer'), answerSdp);
      } catch (err) {
        status.value = 'error';
        errorMessage.value =
          err instanceof Error ? err.message : 'Không thể phản hồi SDP Answer tới người phát.';
      }
    });

    unsubscribers.push(unsubMeta, unsubViewerAdded, unsubViewerRemoved, unsubCandidates, unsubOffer);
    startStatsPolling();
  }

  return {
    role,
    status,
    iceState,
    roomId,
    meta,
    viewerCount,
    errorMessage,
    stats,
    localStream,
    remoteStream,
    isBroadcaster,
    isViewer,
    startBroadcast,
    joinRoom,
    stopStream,
  };
});
