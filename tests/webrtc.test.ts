import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateBalancedBitrateMbps,
  fetchIceServers,
  getVideoBitrateSdpParams,
  injectVideoBitrateSdp,
  isValidCustomRoomId,
  resolveResolutionBitrateProfile,
  sanitizeCustomRoomId,
  sortCodecPreferences,
  syncPrewarmedTracks,
} from '../src/utils/webrtc.ts';
import {
  applyTurnIceConfiguration,
  createOffererTurnFallbackController,
  createPrioritizedCandidateSender,
  createStunOnlyPeerConnection,
  detectActiveIcePathFromReport,
  isIpv6IceCandidate,
  isPublicIpv4,
  isRelayIceCandidate,
} from '../src/utils/ice.ts';
import {
  createMappedPortCandidateHelper,
  MAPPED_PORT_STORAGE_KEY,
} from '../src/utils/mappedPortCandidate.ts';
import {
  clearHostRoomFlag,
  getHostRoomFlagKey,
  getOrCreateClientId,
  isHostRoomFlag,
  LEGACY_ROLE_STORAGE_KEYS,
  resolveRoomEntryRole,
  setHostRoomFlag,
} from '../src/utils/roomRole.ts';
import { attachLocalPreviewVideo } from '../src/utils/localPreview.ts';
import { classifyHwAccel, collectPeerStats, extractStatsFromReport } from '../src/utils/stats.ts';
import {
  chunkEncodedFrame,
  isNewerFrame,
  MAX_PAYLOAD_BYTES,
  parsePacket,
} from '../src/utils/webcodecs/protocol.ts';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  const storage = {
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
  } as unknown as Storage;
  return { storage, data };
}

test('sortCodecPreferences prioritizes h265 profile-id=1, other h265, h264 fallback, and keeps all codecs', () => {
  const caps = [
    { mimeType: 'video/VP8' },
    { mimeType: 'video/VP9' },
    { mimeType: 'video/H264', sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1' },
    { mimeType: 'video/H265', sdpFmtpLine: 'profile-id=2' },
    { mimeType: 'video/H265', sdpFmtpLine: 'profile-id=1;tier-flag=0' },
    { mimeType: 'video/AV1' },
    { mimeType: 'video/rtx' },
  ];
  const sorted = sortCodecPreferences(caps, 'h265');
  assert.equal(sorted.length, caps.length);
  assert.equal(sorted[0].sdpFmtpLine, 'profile-id=1;tier-flag=0');
  assert.equal(sorted[1].sdpFmtpLine, 'profile-id=2');
  assert.equal(sorted[2].mimeType, 'video/H264');
});

test('getVideoBitrateSdpParams, resolveResolutionBitrateProfile, and calculateBalancedBitrateMbps scale properly', () => {
  assert.deepEqual(getVideoBitrateSdpParams(60, 100), {
    minKbps: 15000,
    startKbps: 45000,
    maxKbps: 100000,
  });
  assert.deepEqual(getVideoBitrateSdpParams(60, 200), {
    minKbps: 20000,
    startKbps: 90000,
    maxKbps: 200000,
  });
  assert.deepEqual(resolveResolutionBitrateProfile(1920, 1080, 'h265'), {
    defaultBps: 70_000_000,
    autoCapBps: 100_000_000,
  });
  assert.deepEqual(resolveResolutionBitrateProfile(3840, 2160, 'h265'), {
    defaultBps: 145_000_000,
    autoCapBps: 200_000_000,
  });

  assert.equal(calculateBalancedBitrateMbps(100, 1), 100);
  assert.equal(calculateBalancedBitrateMbps(100, 2), 50);
  assert.equal(calculateBalancedBitrateMbps(30, 2), 30);
});

test('injectVideoBitrateSdp updates only m=video codec fmtp, inserts b=AS/b=TIAS after c=IN, and skips rtx/audio', () => {
  const sampleSdp = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98',
    'c=IN IP4 0.0.0.0',
    'b=AS:2000',
    'a=rtpmap:96 H265/90000',
    'a=fmtp:96 profile-id=1;x-google-max-bitrate=1000',
    'a=rtpmap:97 rtx/90000',
    'a=fmtp:97 apt=96',
    'a=rtpmap:98 AV1/90000',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
  ].join('\r\n');

  const out = injectVideoBitrateSdp(sampleSdp, {
    minKbps: 20000,
    startKbps: 90000,
    maxKbps: 200000,
  });
  assert.match(out, /c=IN IP4 0\.0\.0\.0\r\nb=AS:200000\r\nb=TIAS:200000000\r\n/);
  assert.match(
    out,
    /a=fmtp:96 profile-id=1;x-google-min-bitrate=20000;x-google-start-bitrate=90000;x-google-max-bitrate=200000\r\n/,
  );
  assert.match(out, /a=fmtp:97 apt=96\r\n/);
  assert.match(
    out,
    /a=rtpmap:98 AV1\/90000\r\na=fmtp:98 x-google-min-bitrate=20000;x-google-start-bitrate=90000;x-google-max-bitrate=200000\r\n/,
  );
  assert.match(out, /a=fmtp:111 minptime=10;useinbandfec=1$/);
});

