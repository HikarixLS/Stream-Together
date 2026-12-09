/**
 * Kiểm tra cấu hình phần cứng GPU & khả năng nén cứng codec ngầm khi vừa tải trang (~0.5 giây).
 * - Bước A: Nhận diện GPU thực tế qua WebGL WEBGL_debug_renderer_info.
 * - Bước B: Loopback RTCPeerConnection ngầm kiểm tra các codec encode bằng phần cứng.
 * - Bước C: Lưu cache hwCodecPriority cho toàn bộ phiên làm việc.
 */

let probePromise = null;
let cachedProbeResult = null;

const HARDWARE_IMPL_REGEX = /MediaFoundation|D3D12VideoEncodeAccelerator|ExternalEncoder|NVENC|QSV|AMF/i;

function detectGpuRendererSync() {
  let renderer = '';
  try {
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      const gl =
        canvas.getContext('webgl2', { powerPreference: 'default' }) ||
        canvas.getContext('webgl', { powerPreference: 'default' }) ||
        canvas.getContext('experimental-webgl');

      if (gl) {
        const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
        if (debugInfo) {
          renderer = String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || '');
        }
        if (!renderer) {
          renderer = String(gl.getParameter(gl.RENDERER) || '');
        }
        const loseCtx = gl.getExtension('WEBGL_lose_context');
        if (loseCtx && typeof loseCtx.loseContext === 'function') {
          loseCtx.loseContext();
        }
      }
    }
  } catch (e) {}

  const lower = renderer.toLowerCase();
  const isDiscreteGpu =
    lower.includes('nvidia') ||
    lower.includes('geforce') ||
    /\brtx\b|\bgtx\b|\bquadro\b/.test(lower) ||
    /\brx\s*\d/.test(lower) ||
    /arc\s*\(?tm\)?\s*[ab]/i.test(lower);

  return { renderer, isDiscreteGpu };
}

/**
 * Chạy bài test mã hóa loopback ngầm (~400ms) cho một codec cụ thể.
 * @param {string} targetMime
 * @returns {Promise<boolean>}
 */
