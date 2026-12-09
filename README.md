# Stream Together 📺

Ứng dụng web chuyên dụng để chia sẻ màn hình (kèm âm thanh hệ thống) cho nhóm nhỏ (2–5 người), tối ưu hóa đường truyền mượt mà xuyên lục địa (Việt Nam – Mỹ). Thiết kế Dark Mode hiện đại, tối giản, dồn 100% diện tích cho khung hình stream (không cần voice chat mic, không chat chữ).

---

## ✨ Tính năng nổi bật

- **Kiến trúc P2P Mesh WebRTC:** Không qua máy chủ trung gian, độ trễ cực thấp.
- **Chống xung đột SDP (Glare) chuẩn:** So sánh chuỗi `uid` theo thứ tự bảng chữ cái (`uid` nhỏ hơn luôn đóng vai trò Caller tạo Offer, lớn hơn làm Callee nhận Answer).
- **Thu trọn vẹn Màn hình & Âm thanh hệ thống:** Sử dụng `getDisplayMedia({ video: true, audio: true })`. Tự động renegotiation khi bật/tắt chia sẻ.
- **Bộ chọn 4 Mức Chất lượng Stream:**
  1. **Ultra (2K/4K 60fps – 18 Mbps):** Khuyên dùng cho 1–3 người xem để tránh chạm trần băng thông TURN.
  2. **Nét cao (1080p 60fps – 6 Mbps):** Chuẩn cho hầu hết màn hình và game sắc nét.
  3. **Cân bằng (720p 60fps – 3 Mbps):** Mượt mà, tiết kiệm dữ liệu.
  4. **Tiết kiệm / Mạng yếu (720p 30fps – 1.8 Mbps):** Tối ưu khi mạng chập chờn.
  - *Cho phép đổi chất lượng trực tiếp ngay trong lúc đang live* (`videoTrack.applyConstraints()` & `RTCRtpSender.setParameters()`).
- **Ưu tiên nội dung & Codec:**
  - Chơi game / Đọc chữ (`detail`) vs Xem phim (`motion`).
  - Tự động ưu tiên Codec thế hệ mới **AV1** → **VP9** → **H.264** qua `setCodecPreferences`.
- **Khuếch đại âm lượng độc lập từ 0% đến 200%:** Sử dụng Web Audio API `GainNode` để kích âm thanh game, phim nhỏ kèm nút Mute nhanh.
- **Sân khấu linh hoạt:** Xem dạng lưới (Grid) hoặc phóng to làm trung tâm (Spotlight) kèm chế độ toàn màn hình (Fullscreen).
- **Hệ thống Đa TURN Dự phòng (Failover):** Ưu tiên Cloudflare TURN, tự động chuyển về STUN / Backup TURN sau 4 giây nếu Worker bị lỗi hoặc tắt.

---

## 🚀 1. Hướng dẫn cấu hình Firebase Realtime Database

Tất cả thông tin cấu hình Firebase nằm tại file `src/config.js`:

```javascript
// src/config.js
export const firebaseConfig = {
  apiKey: "AIzaSyCYYwM6FBAqcZidfTVHmXaUObo1XC1XUVY",
  authDomain: "stream-togethers.firebaseapp.com",
  databaseURL: "https://stream-togethers-default-rtdb.firebaseio.com", // << Điền URL RTDB của bạn
  projectId: "stream-togethers",
  storageBucket: "stream-togethers.firebasestorage.app",
  messagingSenderId: "586051343697",
  appId: "1:586051343697:web:7dce853671ee46b838af70"
};
```