test('classifyHwAccel prioritizes powerEfficient=true and classifies ExternalDecoder correctly', async () => {
  assert.equal(classifyHwAccel('ExternalDecoder (D3D11VideoDecoder)', true), 'GPU');
  assert.equal(classifyHwAccel('ExternalDecoder (D3D11VideoDecoder)', false), 'GPU');
  assert.equal(classifyHwAccel('ExternalDecoder (ffmpeg)', false), 'CPU');
  assert.equal(classifyHwAccel('MediaFoundationVideoEncodeAccelerator', false), 'GPU');
  assert.equal(classifyHwAccel('D3D11VideoDecoder', undefined), 'GPU');
  assert.equal(classifyHwAccel('libvpx', true), 'GPU');
  assert.equal(classifyHwAccel('SimulcastEncoderAdapter (libaom)', false), 'CPU');
  assert.equal(classifyHwAccel('', true), 'GPU');
  assert.equal(classifyHwAccel('', false), 'CPU');
  assert.equal(classifyHwAccel('unknown', undefined), 'Unknown');
  assert.equal(classifyHwAccel('', undefined), 'Unknown');

  const viewerMapReport = new Map<string, RTCStats>([
    [
      'codec-hevc',
      { id: 'codec-hevc', type: 'codec', timestamp: 2000, mimeType: 'video/H265' } as RTCStats,
    ],
    [
      'in-audio',
      {
        id: 'in-audio',
        type: 'inbound-rtp',
        timestamp: 2000,
        kind: 'audio',
        bytesReceived: 999_999,
      } as RTCStats,
    ],
    [
      'remote-in-video',
      {
        id: 'remote-in-video',
        type: 'remote-inbound-rtp',
        timestamp: 2000,
        kind: 'video',
        roundTripTime: 0.012,
      } as RTCStats,
    ],
    [
      'in-video-empty',
      {
        id: 'in-video-empty',
        type: 'inbound-rtp',
        timestamp: 2000,
        kind: 'video',
        framesDecoded: 0,
        bytesReceived: 0,
      } as RTCStats,
    ],
    [
      'in-video-hevc',
      {
        id: 'in-video-hevc',
        type: 'inbound-rtp',
        timestamp: 2000,
        kind: 'video',
        codecId: 'codec-hevc',
        framesDecoded: 120,
        bytesReceived: 4_500_000,
        framesPerSecond: 60,
        frameWidth: 3840,
        frameHeight: 2160,
        decoderImplementation: 'ExternalDecoder (D3D11VideoDecoder)',
        powerEfficientDecoder: true,
      } as RTCStats,
    ],
  ]);
  const fakeViewerPc = {
    getStats: async () => viewerMapReport,
  } as unknown as RTCPeerConnection;
  const viewerResult = await collectPeerStats(fakeViewerPc, 'viewer');
  assert.equal(viewerResult.snapshot.acceleration, 'GPU');
  assert.equal(viewerResult.snapshot.implementation, 'ExternalDecoder (D3D11VideoDecoder)');
  assert.equal(viewerResult.snapshot.powerEfficient, true);
  assert.equal(viewerResult.snapshot.actualCodec, 'HEVC (H.265)');
  assert.equal(viewerResult.snapshot.actualResolution, '3840x2160');

  const fakeReport = [
    {
      id: 'codec-h265',
      type: 'codec',
      timestamp: 3000,
      mimeType: 'video/H265',
    },
    {
      id: 'out-remote',
      type: 'outbound-rtp',
      timestamp: 3000,
      kind: 'video',
      isRemote: true,
      bytesSent: 9_999_999,
      framesEncoded: 500,
    },
    {
      id: 'out-idle',
      type: 'outbound-rtp',
      timestamp: 3000,
      kind: 'video',
      bytesSent: 0,
      framesEncoded: 0,
    },
    {
      id: 'out-active',
      type: 'outbound-rtp',
      timestamp: 3000,
      kind: 'video',
      codecId: 'codec-h265',
      bytesSent: 3_500_000,
      framesEncoded: 60,
      framesPerSecond: 60,
      frameWidth: 1920,
      frameHeight: 1080,
      encoderImplementation: 'MediaFoundationVideoEncodeAccelerator',
      powerEfficientEncoder: true,
      qualityLimitationReason: 'none',
      qualityLimitationResolutionChanges: 0,
    },
    {
      id: 'pair-1',
      type: 'candidate-pair',
      timestamp: 3000,
      state: 'succeeded',
      nominated: true,
      currentRoundTripTime: 0.008,
    },
  ];

  const { snapshot, nextSample } = extractStatsFromReport(fakeReport, 'broadcaster', {
    bytes: 1_000_000,
    timestamp: 1000,
  });

  assert.equal(snapshot.acceleration, 'GPU');
  assert.equal(snapshot.actualCodec, 'HEVC (H.265)');
  assert.equal(snapshot.actualFps, 60);
  assert.equal(snapshot.actualBitrateMbps, 10);
  assert.equal(snapshot.actualResolution, '1920x1080');
  assert.equal(snapshot.rttMs, 8);
  assert.equal(snapshot.networkRoute, 'P2P Direct');
  assert.deepEqual(nextSample, { bytes: 3_500_000, timestamp: 3000 });
});

test('extractStatsFromReport classifies relay candidate-pair as Cloudflare TURN and missing pair as —', () => {
  const turnReport = [
    { id: 'loc-1', type: 'local-candidate', timestamp: 1000, candidateType: 'host' },
    { id: 'rem-1', type: 'remote-candidate', timestamp: 1000, candidateType: 'relay' },
    {
      id: 'pair-turn',
      type: 'candidate-pair',
      timestamp: 1000,
      state: 'succeeded',
      nominated: true,
      localCandidateId: 'loc-1',
      remoteCandidateId: 'rem-1',
    },
  ];
  assert.equal(extractStatsFromReport(turnReport, 'viewer').snapshot.networkRoute, 'Cloudflare TURN');
  assert.equal(extractStatsFromReport([], 'viewer').snapshot.networkRoute, '—');
});

test('webcodecs protocol chunks, parses, and handles uint32 wrap-around', () => {
  const payload = new Uint8Array(MAX_PAYLOAD_BYTES + 123);
  payload.fill(42);
  const packets = chunkEncodedFrame(payload, 0xffffffff, 123456, true, 7);
  assert.equal(packets.length, 2);

  const p0 = parsePacket(packets[0]);
  const p1 = parsePacket(packets[1]);
  assert.ok(p0 && p1);
  assert.equal(p0.frameId, 0xffffffff);
  assert.equal(p0.chunkIdx, 0);
  assert.equal(p0.totalChunks, 2);
  assert.equal(p0.isKeyFrame, true);
  assert.equal(p0.epoch, 7);
  assert.equal(p0.payload.byteLength, MAX_PAYLOAD_BYTES);
  assert.equal(p1.payload.byteLength, 123);

  assert.equal(isNewerFrame(0, 0xffffffff), true);
  assert.equal(isNewerFrame(0xffffffff, 0), false);
});

