import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateBalancedBitrateMbps,
  calculateOptimalBitrateMbps,
  fetchIceServers,
  filterCodecCapabilities,
  isValidCustomRoomId,
  sanitizeCustomRoomId,
  unlockSdpVideoBitrate,
} from '../src/utils/webrtc.ts';
import { classifyAcceleration, extractStatsFromReport } from '../src/utils/stats.ts';

test('filterCodecCapabilities keeps only selected codec plus video/rtx', () => {
  const caps = [
    { mimeType: 'video/VP8' },
    { mimeType: 'video/VP9' },
    { mimeType: 'video/H264' },
    { mimeType: 'video/AV1' },
    { mimeType: 'video/rtx' },
  ];
  const filtered = filterCodecCapabilities(caps, 'VP9');
  assert.deepEqual(
    filtered.map((c) => c.mimeType),
    ['video/VP9', 'video/rtx'],
  );
  assert.deepEqual(filterCodecCapabilities([{ mimeType: 'video/H264' }], 'AV1'), []);
});

test('calculateOptimalBitrateMbps and calculateBalancedBitrateMbps scale by pixels, fps, codec, and peers', () => {
  assert.equal(calculateOptimalBitrateMbps(1920, 1080, 60, 'video/VP9'), 12);
  assert.equal(calculateOptimalBitrateMbps(2560, 1440, 60, 'video/AV1'), 20);
  assert.equal(calculateOptimalBitrateMbps(3840, 2160, 60, 'video/VP9'), 30);
  assert.equal(calculateOptimalBitrateMbps(2560, 1440, 60, 'video/H264'), 26);
  assert.equal(calculateOptimalBitrateMbps(1920, 1080, 30, 'video/VP9'), 8);
  assert.equal(calculateOptimalBitrateMbps(800, 600, 30, 'video/AV1'), 8);

  assert.equal(calculateBalancedBitrateMbps(30, 1), 30);
  assert.equal(calculateBalancedBitrateMbps(30, 2), 22);
  assert.equal(calculateBalancedBitrateMbps(30, 4), 11);
  assert.equal(calculateBalancedBitrateMbps(30, 10), 6);
  assert.equal(calculateBalancedBitrateMbps(12, 2), 12);
});

test('unlockSdpVideoBitrate updates only m=video codec fmtp and skips rtx and audio opus', () => {
  const sampleSdp = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98',
    'a=rtpmap:96 VP9/90000',
    'a=fmtp:96 profile-id=0',
    'a=rtpmap:97 rtx/90000',
    'a=fmtp:97 apt=96',
    'a=rtpmap:98 AV1/90000',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
  ].join('\r\n');

  const out = unlockSdpVideoBitrate(sampleSdp, 50);
  assert.match(out, /a=fmtp:96 profile-id=0;x-google-max-bitrate=50000;x-google-start-bitrate=15000\r\n/);
  assert.match(out, /a=fmtp:97 apt=96\r\n/);
  assert.match(out, /a=rtpmap:98 AV1\/90000\r\na=fmtp:98 x-google-max-bitrate=50000;x-google-start-bitrate=15000\r\n/);
  assert.match(out, /a=fmtp:111 minptime=10;useinbandfec=1$/);
});

test('classifyAcceleration and extractStatsFromReport compute hardware mode, actualCodec, bitrate, fps, and rtt', () => {
  assert.equal(classifyAcceleration('MediaFoundationVideoEncodeAccelerator', true), 'GPU (Hardware)');
  assert.equal(classifyAcceleration('libvpx', false), 'CPU (Software)');
  assert.equal(classifyAcceleration('SimulcastEncoderAdapter (libaom)', true), 'CPU (Software)');

  const fakeReport = [
    {
      id: 'codec-vp9',
      type: 'codec',
      timestamp: 3000,
      mimeType: 'video/VP9',
    },
    {
      id: 'out-1',
      type: 'outbound-rtp',
      timestamp: 3000,
      kind: 'video',
      codecId: 'codec-vp9',
      bytesSent: 3_500_000,
      framesPerSecond: 60,
      frameWidth: 2560,
      frameHeight: 1440,
      encoderImplementation: 'VideoToolbox',
      powerEfficient: true,
      qualityLimitationReason: 'none',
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

  assert.equal(snapshot.acceleration, 'GPU (Hardware)');
  assert.equal(snapshot.actualCodec, 'VP9');
  assert.equal(snapshot.actualFps, 60);
  assert.equal(snapshot.actualBitrateMbps, 10);
  assert.equal(snapshot.actualResolution, '2560x1440');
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