> **Lưu ý quan trọng về `databaseURL`:**
> 1. Truy cập [Firebase Console](https://console.firebase.google.com/) > chọn project `stream-togethers` > vào **Build** > **Realtime Database**.
> 2. Nếu chưa tạo database, bấm **Create Database**.
> 3. Sao chép đường dẫn URL hiển thị ở đầu trang (ví dụ `https://stream-togethers-default-rtdb.firebaseio.com` hoặc `https://stream-togethers-default-rtdb.asia-southeast1.firebasedatabase.app`) và dán vào trường `databaseURL`.

### 🛡️ Bộ Firebase Security Rules an toàn
Vào tab **Rules** của Realtime Database, dán đoạn JSON sau và bấm **Publish**:

```json
{
  "rules": {
    ".read": false,
    ".write": false,
    "rooms": {
      ".read": false,
      ".write": false,
      "$roomId": {
        ".read": "$roomId.length >= 4 && $roomId.length <= 50",
        ".write": false,
        "peers": {
          ".read": true,
          "$uid": {
            ".write": "$uid.length >= 4 && $uid.length <= 64",
            ".validate": "newData.hasChildren(['name']) && newData.child('name').isString() && newData.child('name').val().length >= 1 && newData.child('name').val().length <= 30",
            "$field": {
              ".validate": "(newData.isString() && newData.val().length <= 100) || newData.isBoolean() || newData.isNumber()"
            }
          }
        },
        "signals": {
          ".read": true,
          "$pairId": {
            ".write": "$pairId.length >= 5 && $pairId.length <= 130",
            "offer": {
              ".validate": "newData.hasChildren(['type', 'sdp']) && newData.child('type').isString() && newData.child('type').val().length <= 20 && newData.child('sdp').isString() && newData.child('sdp').val().length <= 25000",
              "$field": {
                ".validate": "(newData.isString() && newData.val().length <= 25000) || newData.isNumber()"
              }
            },
            "answer": {
              ".validate": "newData.hasChildren(['type', 'sdp']) && newData.child('type').isString() && newData.child('type').val().length <= 20 && newData.child('sdp').isString() && newData.child('sdp').val().length <= 25000",
              "$field": {
                ".validate": "(newData.isString() && newData.val().length <= 25000) || newData.isNumber()"
              }
            },
            "$iceGroup": {
              "$iceKey": {
                ".validate": "(newData.isString() && newData.val().length <= 2000) || newData.isNumber() || newData.isBoolean() || newData.hasChildren()",
                "$iceField": {
                  ".validate": "(newData.isString() && newData.val().length <= 2000) || newData.isNumber() || newData.isBoolean() || newData.hasChildren()",
                  "$deepField": {
                    ".validate": "(newData.isString() && newData.val().length <= 2000) || newData.isNumber() || newData.isBoolean()"
                  }
                }
              }
            }
          }
        },
        "$otherRoomNode": {
          ".validate": false
        }
      }
    }
  }
}
```
*Quy tắc này chỉ cho phép đọc/ghi duy nhất 2 node `peers` và `signals`, ngăn chặn toàn bộ các truy cập trái phép vào các nhánh khác.*

---

## 🌐 2. Cloudflare Worker (TURN Server) & Cách giữ chi phí $0

Mã nguồn Worker bảo mật nằm tại thư mục `cloudflare-worker/worker.js`.

### Thông số Cloudflare:
- **App ID (TURN Key ID):** `d8d7a3de212a2bb7e0f4d97472aed59b`
- **Worker Domain:** `https://stream-together.shadowvnn123.workers.dev`

### Cách triển khai Cloudflare Worker:
```bash
cd cloudflare-worker
npx wrangler deploy
```

### 💡 Cách tắt Cloudflare TURN để giữ chi phí $0 tuyệt đối:
Nếu bạn không muốn phát sinh chi phí dữ liệu Cloudflare TURN ($0.05/GB sau mức miễn phí):
Mở file `src/config.js` và chỉ cần gán chuỗi rỗng:
```javascript
export const cloudflareWorkerUrl = "";
```
Ứng dụng sẽ ngay lập tức chuyển sang chế độ **STUN / Backup TURN miễn phí** mà không gây lỗi hoặc gián đoạn.

---

## 🔄 3. Cách thêm TURN dự phòng vào `src/config.js`

Trong `src/config.js`, tìm mảng `fallbackIceServers`. Bạn có thể thêm bất kỳ máy chủ TURN miễn phí nào (ví dụ [Metered.ca Open Relay](https://www.metered.ca/tools/openrelay/) tặng 50GB/tháng miễn phí):

```javascript
export const fallbackIceServers = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },

  // Điền thêm TURN dự phòng tại đây:
  {
    urls: [
      "turn:openrelay.metered.ca:80",
      "turn:openrelay.metered.ca:443",
      "turn:openrelay.metered.ca:443?transport=tcp"
    ],
    username: "openrelayproject",
    credential: "openrelayproject"
  }
];
```

---

## 🚢 4. Tự động Triển khai lên GitHub Pages

Dự án đã được cấu hình sẵn GitHub Actions tại `.github/workflows/deploy.yml`.

### Các bước kích hoạt GitHub Pages:
1. Đẩy mã nguồn lên repository GitHub của bạn:
   ```bash
   git add .
   git commit -m "feat: complete Stream Together app"
   git branch -M main
   git remote add origin https://github.com/HikarixLS/Stream-Together.git
   git push -u origin main
   ```
2. Trên GitHub, vào **Settings** > **Pages**.
3. Tại mục **Build and deployment** > **Source**, chọn **GitHub Actions**.
4. Mỗi lần bạn push code lên nhánh `main`, GitHub Actions sẽ tự động build và xuất bản trang web lên:
   👉 **`https://hikarixls.github.io/Stream-Together/`**

---

## 💻 5. Chạy thử nghiệm ở môi trường Local

```bash
# Cài đặt dependencies
npm install

# Khởi chạy dev server (http://localhost:5173)
npm run dev

# Build kiểm tra đóng gói
npm run build
```

---

## 🦀 6. Ứng dụng Native Rust cho Windows (đang phát triển)

Thư mục `native-rust/` chứa app Windows native riêng, không dùng Tauri/WebView và không thay đổi website. App hỗ trợ phòng native qua Firebase signaling và WebRTC H.265/G.722: streamer chia sẻ màn hình chính bằng FFmpeg `ddagrab` với NVIDIA NVENC bắt buộc, không fallback encoder CPU; âm thanh hệ thống được thu bằng WASAPI và truyền G.722 mono 16 kHz. Viewer giải mã video bằng FFmpeg (tự chọn hardware decoder nếu khả dụng), hiển thị preview 720p và phát âm thanh qua WASAPI. Phòng native không tương thích với website. Xem [`native-rust/README.md`](native-rust/README.md) để biết yêu cầu và trạng thái hiện tại.

Yêu cầu Rust stable, Visual Studio 2022 Build Tools (C++ và Windows SDK) và GPU/driver NVIDIA hỗ trợ NVENC. Xem [`native-rust/README.md`](native-rust/README.md) để chạy.

---

## 📖 Hướng dẫn sử dụng
1. Mở trang web, nhập **Tên hiển thị** và bấm **Tạo phòng stream mới** (URL sẽ có dạng `/#room-xxxxxx`).
2. Bấm **Mời bạn bè** ở thanh dưới cùng để copy link gửi cho bạn bè cùng vào.
3. Bấm **Chia sẻ màn hình** để phát:
   - Chọn toàn màn hình hoặc tab/cửa sổ.
   - Nhớ tích chọn **"Chia sẻ âm thanh hệ thống" (Share system audio)** trên popup của trình duyệt.
4. Bấm vào nút chất lượng trên thanh điều khiển để đổi giữa **4K 60fps**, **1080p 60fps**, **720p 60fps**, **720p 30fps** hoặc chế độ **Game / Phim** trực tiếp lúc đang stream.
5. Người xem có thể dùng thanh trượt âm lượng trên khung stream để kích âm lượng lên tới **200%** nếu âm thanh phát ra quá nhỏ.