test('fetchIceServers returns STUN defaults and merges Worker iceServers with fallback on error', async () => {
  const defaults = await fetchIceServers('');
  assert.deepEqual(defaults, [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
  ]);

  const origFetch = globalThis.fetch;
  try {
    const turnServer = { urls: 'turn:turn.cloudflare.com:3478', username: 'u', credential: 'p' };
    globalThis.fetch = (async (_input, init) => {
      assert.ok(init?.signal instanceof AbortSignal);
      return new Response(JSON.stringify({ iceServers: [turnServer] }), { status: 200 });
    }) as typeof fetch;

    const merged = await fetchIceServers('https://turn-worker.example.workers.dev');
    assert.equal(merged.length, 3);
    assert.deepEqual(merged[2], turnServer);

    globalThis.fetch = (async () => {
      throw new Error('network error');
    }) as typeof fetch;
    const fallback = await fetchIceServers('https://turn-worker.example.workers.dev');
    assert.deepEqual(fallback, defaults);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('sanitizeCustomRoomId and isValidCustomRoomId normalize Vietnamese text and enforce 4-20 chars', () => {
  assert.equal(sanitizeCustomRoomId('Phòng-Game 123!@#'), 'phong-game123');
  assert.equal(sanitizeCustomRoomId('Đấu_Trường-Việt'), 'dautruong-viet');
  assert.equal(sanitizeCustomRoomId('a'.repeat(25)), 'a'.repeat(20));

  assert.equal(isValidCustomRoomId('phong-game'), true);
  assert.equal(isValidCustomRoomId('abcd'), true);
  assert.equal(isValidCustomRoomId('a'.repeat(20)), true);
  assert.equal(isValidCustomRoomId('abc'), false);
  assert.equal(isValidCustomRoomId('a'.repeat(21)), false);
  assert.equal(isValidCustomRoomId('phong_game'), false);
});

test('ICE helpers classify IPv6/relay candidates and prioritize IPv6 before IPv4', async () => {
  const ipv6Cand = 'candidate:1 1 udp 2122262783 2001:db8::1 51234 typ host';
  const ipv4Cand = 'candidate:2 1 udp 2122260223 192.168.1.10 51235 typ host';
  const relayCand = 'candidate:3 1 udp 1686052607 198.51.100.5 3478 typ relay raddr 0.0.0.0 rport 0';

  assert.equal(isIpv6IceCandidate(ipv6Cand), true);
  assert.equal(isIpv6IceCandidate(ipv4Cand), false);
  assert.equal(isRelayIceCandidate(relayCand), true);
  assert.equal(isRelayIceCandidate(ipv4Cand), false);

  const sent: string[] = [];
  const sender = createPrioritizedCandidateSender((json) => sent.push(json), 30);
  sender.handleCandidate({ candidate: relayCand });
  sender.handleCandidate({ candidate: ipv4Cand });
  sender.handleCandidate({ candidate: ipv6Cand });

  // Relay filtered, IPv6 sent immediately, IPv4 queued
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes('2001:db8::1'));

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sent.length, 2);
  assert.ok(sent[1].includes('192.168.1.10'));

  sender.setAllowRelay(true);
  sender.handleCandidate({ candidate: relayCand });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sent.length, 3);
  sender.dispose();
});

test('offerer TURN fallback timer ignores new state, starts on checking, and fires once', async () => {
  const listeners = new Set<() => void>();
  const fakePc = {
    iceConnectionState: 'new' as RTCIceConnectionState,
    signalingState: 'have-local-offer' as RTCSignalingState,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  } as unknown as RTCPeerConnection;

  const setState = (s: RTCIceConnectionState) => {
    (fakePc as { iceConnectionState: RTCIceConnectionState }).iceConnectionState = s;
    for (const fn of listeners) fn();
  };

  let triggered = 0;
  const ctrl = createOffererTurnFallbackController(fakePc, () => {
    triggered++;
  }, 40);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(triggered, 0);

  setState('checking');
  await new Promise((r) => setTimeout(r, 20));
  setState('checking');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(triggered, 1);

  setState('failed');
  assert.equal(triggered, 1);
  ctrl.dispose();
});

test('detectActiveIcePathFromReport walks transport -> selectedCandidatePairId -> candidates', () => {
  const ipv6Report = [
    { id: 't1', type: 'transport', timestamp: 1, selectedCandidatePairId: 'p1' },
    {
      id: 'p1',
      type: 'candidate-pair',
      timestamp: 1,
      localCandidateId: 'l1',
      remoteCandidateId: 'r1',
      currentRoundTripTime: 0.014,
    },
    { id: 'l1', type: 'local-candidate', timestamp: 1, address: '2001:db8::1', port: 50000, candidateType: 'host', protocol: 'udp' },
    { id: 'r1', type: 'remote-candidate', timestamp: 1, address: '2001:db8::2', port: 50001, candidateType: 'srflx', protocol: 'udp' },
  ];
  const p6 = detectActiveIcePathFromReport(ipv6Report);
  assert.equal(p6.mode, 'ipv6-p2p');
  assert.equal(p6.local, '2001:db8::1:50000 (host/udp)');
  assert.equal(p6.remote, '2001:db8::2:50001 (srflx/udp)');
  assert.equal(p6.rttMs, 14);

  const turnReport = [
    { id: 't1', type: 'transport', timestamp: 1, selectedCandidatePairId: 'p1' },
    { id: 'p1', type: 'candidate-pair', timestamp: 1, localCandidateId: 'l1', remoteCandidateId: 'r1', currentRoundTripTime: 0.032 },
    { id: 'l1', type: 'local-candidate', timestamp: 1, address: '198.51.100.1', port: 3478, candidateType: 'relay', protocol: 'udp', relayProtocol: 'tls' },
    { id: 'r1', type: 'remote-candidate', timestamp: 1, address: '203.0.113.2', port: 40000, candidateType: 'srflx', protocol: 'udp' },
  ];
  const pt = detectActiveIcePathFromReport(turnReport);
  assert.equal(pt.mode, 'turn-relay');
  assert.equal(pt.relayProtocol, 'tls');
  assert.equal(pt.rttMs, 32);
});

