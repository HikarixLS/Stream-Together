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

// 4. Cấu hình 4 Mức Chất lượng Stream & Bitrate
export const QUALITY_PRESETS = {
  ultra: {
    id: "ultra",
    name: "Ultra (2K/4K 60fps)",
    badge: "2K/4K 60fps",
    width: 2560,
    height: 1440,
    bitrateLabel: "18 Mbps",
    maxBitrate: 18000000,
    bitrate: 18000000,
    constraints: {
      width: { ideal: 3840 },
      height: { ideal: 2160 },
      frameRate: { ideal: 60 }
    },
    note: "Tốn nhiều dữ liệu TURN ($0.05/GB) - Khuyên dùng tối đa 1–3 người xem để tránh chạm trần băng thông."
  },
  high: {
    id: "high",
    name: "Nét cao (1080p 60fps)",
    badge: "1080p 60fps",
    width: 1920,
    height: 1080,
    bitrateLabel: "6 Mbps",
    maxBitrate: 6000000,
    bitrate: 6000000,
    constraints: {
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      frameRate: { ideal: 60 }
    },
    note: "Khuyên dùng chuẩn cho đa số game & chia sẻ màn hình sắc nét."
  },
  balanced: {
    id: "balanced",
    name: "Cân bằng (720p 60fps)",
    badge: "720p 60fps",
    width: 1280,
    height: 720,
    bitrateLabel: "3 Mbps",
    maxBitrate: 3000000,
    bitrate: 3000000,
    constraints: {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 60 }
    },
    note: "Mượt mà, tiết kiệm dữ liệu, phù hợp nhóm 3–5 người."
  },
  saver: {
    id: "saver",
    name: "Tiết kiệm / Mạng yếu (720p 30fps)",
    badge: "720p 30fps",
    width: 1280,
    height: 720,
    bitrateLabel: "1.8 Mbps",
    maxBitrate: 1800000,
    bitrate: 1800000,
    constraints: {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 }
    },
    note: "Tối ưu nhất cho mạng yếu hoặc kết nối quốc tế chập chờn."
  }
};

// 5. Chế độ ưu tiên nội dung (contentHint)
export const CONTENT_HINTS = {
  detail: {
    id: "detail",
    label: "Chơi game / Đọc chữ",
    description: "Giữ chữ và chi tiết đồ họa luôn sắc nét tối đa",
    hint: "detail"
  },
  motion: {
    id: "motion",
    label: "Xem phim / Video",
    description: "Ưu tiên độ mượt mà khung hình khi chuyển động nhanh",
    hint: "motion"
  }
};
