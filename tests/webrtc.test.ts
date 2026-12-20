import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateBalancedBitrateMbps,
  fetchIceServers,
  getVideoBitrateSdpParams,
  injectVideoBitrateSdp,
  isValidCustomRoomId,
  sanitizeCustomRoomId,
  sortCodecPreferences,
} from '../src/utils/webrtc.ts';
import { classifyHwAccel, extractStatsFromReport } from '../src/utils/stats.ts';
import {
  chunkEncodedFrame,
  isNewerFrame,
  MAX_PAYLOAD_BYTES,
  parsePacket,
} from '../src/utils/webcodecs/protocol.ts';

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

test('getVideoBitrateSdpParams and calculateBalancedBitrateMbps scale properly', () => {
  assert.deepEqual(getVideoBitrateSdpParams(60, 100), {
    minKbps: 1500,
    startKbps: 6000,
    maxKbps: 100000,
  });
  assert.deepEqual(getVideoBitrateSdpParams(30, 50), {
    minKbps: 1000,
    startKbps: 4000,
    maxKbps: 100000,
  });
  assert.deepEqual(getVideoBitrateSdpParams(120, 100), {
    minKbps: 1500,
    startKbps: 6000,
    maxKbps: 100000,
  });

  assert.equal(calculateBalancedBitrateMbps(100, 1), 100);
  assert.equal(calculateBalancedBitrateMbps(100, 2), 50);
  assert.equal(calculateBalancedBitrateMbps(30, 2), 30);
});

test('injectVideoBitrateSdp updates only m=video codec fmtp, raises b=AS, and skips rtx/audio', () => {
  const sampleSdp = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98',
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
    minKbps: 2500,
    startKbps: 10000,
    maxKbps: 100000,
  });
  assert.match(out, /b=AS:100000\r\n/);
  assert.match(
    out,
    /a=fmtp:96 profile-id=1;x-google-min-bitrate=2500;x-google-start-bitrate=10000;x-google-max-bitrate=100000\r\n/,
  );
  assert.match(out, /a=fmtp:97 apt=96\r\n/);
  assert.match(
    out,
    /a=rtpmap:98 AV1\/90000\r\na=fmtp:98 x-google-min-bitrate=2500;x-google-start-bitrate=10000;x-google-max-bitrate=100000\r\n/,
  );
  assert.match(out, /a=fmtp:111 minptime=10;useinbandfec=1$/);
});

test('classifyHwAccel and extractStatsFromReport classify GPU/CPU, filter isRemote, and pick active stream', () => {
  assert.equal(classifyHwAccel('MediaFoundationVideoEncodeAccelerator', false), 'GPU');
  assert.equal(classifyHwAccel('D3D11VideoDecoder', undefined), 'GPU');
  assert.equal(classifyHwAccel('libvpx', true), 'CPU');
  assert.equal(classifyHwAccel('SimulcastEncoderAdapter (libaom)', true), 'CPU');
  assert.equal(classifyHwAccel('', true), 'GPU');
  assert.equal(classifyHwAccel('', false), 'CPU');
  assert.equal(classifyHwAccel('', undefined), 'Unknown');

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