test('createMappedPortCandidateHelper handles host/srflx order, dedupe, ufrag reset, and SDP injection', () => {
  const prevStorage = globalThis.localStorage;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
  });

  const makeCand = (candidate: string, usernameFragment = 'u1', sdpMid = '0') =>
    ({
      candidate,
      usernameFragment,
      sdpMid,
      sdpMLineIndex: 0,
      toJSON: () => ({ candidate, usernameFragment, sdpMid, sdpMLineIndex: 0 }),
    }) as unknown as RTCIceCandidate;

  try {
    const helper = createMappedPortCandidateHelper(50010, 50050);
    const hostCand = makeCand('candidate:111 1 udp 2122260223 abc.local 50025 typ host generation 0 ufrag u1');
    const srflxCand = makeCand('candidate:222 1 udp 1686052607 115.73.28.104 1024 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag u1');
    const srflxIpv6 = makeCand('candidate:333 1 udp 1686052607 2001:db8::1 50025 typ srflx raddr :: rport 0 generation 0 ufrag u1');

    // Flag off: passthrough unchanged
    assert.equal(helper.processCandidate(srflxCand).length, 1);

    store.set(MAPPED_PORT_STORAGE_KEY, '1');

    // srflx before host: queued until host appears, then flushed without re-emitting base
    assert.equal(helper.processCandidate(srflxCand).length, 1);
    assert.equal(helper.getDebugState().pendingCount, 1);
    const flushed = helper.processCandidate(hostCand);
    assert.equal(flushed.length, 2);
    assert.match(flushed[1].candidate ?? '', /^candidate:2229 1 udp 1686052863 115\.73\.28\.104 50025 typ srflx raddr 0\.0\.0\.0 rport 0 generation 0 ufrag u1$/);
    assert.equal(helper.getDebugState().pendingCount, 0);

    // Duplicate srflx same ufrag/mid/ipv4:port is ignored
    assert.equal(helper.processCandidate(srflxCand).length, 1);
    // IPv6 srflx is never rewritten
    assert.equal(helper.processCandidate(srflxIpv6).length, 1);

    // ufrag change resets state and allows new injection
    const hostU2 = makeCand('candidate:111 1 udp 2122260223 abc.local 50026 typ host generation 0 ufrag u2', 'u2');
    const srflxU2 = makeCand('candidate:222 1 udp 1686052607 115.73.28.104 1030 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag u2', 'u2');
    helper.processCandidate(hostU2);
    const u2Out = helper.processCandidate(srflxU2);
    assert.equal(u2Out.length, 2);
    assert.match(u2Out[1].candidate ?? '', / 115\.73\.28\.104 50026 typ srflx/);

    // SDP 2-pass injection (srflx line before host line) preserves CRLF and skips duplicates
    helper.reset('sdp-test');
    const sdp = [
      'v=0',
      'a=ice-ufrag:su1',
      'm=video 9 UDP/TLS/RTP/SAVPF 96',
      'a=mid:0',
      'a=candidate:222 1 udp 1686052607 115.73.28.104 1024 typ srflx raddr 0.0.0.0 rport 0 generation 0',
      'a=candidate:111 1 udp 2122260223 abc.local 50025 typ host generation 0',
    ].join('\r\n');
    const injected = helper.injectIntoSdp(sdp);
    assert.ok(injected.includes('\r\n'));
    assert.match(
      injected,
      /a=candidate:2229 1 udp 1686052863 115\.73\.28\.104 50025 typ srflx raddr 0\.0\.0\.0 rport 0 generation 0\r\n/,
    );
    // Calling again does not duplicate
    assert.equal(helper.injectIntoSdp(sdp), sdp);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
  }
});

test('multi-peer MappedPort isolates peerA/peerB, prevents mid=0/mid=1 ufrag ping-pong, and survives ice-restart', () => {
  const prevStorage = globalThis.localStorage;
  const store = new Map<string, string>([[MAPPED_PORT_STORAGE_KEY, '1']]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
  });

  const makeCand = (candidate: string, usernameFragment: string, sdpMid: string, mLine: number) =>
    ({
      candidate,
      usernameFragment,
      sdpMid,
      sdpMLineIndex: mLine,
      toJSON: () => ({ candidate, usernameFragment, sdpMid, sdpMLineIndex: mLine }),
    }) as unknown as RTCIceCandidate;

  try {
    const peerA = createMappedPortCandidateHelper(50010, 50050, 'peerA');
    const peerB = createMappedPortCandidateHelper(50010, 50050, 'peerB');

    // peerA joins with ufrag=M4Ff, hostPort=50020
    peerA.processCandidate(makeCand('candidate:1 1 udp 2122260223 a.local 50020 typ host generation 0 ufrag M4Ff', 'M4Ff', '0', 0));
    const aOut = peerA.processCandidate(makeCand('candidate:2 1 udp 1686052607 115.73.28.104 1024 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag M4Ff', 'M4Ff', '0', 0));
    assert.equal(aOut.length, 2);
    assert.match(aOut[1].candidate ?? '', / 115\.73\.28\.104 50020 typ srflx/);

    // peerB joins with interleaved mid=0 (ufrag=4BXV) and mid=1 (ufrag=o5NZ)
    peerB.processCandidate(makeCand('candidate:1 1 udp 2122260223 b.local 50021 typ host generation 0 ufrag 4BXV', '4BXV', '0', 0));
    peerB.processCandidate(makeCand('candidate:1 1 udp 2122260223 b.local 50021 typ host generation 0 ufrag o5NZ', 'o5NZ', '1', 1));
    const bOut = peerB.processCandidate(makeCand('candidate:2 1 udp 1686052607 115.73.28.104 1025 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag 4BXV', '4BXV', '0', 0));
    assert.equal(bOut.length, 2);
    assert.match(bOut[1].candidate ?? '', / 115\.73\.28\.104 50021 typ srflx/);

    // peerB ice-restart to ufrag=N6lp, hostPort=50022 does not touch peerA
    peerB.reset('ice-restart');
    peerB.processCandidate(makeCand('candidate:1 1 udp 2122260223 b.local 50022 typ host generation 0 ufrag N6lp', 'N6lp', '0', 0));
    const bRestartOut = peerB.processCandidate(makeCand('candidate:2 1 udp 1686052607 115.73.28.104 1026 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag N6lp', 'N6lp', '0', 0));
    assert.equal(bRestartOut.length, 2);
    assert.match(bRestartOut[1].candidate ?? '', / 115\.73\.28\.104 50022 typ srflx/);

    assert.equal(peerA.getDebugState().boundHostPort, 50020);
    assert.equal(peerA.getDebugState().lastUfrag, 'M4Ff');
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
  }
});