export async function probeCodecHardware(targetMime) {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof RTCPeerConnection === 'undefined' ||
    typeof RTCRtpSender === 'undefined' ||
    typeof RTCRtpSender.getCapabilities !== 'function'
  ) {
    return false;
  }

  const allCodecs = RTCRtpSender.getCapabilities('video')?.codecs || [];
  const lowerTarget = targetMime.toLowerCase();

  let matching = allCodecs.filter(c => {
    const m = (c.mimeType || '').toLowerCase();
    if (lowerTarget === 'video/h265') {
      if (m !== 'video/h265' && m !== 'video/hevc') return false;
      const fmtp = (c.sdpFmtpLine || '').toLowerCase();
      // Với H.265 chỉ lọc profile-id=1 (Main 8-bit) hoặc không khai báo profile-id
      return !/profile-id=/i.test(fmtp) || /(?:^|;|\s)profile-id=1(?:;|\s|$)/.test(fmtp);
    }
    if (lowerTarget === 'video/av1') {
      return m === 'video/av1';
    }
    return m === lowerTarget;
  });

  if (matching.length === 0) return false;

  if ((lowerTarget === 'video/av1' || lowerTarget === 'video/h264') && matching.length > 1) {
    matching.sort((a, b) => {
      const fa = (a.sdpFmtpLine || '').toLowerCase();
      const fb = (b.sdpFmtpLine || '').toLowerCase();
      const getRank = (fmtp) => {
        if (lowerTarget === 'video/av1') {
          return /(?:^|;|\s)profile-id=0(?:;|\s|$)/.test(fmtp) ? 0 : !/profile-id=/i.test(fmtp) ? 1 : 2;
        }
        return fmtp.includes('profile-level-id=640032') ? 0 : /profile-level-id=64/i.test(fmtp) ? 1 : 2;
      };
      const ra = getRank(fa);
      const rb = getRank(fb);
      return ra - rb;
    });
  }

  const auxCodecs = allCodecs.filter(c => {
    const m = (c.mimeType || '').toLowerCase();
    return m === 'video/rtx' || m === 'video/red' || m === 'video/ulpfec';
  });

  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 72;
  const ctx = canvas.getContext('2d');
  let drawTimer = null;
  let tick = 0;

  const drawFrame = () => {
    if (!ctx) return;
    tick = (tick + 1) % 60;
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, 128, 72);
    ctx.fillStyle = '#6366f1';
    ctx.fillRect((tick * 2) % 96, 18, 32, 36);
  };
  drawFrame();
  drawTimer = setInterval(drawFrame, 65);

  let stream = null;
  let track = null;
  let pc1 = null;
  let pc2 = null;

  try {
    if (typeof canvas.captureStream !== 'function') return false;
    stream = canvas.captureStream(15);
    track = stream.getVideoTracks()[0];
    if (!track) return false;

    pc1 = new RTCPeerConnection();
    pc2 = new RTCPeerConnection();

    pc1.onicecandidate = (e) => {
      if (e.candidate && pc2.signalingState !== 'closed') {
        pc2.addIceCandidate(e.candidate).catch(() => {});
      }
    };
    pc2.onicecandidate = (e) => {
      if (e.candidate && pc1.signalingState !== 'closed') {
        pc1.addIceCandidate(e.candidate).catch(() => {});
      }
    };

    const tr = pc1.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
    if (typeof tr.setCodecPreferences === 'function') {
      tr.setCodecPreferences([...matching, ...auxCodecs]);
    }

    const offer = await pc1.createOffer();
    await pc1.setLocalDescription(offer);
    await pc2.setRemoteDescription(offer);
    const answer = await pc2.createAnswer();
    await pc2.setLocalDescription(answer);
    await pc1.setRemoteDescription(answer);

    // Chờ ~400ms để bộ mã hóa xuất khung hình thực tế
    await new Promise((resolve) => setTimeout(resolve, 400));

    const stats = await pc1.getStats();
    let sawEncodedFrames = false;
    for (const report of stats.values()) {
      if (
        report.type === 'outbound-rtp' &&
        (report.kind === 'video' || report.mediaType === 'video') &&
        (report.framesEncoded > 0 || report.bytesSent > 0)
      ) {
        sawEncodedFrames = true;
        const impl = report.encoderImplementation || '';
        const implementation = impl.toLowerCase();
        const isSoftwareEncoder =
          implementation.includes('libaom') ||
          implementation.includes('libvpx') ||
          implementation.includes('openh264') ||
          implementation.includes('ffmpeg') ||
          implementation.includes('software');
        if (isSoftwareEncoder) return false;

        if (report.powerEfficientEncoder === true || HARDWARE_IMPL_REGEX.test(impl)) {
          return true;
        }
      }
    }

    // Some Chromium builds omit encoderImplementation and powerEfficientEncoder from getStats().
    // Keep the real loopback result, but use the browser's power-efficiency signal when stats are incomplete.
    if (sawEncodedFrames && typeof navigator !== 'undefined' && navigator.mediaCapabilities?.encodingInfo) {
      for (const codec of matching) {
        const contentType = codec.sdpFmtpLine
          ? `${codec.mimeType};${codec.sdpFmtpLine}`
          : codec.mimeType;
        try {
          const info = await navigator.mediaCapabilities.encodingInfo({
            type: 'webrtc',
            video: {
              contentType,
              width: 1280,
              height: 720,
              bitrate: 2000000,
              framerate: 30
            }
          });
          if (info.supported && info.powerEfficient) return true;
        } catch (err) {
          console.debug(`[HardwareProbe] encodingInfo(${contentType}) error:`, err);
        }
      }
    }

    return false;
  } catch (err) {
    console.debug(`[HardwareProbe] probeCodecHardware(${targetMime}) error:`, err);
    return false;
  } finally {
    if (drawTimer) clearInterval(drawTimer);
    try {
      if (track) track.stop();
      if (stream) stream.getTracks().forEach(t => t.stop());
    } catch (e) {}
    try {
      if (pc1) pc1.close();
      if (pc2) pc2.close();
    } catch (e) {}
  }
}

/**
 * Khởi chạy bài kiểm tra phần cứng ngầm một lần duy nhất khi website tải lên.
 */
export function initSilentHardwareProbe() {
  if (probePromise) return probePromise;

  probePromise = (async () => {
    const start = performance.now();
    const gpu = detectGpuRendererSync();

    const codecProbeOrder = ['video/av1', 'video/h265', 'video/h264', 'video/vp9', 'video/vp8'];
    const codecResults = [];
    for (const mime of codecProbeOrder) {
      codecResults.push([mime, await probeCodecHardware(mime)]);
    }
    const hardwareCodecs = Object.fromEntries(codecResults);
    const hwCodecPriority = codecProbeOrder.filter(mime => hardwareCodecs[mime]);

    cachedProbeResult = {
      ...gpu,
      av1Hardware: Boolean(hardwareCodecs['video/av1']),
      h265Hardware: Boolean(hardwareCodecs['video/h265']),
      hardwareCodecs,
      hwCodecPriority,
      elapsedMs: Math.round(performance.now() - start)
    };

    console.info(
      `[HardwareProbe] Hoàn tất sau ${cachedProbeResult.elapsedMs}ms | GPU: ${cachedProbeResult.renderer || 'Unknown'} (${cachedProbeResult.isDiscreteGpu ? 'dGPU' : 'iGPU'}) | hwCodecPriority:`,
      hwCodecPriority
    );
    return cachedProbeResult;
  })();

  return probePromise;
}

export function getHardwareProbeResult() {
  return cachedProbeResult;
}

export async function waitForHardwareProbe(timeoutMs = 900) {
  if (cachedProbeResult) return cachedProbeResult;
  const p = initSilentHardwareProbe();
  try {
    return await Promise.race([
      p,
      new Promise((resolve) => setTimeout(() => resolve(cachedProbeResult), timeoutMs))
    ]);
  } catch (e) {
    return cachedProbeResult;
  }
}
