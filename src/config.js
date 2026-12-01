/**
 * Cấu hình hệ thống Stream Together
 * - Firebase Realtime Database (Signaling)
 * - Cloudflare TURN Worker & STUN/TURN Fallback
 * - Presets chất lượng Stream
 */

// 1. Cấu hình Firebase Realtime Database
// Chú ý: Hãy kiểm tra databaseURL trong Firebase Console > Realtime Database của bạn.
// Nếu Realtime DB ở us-central1: https://stream-togethers-default-rtdb.firebaseio.com
// Nếu ở khu vực khác (ví dụ Singapore): https://stream-togethers-default-rtdb.asia-southeast1.firebasedatabase.app
export const firebaseConfig = {
  apiKey: "AIzaSyCYYwM6FBAqcZidfTVHmXaUObo1XC1XUVY",
  authDomain: "stream-togethers.firebaseapp.com",
  databaseURL: "https://stream-togethers-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "stream-togethers",
  storageBucket: "stream-togethers.firebasestorage.app",
  messagingSenderId: "586051343697",
  appId: "1:586051343697:web:7dce853671ee46b838af70"
};

// 2. Cloudflare Worker URL (Lấy ephemeral credentials cho Cloudflare Calls TURN)
// Nếu muốn tắt Cloudflare TURN để giữ chi phí $0, chỉ cần gán chuỗi rỗng: cloudflareWorkerUrl = ""
export const cloudflareWorkerUrl = "https://stream-together.shadowvnn123.workers.dev";

// 3. Danh sách máy chủ STUN công cộng & Fallback ICE Servers
// Ưu tiên STUN công cộng Cloudflare & Google lên đầu để đục lỗ P2P trực tiếp (IPv6/IPv4) trước khi lùi về TURN Relay.
export const publicStunServers = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
  { urls: "stun:relay.metered.ca:80" }
];

export const fallbackIceServers = [
  ...publicStunServers,

  // TURN Relay dự phòng miễn phí (bảo đảm kết nối 100% khi 4G / Wi-Fi bị Symmetric NAT chặn STUN)
  {
    urls: [
      "turn:relay.metered.ca:80",
      "turn:relay.metered.ca:443",
      "turn:relay.metered.ca:443?transport=tcp"
    ],
    username: "openrelayproject",
    credential: "openrelayproject"
  }
];

/**
 * Hàm lấy cấu hình ICE Servers động với cơ chế Failover an toàn
 * Có timeout 4 giây qua AbortController để tránh nghẽn khởi động WebRTC.
 * @returns {Promise<{ iceServers: RTCIceServer[], isCloudflareTurn: boolean, mode: string, error?: string }>}
 */