test('MappedPort flushes pending srflx across bundled mids and respects BUNDLE group in SDP', () => {
  const prevStorage = globalThis.localStorage;
  const store = new Map<string, string>([[MAPPED_PORT_STORAGE_KEY, '1']]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
  });

  const makeCand = (candidate: string, usernameFragment: string, sdpMid: string, mLine: number) =>
    ({
      candidate,
      usernameFragment,
      sdpMid,
      sdpMLineIndex: mLine,
      toJSON: () => ({ candidate, usernameFragment, sdpMid, sdpMLineIndex: mLine }),
    }) as unknown as RTCIceCandidate;

  try {
    // Candidate events can arrive before any SDP is parsed: mid=1 srflx waits for a host on mid=0.
    const eventHelper = createMappedPortCandidateHelper(50010, 50050, 'event-peer');
    const pendingOut = eventHelper.processCandidate(
      makeCand(
        'candidate:2 1 udp 1686052607 115.73.28.104 1024 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag u1',
        'u1',
        '1',
        1,
      ),
    );
    assert.equal(pendingOut.length, 1);
    assert.equal(eventHelper.getDebugState().pendingCount, 1);

    const hostFlushOut = eventHelper.processCandidate(
      makeCand(
        'candidate:1 1 udp 2122260223 a.local 50025 typ host generation 0 ufrag u1',
        'u1',
        '0',
        0,
      ),
    );
    assert.equal(hostFlushOut.length, 2);
    assert.equal(hostFlushOut[1].sdpMid, '1');
    assert.match(hostFlushOut[1].candidate ?? '', / 115\.73\.28\.104 50025 typ srflx/);
    assert.equal(eventHelper.getDebugState().pendingCount, 0);

    // SDP order independence: BUNDLE group lets mid=0 borrow mid=1's host port even though mid=1 comes later.
    const bundleSdp = [
      'v=0',
      'a=group:BUNDLE 0 1',
      'm=video 9 UDP/TLS/RTP/SAVPF 96',
      'a=mid:0',
      'a=ice-ufrag:u1',
      'a=candidate:2 1 udp 1686052607 115.73.28.104 1024 typ srflx raddr 0.0.0.0 rport 0 generation 0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'a=mid:1',
      'a=ice-ufrag:u1',
      'a=candidate:1 1 udp 2122260223 a.local 50025 typ host generation 0',
    ].join('\r\n');
    const sdpHelper = createMappedPortCandidateHelper(50010, 50050, 'sdp-peer');
    const bundleOut = sdpHelper.injectIntoSdp(bundleSdp);
    assert.match(
      bundleOut,
      /a=candidate:29 1 udp 1686052863 115\.73\.28\.104 50025 typ srflx raddr 0\.0\.0\.0 rport 0 generation 0/,
    );

    // Without a=group:BUNDLE the two mids use separate transports and must never share a port.
    const separateSdp = [
      'v=0',
      'm=video 9 UDP/TLS/RTP/SAVPF 96',
      'a=mid:0',
      'a=ice-ufrag:u1',
      'a=candidate:1 1 udp 2122260223 a.local 50025 typ host generation 0',
      'a=candidate:2 1 udp 1686052607 115.73.28.104 1024 typ srflx raddr 0.0.0.0 rport 0 generation 0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'a=mid:1',
      'a=ice-ufrag:u1',
      'a=candidate:3 1 udp 1686052607 115.73.28.104 1030 typ srflx raddr 0.0.0.0 rport 0 generation 0',
    ].join('\r\n');
    const separateHelper = createMappedPortCandidateHelper(50010, 50050, 'sdp-peer');
    const separateOut = separateHelper.injectIntoSdp(separateSdp);
    assert.match(separateOut, /115\.73\.28\.104 50025 typ srflx/);
    const mid1Section = separateOut.slice(separateOut.indexOf('a=mid:1'));
    assert.doesNotMatch(mid1Section, /115\.73\.28\.104 50025/);
    assert.match(mid1Section, /115\.73\.28\.104 1030 typ srflx/);

    // While unbundled, a mid=1 srflx queues until its own host arrives; mid=0's port is not borrowed.
    const unbundledCandHelper = createMappedPortCandidateHelper(50010, 50050, 'unbundled-peer');
    unbundledCandHelper.injectIntoSdp(separateSdp);
    const queuedMid1 = unbundledCandHelper.processCandidate(
      makeCand(
        'candidate:4 1 udp 1686052607 115.73.28.104 1040 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag u1',
        'u1',
        '1',
        1,
      ),
    );
    assert.equal(queuedMid1.length, 1);
    const ownHostMid1 = unbundledCandHelper.processCandidate(
      makeCand(
        'candidate:5 1 udp 2122260223 b.local 50030 typ host generation 0 ufrag u1',
        'u1',
        '1',
        1,
      ),
    );
    assert.equal(ownHostMid1.length, 2);
    assert.match(ownHostMid1[1].candidate ?? '', / 115\.73\.28\.104 50030 typ srflx/);

    // An out-of-range host on mid=1 never unlocks mid=1's pending srflx.
    const badHostHelper = createMappedPortCandidateHelper(50010, 50050, 'bad-host-peer');
    badHostHelper.injectIntoSdp(separateSdp);
    badHostHelper.processCandidate(
      makeCand(
        'candidate:4 1 udp 1686052607 115.73.28.104 1041 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag u1',
        'u1',
        '1',
        1,
      ),
    );
    const badHostOut = badHostHelper.processCandidate(
      makeCand(
        'candidate:5 1 udp 2122260223 b.local 60000 typ host generation 0 ufrag u1',
        'u1',
        '1',
        1,
      ),
    );
    assert.equal(badHostOut.length, 1);
    assert.equal(badHostHelper.getDebugState().pendingCount, 1);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
  }
});

test('offerer TURN fallback noteActivity restarts timeout while checking', async () => {
  const listeners = new Set<() => void>();
  const fakePc = {
    iceConnectionState: 'checking' as RTCIceConnectionState,
    signalingState: 'have-local-offer' as RTCSignalingState,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  } as unknown as RTCPeerConnection;

  let triggered = 0;
  const ctrl = createOffererTurnFallbackController(
    fakePc,
    () => {
      triggered++;
    },
    80,
  );

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(triggered, 0);
  ctrl.noteActivity();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(triggered, 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(triggered, 1);
  ctrl.dispose();
});

test('two tabs isolation: host token in tab 1 does not grant broadcaster role in tab 2', () => {
  const prevLocalStorage = globalThis.localStorage;
  const prevSessionStorage = globalThis.sessionStorage;
  const local = createMemoryStorage();
  const tab1 = createMemoryStorage();
  const tab2 = createMemoryStorage();
  let activeSession = tab1.storage;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local.storage });
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    get: () => activeSession,
  });

  try {
    // Tab 1 creates the room: token and per-tab clientId live in tab 1 sessionStorage.
    setHostRoomFlag('room-two-tabs');
    const tab1ClientId = tab1.storage.getItem('st-client-id');
    assert.ok(tab1ClientId);
    assert.equal(
      tab1.storage.getItem(getHostRoomFlagKey('room-two-tabs')),
      `${tab1ClientId}:room-two-tabs`,
    );
    assert.equal(resolveRoomEntryRole('room-two-tabs'), 'broadcaster');

    // Tab 2 opens the room link with fresh sessionStorage and shared localStorage.
    activeSession = tab2.storage;
    assert.equal(tab2.storage.getItem(getHostRoomFlagKey('room-two-tabs')), null);
    assert.equal(isHostRoomFlag('room-two-tabs'), false);
    assert.equal(resolveRoomEntryRole('room-two-tabs'), 'viewer');
    const tab2ClientId = getOrCreateClientId();
    assert.notEqual(tab2ClientId, tab1ClientId);

    // A legacy shared flag / bare "1" token in tab 2 is rejected as well.
    tab2.storage.setItem(getHostRoomFlagKey('room-two-tabs'), '1');
    assert.equal(isHostRoomFlag('room-two-tabs'), false);
    assert.equal(resolveRoomEntryRole('room-two-tabs'), 'viewer');

    // Tab 1 still owns its host role.
    activeSession = tab1.storage;
    assert.equal(isHostRoomFlag('room-two-tabs'), true);
    assert.equal(resolveRoomEntryRole('room-two-tabs'), 'broadcaster');
  } finally {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: prevLocalStorage,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: prevSessionStorage,
    });
  }
});

test('F5 reload with valid host token keeps broadcaster role and never clears the token', () => {
  const prevLocalStorage = globalThis.localStorage;
  const prevSessionStorage = globalThis.sessionStorage;
  const local = createMemoryStorage({ [MAPPED_PORT_STORAGE_KEY]: '1' });
  const session = createMemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local.storage });
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: session.storage,
  });

  try {
    setHostRoomFlag('room-f5');
    const tokenBeforeReload = session.storage.getItem(getHostRoomFlagKey('room-f5'));
    assert.ok(tokenBeforeReload);
    assert.equal(resolveRoomEntryRole('room-f5'), 'broadcaster');

    // Simulated F5: sessionStorage survives reload and the route entry check must resolve host.
    assert.equal(isHostRoomFlag('room-f5'), true);
    assert.equal(resolveRoomEntryRole('room-f5'), 'broadcaster');
    assert.equal(session.storage.getItem(getHostRoomFlagKey('room-f5')), tokenBeforeReload);

    // A different clientId in the same tab (token from another tab) is not accepted.
    session.storage.setItem('st-client-id', 'otherclient');
    assert.equal(isHostRoomFlag('room-f5'), false);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: prevLocalStorage,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: prevSessionStorage,
    });
  }
});

test('joinRoom storage cleanup clears legacy role keys but preserves st_mapped_port_fix', () => {
  const prevLocalStorage = globalThis.localStorage;
  const prevSessionStorage = globalThis.sessionStorage;
  const legacyInitial: Record<string, string> = {
    [MAPPED_PORT_STORAGE_KEY]: '1',
    'st-host-settings': '{"fps":60}',
  };
  for (const key of LEGACY_ROLE_STORAGE_KEYS) {
    legacyInitial[key] = 'legacy';
  }
  const roomKey = getHostRoomFlagKey('room-join');
  legacyInitial[roomKey] = 'legacy-client:room-join';

  const local = createMemoryStorage(legacyInitial);
  const session = createMemoryStorage({
    'st-client-id': 'clientabc1',
    [roomKey]: 'clientabc1:room-join',
  });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local.storage });
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: session.storage,
  });

  try {
    assert.equal(isHostRoomFlag('room-join'), true);
    // joinRoom() calls clearHostRoomFlag(cleanId) synchronously before awaiting anything.
    clearHostRoomFlag('room-join');

    for (const key of LEGACY_ROLE_STORAGE_KEYS) {
      assert.equal(local.storage.getItem(key), null, `${key} should be removed from localStorage`);
    }
    assert.equal(local.storage.getItem(roomKey), null);
    assert.equal(local.storage.getItem(MAPPED_PORT_STORAGE_KEY), '1');
    assert.equal(local.storage.getItem('st-host-settings'), '{"fps":60}');
    assert.equal(session.storage.getItem(roomKey), null);
    assert.equal(isHostRoomFlag('room-join'), false);
    assert.equal(resolveRoomEntryRole('room-join'), 'viewer');
  } finally {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: prevLocalStorage,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: prevSessionStorage,
    });
  }
});

test('max-bundle + rtcpMuxPolicy require, applyTurnIceConfiguration preserves policy=all', () => {
  const prevRtc = globalThis.RTCPeerConnection;
  let capturedInit: RTCConfiguration | null = null;
  let appliedConfig: RTCConfiguration | null = null;

  class FakePC {
    config: RTCConfiguration;
    constructor(cfg: RTCConfiguration) {
      this.config = cfg;
      capturedInit = cfg;
    }
    getConfiguration(): RTCConfiguration {
      return this.config;
    }
    setConfiguration(cfg: RTCConfiguration): void {
      this.config = cfg;
      appliedConfig = cfg;
    }
  }

  Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: FakePC });
  try {
    const pc = createStunOnlyPeerConnection();
    assert.equal(capturedInit!.bundlePolicy, 'max-bundle');
    assert.equal(capturedInit!.rtcpMuxPolicy, 'require');
    assert.equal(capturedInit!.iceTransportPolicy, 'all');
    assert.equal(capturedInit!.iceCandidatePoolSize, 2);

    applyTurnIceConfiguration(pc, [{ urls: 'turn:turn.cloudflare.com:3478', username: 'u', credential: 'p' }]);
    assert.equal(appliedConfig!.iceTransportPolicy, 'all');
    assert.equal(appliedConfig!.bundlePolicy, 'max-bundle');
    assert.equal(appliedConfig!.rtcpMuxPolicy, 'require');
    assert.equal(appliedConfig!.iceCandidatePoolSize, 2);
    assert.equal(appliedConfig!.iceServers!.length, 3);
  } finally {
    Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: prevRtc });
  }
});