export async function getIceServers() {
  // 1. Kiểm tra cấu hình TURN tùy chỉnh trong localStorage (nếu người dùng tự nhập)
  try {
    const customConfigStr = localStorage.getItem('st_custom_turn');
    if (customConfigStr) {
      const parsed = JSON.parse(customConfigStr);
      if (Array.isArray(parsed) && parsed.length > 0) {
        console.info('[ICE Config] Sử dụng máy chủ TURN tùy chỉnh từ cấu hình cá nhân!');
        return {
          iceServers: [...parsed, ...fallbackIceServers],
          isCloudflareTurn: false,
          mode: 'Custom TURN / STUN'
        };
      }
    }
  } catch (e) {}

  if (!cloudflareWorkerUrl) {
    console.info("[ICE Config] Cloudflare Worker URL trống -> Sử dụng chế độ miễn phí STUN / Backup TURN.");
    return {
      iceServers: fallbackIceServers,
      isCloudflareTurn: false,
      mode: "STUN / Backup TURN"
    };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 4000); // 4s timeout

  try {
    const res = await fetch(cloudflareWorkerUrl, {
      method: "GET",
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!res.ok) {
      throw new Error(`Cloudflare Worker HTTP ${res.status}`);
    }

    const data = await res.json();
    let cfServers = [];
    if (Array.isArray(data.iceServers)) {
      cfServers = data.iceServers;
    } else if (data.iceServers) {
      cfServers = [data.iceServers];
    }

    if (cfServers.length > 0) {
      console.info("[ICE Config] Lấy Cloudflare TURN thành công! Gộp cùng STUN công cộng.", cfServers);
      return {
        // Đặt STUN công cộng lên đầu để ưu tiên thu thập và kết nối trực tiếp P2P (IPv6/IPv4) trước TURN Relay
        iceServers: [
          { urls: "stun:stun.cloudflare.com:3478" },
          { urls: "stun:stun.l.google.com:19302" },
          { urls: "stun:stun1.l.google.com:19302" },
          ...cfServers,
          ...fallbackIceServers
        ],
        isCloudflareTurn: true,
        mode: "Cloudflare TURN"
      };
    } else {
      throw new Error("Không tìm thấy iceServers trong phản hồi Cloudflare Worker");
    }
  } catch (err) {
    console.warn(`[ICE Config] Gọi Cloudflare TURN thất bại (${err.message}) -> Tự động chuyển sang STUN / Backup TURN.`);
    return {
      iceServers: fallbackIceServers,
      isCloudflareTurn: false,
      mode: "STUN / Backup TURN",
      error: err.message
    };
  }
}

// 4. Cấu hình 4 Mức Chất lượng Stream theo Độ phân giải thật (Không Upscale)
export const QUALITY_PRESETS = {
  native: {
    id: "native",
    name: "Độ phân giải thật (Nguyên bản)",
    badge: "Gốc 60fps",
    width: null,
    height: null,
    fps: 60,
    bitrateLabel: "12 Mbps",
    maxBitrate: 12000000,
    bitrate: 12000000,
    constraints: {
      frameRate: { ideal: 60, max: 60 }
    },
    note: "Theo độ phân giải thật của màn hình • 60fps (12 Mbps) – Nguyên bản, không upscale"
  },
  '1080p': {
    id: "1080p",
    name: "Nét cao (Tối đa 1080p 60fps)",
    badge: "1080p 60fps",
    width: 1920,
    height: 1080,
    fps: 60,
    bitrateLabel: "6 Mbps",
    maxBitrate: 6000000,
    bitrate: 6000000,
    constraints: {
      width: { max: 1920 },
      height: { max: 1080 },
      frameRate: { ideal: 60, max: 60 }
    },
    note: "Tối đa 1920×1080 @ 60fps (6 Mbps) – Nếu màn hình gốc ≤ 1080p sẽ giữ nguyên gốc, không upscale."
  },
  '720p60': {
    id: "720p60",
    name: "Cân bằng (720p 60fps)",
    badge: "720p 60fps",
    width: 1280,
    height: 720,
    fps: 60,
    bitrateLabel: "3.2 Mbps",
    maxBitrate: 3200000,
    bitrate: 3200000,
    constraints: {
      width: { max: 1280 },
      height: { max: 720 },
      frameRate: { ideal: 60, max: 60 }
    },
    note: "Mượt mà ở 1280×720 @ 60fps (3.2 Mbps), tiết kiệm dữ liệu, phù hợp nhóm 3–5 người."
  },
  '720p30': {
    id: "720p30",
    name: "Tiết kiệm / Mạng yếu (720p 30fps)",
    badge: "720p 30fps",
    width: 1280,
    height: 720,
    fps: 30,
    bitrateLabel: "1.8 Mbps",
    maxBitrate: 1800000,
    bitrate: 1800000,
    constraints: {
      width: { max: 1280 },
      height: { max: 720 },
      frameRate: { ideal: 30, max: 30 }
    },
    note: "Tối đa 1280×720 @ 30fps (1.8 Mbps) – Tối ưu cho mạng yếu hoặc giảm tải CPU khi chơi game."
  }
};

// Aliases tương thích ngược cho các preset cũ (high, balanced, saver)
QUALITY_PRESETS.high = { ...QUALITY_PRESETS['1080p'], id: "high" };
QUALITY_PRESETS.balanced = { ...QUALITY_PRESETS['720p60'], id: "balanced" };
QUALITY_PRESETS.saver = { ...QUALITY_PRESETS['720p30'], id: "saver" };

export const PRIMARY_PRESET_KEYS = ['native', '1080p', '720p60', '720p30'];

export function normalizePresetKey(key) {
  if (!key) return 'native';
  if (key === 'high') return '1080p';
  if (key === 'balanced') return '720p60';
  if (key === 'saver') return '720p30';
  if (QUALITY_PRESETS[key]) return QUALITY_PRESETS[key].id;
  return 'native';
}

// 5. Chế độ ưu tiên nội dung (contentHint) - Mặc định 'motion' để mở khóa mã hóa phần cứng MediaFoundation/NVENC/QuickSync/AMF
export const DEFAULT_CONTENT_HINT = 'motion';
export const CONTENT_HINTS = {
  motion: {
    id: "motion",
    label: "Xem phim / Chơi game (GPU 60fps)",
    description: "Khóa contentHint='motion' để mở khóa 100% nhân cứng GPU, ưu tiên 60fps mượt mà",
    hint: "motion"
  },
  detail: {
    id: "detail",
    label: "Đọc chữ / Văn bản",
    description: "Giữ chữ và chi tiết đồ họa luôn sắc nét tối đa",
    hint: "detail"
  }
};