test('cachedHostPublicIp filters private IPs and injects immediately for peer 2 without a second srflx', () => {
  assert.equal(isPublicIpv4('115.73.28.104'), true);
  assert.equal(isPublicIpv4('192.168.1.10'), false);
  assert.equal(isPublicIpv4('10.0.0.5'), false);
  assert.equal(isPublicIpv4('100.64.0.1'), false);
  assert.equal(isPublicIpv4('172.16.0.1'), false);
  assert.equal(isPublicIpv4('2001:db8::1'), false);

  const prevStorage = globalThis.localStorage;
  const local = createMemoryStorage({ [MAPPED_PORT_STORAGE_KEY]: '1' });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local.storage });

  const makeCand = (candidate: string, usernameFragment: string, sdpMid = '0', mLine = 0) =>
    ({
      candidate,
      usernameFragment,
      sdpMid,
      sdpMLineIndex: mLine,
      toJSON: () => ({ candidate, usernameFragment, sdpMid, sdpMLineIndex: mLine }),
    }) as unknown as RTCIceCandidate;

  try {
    let cachedIp: string | null = null;
    const peer1 = createMappedPortCandidateHelper(50010, 50050, 'peer1', {
      getCachedPublicIp: () => cachedIp,
      onPublicIpDiscovered: (ip) => {
        if (!cachedIp) cachedIp = ip;
      },
      getLocalUfrag: () => 'uPeer1',
    });

    peer1.processCandidate(
      makeCand('candidate:1 1 udp 1686052607 192.168.1.5 1024 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag uPeer1', 'uPeer1'),
    );
    assert.equal(cachedIp, null);

    peer1.processCandidate(
      makeCand('candidate:2 1 udp 1686052607 115.73.28.104 1024 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag uPeer1', 'uPeer1'),
    );
    assert.equal(cachedIp, '115.73.28.104');

    const peer2 = createMappedPortCandidateHelper(50010, 50050, 'peer2', {
      getCachedPublicIp: () => cachedIp,
      getLocalUfrag: () => 'uPeer2',
    });
    const out = peer2.processCandidate(
      makeCand('candidate:3 1 udp 2122260223 p2.local 50028 typ host generation 0 ufrag uPeer2', 'uPeer2', '0', 0),
    );
    assert.equal(out.length, 2);
    assert.equal(out[1].sdpMid, '0');
    assert.equal(out[1].sdpMLineIndex, 0);
    assert.equal(out[1].usernameFragment, 'uPeer2');
    assert.match(out[1].candidate ?? '', / 115\.73\.28\.104 50028 typ srflx/);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
  }
});

test('offerer TURN fallback with requireArm waits for arm() and extends once after recent activity', async () => {
  const listeners = new Set<() => void>();
  const fakePc = {
    iceConnectionState: 'checking' as RTCIceConnectionState,
    signalingState: 'have-local-offer' as RTCSignalingState,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  } as unknown as RTCPeerConnection;

  let triggered = 0;
  const ctrl = createOffererTurnFallbackController(
    fakePc,
    () => {
      triggered++;
    },
    50,
    { requireArm: true, extendMs: 50, recentWindowMs: 200 },
  );

  // Even while checking, timer must NOT fire until armed (after remote answer + MappedPort flush)
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(triggered, 0);

  ctrl.noteActivity();
  ctrl.arm();
  await new Promise((r) => setTimeout(r, 70));
  // Extended once because activity was within recentWindowMs
  assert.equal(triggered, 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(triggered, 1);
  ctrl.dispose();
});

test('pre-warm 4 peers concurrently with shared cachedHostPublicIp: only peerC falls back to TURN (all)', async () => {
  const prevStorage = globalThis.localStorage;
  const local = createMemoryStorage({ [MAPPED_PORT_STORAGE_KEY]: '1' });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local.storage });

  const makeCand = (candidate: string, usernameFragment: string, sdpMid = '0', mLine = 0) =>
    ({
      candidate,
      usernameFragment,
      sdpMid,
      sdpMLineIndex: mLine,
      toJSON: () => ({ candidate, usernameFragment, sdpMid, sdpMLineIndex: mLine }),
    }) as unknown as RTCIceCandidate;

  try {
    const cachedIp = '115.73.28.104';
    const peers = [
      { id: 'peerA', ufrag: 'uAAA', port: 50020 },
      { id: 'peerB', ufrag: 'uBBB', port: 50021 },
      { id: 'peerC', ufrag: 'uCCC', port: 50022 },
      { id: 'peerD', ufrag: 'uDDD', port: 50023 },
    ];
    const fallbackTriggered: string[] = [];
    const controllers: ReturnType<typeof createOffererTurnFallbackController>[] = [];

    for (const p of peers) {
      const helper = createMappedPortCandidateHelper(50010, 50050, p.id, {
        getCachedPublicIp: () => cachedIp,
        getLocalUfrag: () => p.ufrag,
      });
      const out = helper.processCandidate(
        makeCand(
          `candidate:1 1 udp 2122260223 ${p.id}.local ${p.port} typ host generation 0 ufrag ${p.ufrag}`,
          p.ufrag,
        ),
      );
      assert.equal(out.length, 2);
      assert.equal(out[1].sdpMid, '0');
      assert.equal(out[1].sdpMLineIndex, 0);
      assert.equal(out[1].usernameFragment, p.ufrag);
      assert.match(out[1].candidate ?? '', new RegExp(` ${cachedIp} ${p.port} typ srflx`));

      const listeners = new Set<() => void>();
      const fakePc = {
        iceConnectionState: 'checking' as RTCIceConnectionState,
        signalingState: 'stable' as RTCSignalingState,
        addEventListener: (_: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      } as unknown as RTCPeerConnection;

      const ctrl = createOffererTurnFallbackController(
        fakePc,
        () => fallbackTriggered.push(p.id),
        40,
        { requireArm: true },
      );
      ctrl.arm();
      controllers.push(ctrl);

      // Simulate A, B, D connecting via IPv4 P2P while C stays checking
      if (p.id !== 'peerC') {
        (fakePc as { iceConnectionState: RTCIceConnectionState }).iceConnectionState = 'connected';
        for (const fn of listeners) fn();
      }
    }

    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(fallbackTriggered, ['peerC']);
    for (const c of controllers) c.dispose();
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
  }
});

test('syncPrewarmedTracks swaps video/audio tracks in place without closing PC or restarting ICE', async () => {
  const videoCalls: Array<MediaStreamTrack | null> = [];
  const audioCalls: Array<MediaStreamTrack | null> = [];
  let setParamsCalls = 0;

  const makeTransceiver = (calls: Array<MediaStreamTrack | null>) =>
    ({
      sender: {
        replaceTrack: async (t: MediaStreamTrack | null) => {
          calls.push(t);
        },
        getParameters: () => ({ encodings: [{}] }),
        setParameters: async () => {
          setParamsCalls++;
        },
      },
    }) as unknown as RTCRtpTransceiver;

  const fakeStream = (v: unknown, a: unknown) =>
    ({
      getVideoTracks: () => (v ? [v] : []),
      getAudioTracks: () => (a ? [a] : []),
    }) as unknown as MediaStream;

  const transceivers = {
    video: makeTransceiver(videoCalls),
    audio: makeTransceiver(audioCalls),
  };

  const v1 = { id: 'v1', kind: 'video' } as MediaStreamTrack;
  const a1 = { id: 'a1', kind: 'audio' } as MediaStreamTrack;
  const v2 = { id: 'v2', kind: 'video' } as MediaStreamTrack;

  const tuning = { codec: 'h265' as const, maxFps: 60, maxBitrateBps: 70_000_000 };
  const r1 = await syncPrewarmedTracks(transceivers, fakeStream(v1, a1), tuning);
  assert.deepEqual(r1, { videoOk: true, audioOk: true });
  const r2 = await syncPrewarmedTracks(transceivers, fakeStream(v2, a1), tuning);
  assert.deepEqual(r2, { videoOk: true, audioOk: true });
  const r3 = await syncPrewarmedTracks(transceivers, null);
  assert.deepEqual(r3, { videoOk: true, audioOk: true });

  assert.deepEqual(videoCalls, [v1, v2, null]);
  assert.deepEqual(audioCalls, [a1, a1, null]);
  assert.equal(setParamsCalls, 2);
});

test('attachLocalPreviewVideo keeps video muted, attaches only live video track, swaps sources, and clears only on stop', async () => {
  const prevMediaStream = globalThis.MediaStream;
  class FakeMediaStream {
    tracks: MediaStreamTrack[];
    constructor(tracks: MediaStreamTrack[] = []) {
      this.tracks = [...tracks];
    }
    getVideoTracks() {
      return this.tracks.filter((t) => t.kind === 'video');
    }
    getAudioTracks() {
      return this.tracks.filter((t) => t.kind === 'audio');
    }
  }
  Object.defineProperty(globalThis, 'MediaStream', { configurable: true, value: FakeMediaStream });

  try {
    let playCalls = 0;
    const videoEl = {
      srcObject: null as MediaStream | null,
      muted: false,
      volume: 1,
      autoplay: false,
      playsInline: false,
      readyState: 2,
      paused: false,
      videoWidth: 1920,
      videoHeight: 1080,
      error: null,
      play: async () => {
        playCalls++;
      },
    } as unknown as HTMLVideoElement;

    const v1 = { id: 'v1', kind: 'video', readyState: 'live' } as MediaStreamTrack;
    const a1 = { id: 'a1', kind: 'audio', readyState: 'live' } as MediaStreamTrack;
    const v2 = { id: 'v2', kind: 'video', readyState: 'live' } as MediaStreamTrack;

    // Start: video-only stream attached, muted=true
    const ok1 = await attachLocalPreviewVideo(
      videoEl,
      new FakeMediaStream([v1, a1]) as unknown as MediaStream,
      { retryDelayMs: 0 },
    );
    assert.equal(ok1, true);
    assert.equal(videoEl.muted, true);
    assert.equal(videoEl.volume, 0);
    assert.equal(videoEl.autoplay, true);
    assert.equal(videoEl.playsInline, true);
    assert.deepEqual((videoEl.srcObject as MediaStream).getVideoTracks(), [v1]);
    assert.deepEqual((videoEl.srcObject as MediaStream).getAudioTracks(), []);

    // Switch source: swaps to v2 without nulling while live
    const ok2 = await attachLocalPreviewVideo(
      videoEl,
      new FakeMediaStream([v2, a1]) as unknown as MediaStream,
      { retryDelayMs: 0 },
    );
    assert.equal(ok2, true);
    assert.deepEqual((videoEl.srcObject as MediaStream).getVideoTracks(), [v2]);
    assert.equal(videoEl.muted, true);

    // Stop: clears srcObject to null
    const okStop = await attachLocalPreviewVideo(videoEl, null, { retryDelayMs: 0 });
    assert.equal(okStop, false);
    assert.equal(videoEl.srcObject, null);
    assert.equal(playCalls, 2);

    // Self-recovery retry when track is live but videoWidth === 0
    let retryPlays = 0;
    const stuckEl = {
      srcObject: null as MediaStream | null,
      muted: false,
      volume: 1,
      autoplay: false,
      playsInline: false,
      readyState: 1,
      paused: true,
      videoWidth: 0,
      videoHeight: 0,
      error: null,
      play: async () => {
        retryPlays++;
        if (retryPlays === 2) {
          (stuckEl as { paused: boolean; videoWidth: number; videoHeight: number }).paused = false;
          (stuckEl as { videoWidth: number }).videoWidth = 1920;
          (stuckEl as { videoHeight: number }).videoHeight = 1080;
        }
      },
    } as unknown as HTMLVideoElement;
    await attachLocalPreviewVideo(
      stuckEl,
      new FakeMediaStream([v2]) as unknown as MediaStream,
      { retryDelayMs: 0 },
    );
    assert.equal(retryPlays, 2);
    assert.equal(stuckEl.muted, true);
    assert.equal(stuckEl.videoWidth, 1920);
  } finally {
    Object.defineProperty(globalThis, 'MediaStream', { configurable: true, value: prevMediaStream });
  }
});
