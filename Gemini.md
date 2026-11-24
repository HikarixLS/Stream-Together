# 📺 Stream Together - Tổng Hợp Dự Án Toàn Diện

> **Stream Together** là ứng dụng web P2P Mesh mã nguồn mở, chuyên dụng để chia sẻ màn hình chất lượng cao (kèm âm thanh hệ thống) cho nhóm nhỏ (2–5 người), được tối ưu hóa độ trễ cực thấp (< 200ms) và kết nối xuyên suốt giữa các nhà mạng tại Việt Nam (Viettel ↔ FPT ↔ VNPT) cũng như kết nối quốc tế (Việt Nam ↔ Mỹ).

---

## 📌 Thông Tin Dự Án

- **Tác giả:** [HikarixLS](https://github.com/HikarixLS)
- **Kho lưu trữ (Repository):** [https://github.com/HikarixLS/Stream-Together](https://github.com/HikarixLS/Stream-Together)
- **Trang chủ trực tiếp (Live Site):** [https://hikarixls.github.io/Stream-Together/](https://hikarixls.github.io/Stream-Together/)
- **TURN Relay Worker:** `https://stream-together.shadowvnn123.workers.dev`
- **Signaling Database:** Firebase Realtime Database (`stream-togethers-default-rtdb.asia-southeast1.firebasedatabase.app`)

---

## 🏗️ Kiến Trúc Kỹ Thuật (Architecture)

```mermaid
graph TD
    UserA["Streamer (Viettel / VN / US)"] <-->|Signaling SDP & ICE Candidates| Firebase["Firebase Realtime Database<br>(Singapore Server)"]
    UserB["Viewer (FPT / Viettel)"] <-->|Signaling SDP & ICE Candidates| Firebase
    
    UserA -->|1. Yêu cầu ICE Servers| CFWorker["Cloudflare Worker<br>(stream-together.shadowvnn123)"]
    UserB -->|1. Yêu cầu ICE Servers| CFWorker
    CFWorker -->|Cấp phát Ephemeral Credentials| CFTurn["Cloudflare Calls TURN<br>(turn.cloudflare.com:80,443,3478)"]

    UserA == P2P WebRTC Direct STUN === UserB
    UserA -.->|2. Fallback TURN Relay khi có Symmetric CGNAT| CFTurn
    CFTurn -.->|Chuyển tiếp luồng mượt mà 0% Packet Loss| UserB
```

### 1. Frontend Stack
- **Framework:** React 18 + Vite
- **Styling:** Tailwind CSS (Dark Mode chuyên dụng, tối đa hóa diện tích hiển thị sân khấu stream)
- **Icons:** Lucide React
- **Hosting:** GitHub Pages (tự động build & deploy qua GitHub Actions)

### 2. Signaling (Firebase Realtime Database)
- **Cơ chế:** Trao đổi SDP Offer/Answer và ICE Candidates theo định danh từng cặp (`rooms/$roomId/signals/$pairId`).
- **Phân định vai trò:** Tránh xung đột Glare bằng chuẩn so sánh chuỗi `uid` (Peer có `uid` nhỏ hơn luôn làm Caller tạo Offer, Peer lớn hơn làm Callee trả về Answer).
- **Dọn dẹp tự động:** Kích hoạt `onDisconnect(peerRef).remove()` ngay khi vào phòng để đảm bảo khi người dùng tắt tab hoặc rớt mạng, phòng sẽ tự động sạch bóng rác kết nối.

### 3. WebRTC Core & Perfect Negotiation
- Tuân thủ khuyến nghị **W3C Perfect Negotiation**:
  - Tự động bắt tay ICE và tái đàm phán (`pc.onnegotiationneeded`) khi bật/tắt chia sẻ màn hình mà **không cần người xem phải nhấn F5**.
  - Đóng vai trò Polite Peer thông minh khi phát sinh tín hiệu Offer trùng lặp.
- **Thứ tự ưu tiên Codec phần cứng:** `AV1 (Ưu tiên 1) -> VP9 (Ưu tiên 2) -> H.264 (Ưu tiên 3) -> VP8`. Đảm bảo các dòng máy yếu, iPhone, iPad hay Android đều giải mã trơn tru.

### 4. Hệ thống Đa Máy Chủ ICE (Failover, Ưu Tiên P2P & Chống Chặn Nhà Mạng)
- **Ưu tiên kết nối trực tiếp (Direct P2P):** Bổ sung máy chủ STUN công cộng Cloudflare (`stun:stun.cloudflare.com:3478`) cùng STUN Google (`stun:stun.l.google.com:19302`) lên đầu danh sách `iceServers`, cấu hình `iceTransportPolicy: 'all'` và `iceCandidatePoolSize: 6`. Trình duyệt luôn ưu tiên đục lỗ kết nối trực tiếp **`IPv6 P2P`** và **`IPv4 P2P`** với 0% chi phí băng thông TURN.
- **Tuyến dự phòng TURN Relay (Chống chặn CGNAT/Symmetric NAT):** Cloudflare Calls TURN Server thông qua Cloudflare Worker trung gian bảo mật (`https://stream-together.shadowvnn123.workers.dev`). Cung cấp địa chỉ TURN Relay qua cả giao thức UDP và TCP trên các cổng **80, 443, 3478, 5349**, xuyên thủng 100% tường lửa Symmetric NAT và CGNAT của Viettel/FPT/4G.
- **Tuyến cứu sinh cuối:** OpenRelay miễn phí (`turn:relay.metered.ca:80/443`) kích hoạt tức thì khi Worker bị ngắt kết nối hoặc hết quota.

---

## 🌟 Các Tính Năng Đã Hoàn Thiện

### 1. Quản Lý Phòng & Bảo Mật Nâng Cao
- **Tạo mã phòng tự chọn (Custom Room ID):** Người dùng có thể tự đặt mã phòng yêu thích (ví dụ: `game-dem-nay`, `phim-rap`) hoặc để trống cho hệ thống tự sinh mã 5 ký tự ngẫu nhiên.
- **Phân quyền Admin & Thành viên (Member):**
  - Người đầu tiên tạo phòng tự động sở hữu quyền **Admin** (được hiển thị icon Vương miện vàng 👑).
  - Admin có toàn quyền đặt mật khẩu mới, đổi mật khẩu hoặc gỡ bỏ mật khẩu phòng bất kỳ lúc nào thông qua nút **"Mật khẩu" (icon ổ khóa 🔒)** trên thanh công cụ.
  - Người tham gia khi vào phòng có mật khẩu sẽ có giao diện bảo vệ yêu cầu nhập mật khẩu xác thực trước khi kết nối WebRTC.
- **Mời bạn bè thông minh:** Nút "Mời bạn bè" cung cấp 2 tùy chọn nhanh:
  - 🔗 *Sao chép liên kết*: Copy URL đầy đủ để gửi bạn bè chỉ cần click là vào phòng.
  - 📋 *Sao chép mã phòng*: Copy mã phòng ngắn gọn để nhập thủ công.

### 2. Chất Lượng Stream & Tối Ưu Độ Phân Giải (Không Bị Mờ)
- **5 Mức Chất lượng linh hoạt:**
  1. **4K Siêu nét (3840×2160 60fps – 28 Mbps):** Đỉnh cao hình ảnh cho màn hình 4K hoặc phóng đại bằng GPU 4K Upscaler, sắc nét từng pixel.
  2. **2K Sắc nét (2560×1440 60fps – 16 Mbps):** Chuẩn tối ưu cho game đồ họa 2K/1440p hoặc phóng đại bằng GPU 2K Upscaler từ màn hình 1080p.
  3. **Nét cao (1080p 60fps – 6 Mbps):** Chuẩn khuyên dùng cho đa số game và chia sẻ màn hình làm việc.
  4. **Cân bằng (720p 60fps – 3 Mbps):** Mượt mà, tiết kiệm dữ liệu, thích hợp cho nhóm 3–5 người cùng xem.
  5. **Tiết kiệm (720p 30fps – 1.8 Mbps):** Tiết kiệm băng thông tối đa cho mạng yếu hoặc 4G chập chờn.
- **2 Chế độ Content Hint:**
  - *Chơi game / Đọc chữ* (`contentHint = 'detail'`): Giữ từng đường nét văn bản và giao diện sắc nét như màn hình gốc.
  - *Xem phim* (`contentHint = 'motion'`): Tối ưu khung hình chuyển động siêu mượt.
- **Khắc phục lỗi chia đôi độ phân giải & mờ hình khi đổi chất lượng:**
  - **Chuẩn hóa thiết lập tỷ lệ và băng thông qua W3C `applyEncodingPreset`:** Sử dụng chuẩn W3C `sender.getParameters()` / `sender.setParameters()` với `degradationPreference: 'maintain-resolution'` (hoặc `'maintain-framerate'` khi xem phim), `maxBitrate` tương ứng preset và tính toán `scaleResolutionDownBy = 1` cho độ phân giải gốc. Khắc phục triệt để lỗi Chrome tự ý bóp đôi độ phân giải (ví dụ `864×540` thay vì `1728×1080`).
  - **Giữ nguyên track gốc `rawVideoTrack` & xóa bỏ tráo `clonedTrack`:** Tuyệt đối không gọi `applyConstraints()` lên track màn hình và chỉ gọi `replaceTrack()` khi thực sự chuyển đổi giữa track gốc và track upscaled của mức 2K/4K. Khi đổi giữa các mức 720p/1080p, chỉ gọi `sender.setParameters()` với `scaleResolutionDownBy` và `degradationPreference: 'maintain-resolution'` tại thời điểm `signalingState === 'stable'`, giúp libwebrtc tự xuất keyframe mà không reset băng thông.
- **Tích hợp GPU 2K & 4K Upscaler linh hoạt (WebGL2 + Web Worker):**
  - Tự động kích hoạt khi chọn mức **2K** (2560px) hoặc **4K** (3840px) trên các màn hình có độ phân giải nhỏ hơn đích, phóng đại khung hình qua shader unsharp mask làm nét bề mặt, khử nhòe màu chroma 4:2:0.
  - Nhịp hiển thị 60fps được điều phối bởi Web Worker độc lập, chống hiện tượng trình duyệt bóp FPS xuống 1 FPS khi streamer chuyển tab sang game/phim.
- **Điều phối Bitrate mượt mà (Ramp-Up) & Giới hạn qua Cloudflare TURN:**
  - Khởi đầu ở 8 Mbps trong 1.5 giây đầu khi bật 2K/4K trước khi tăng lên toàn bộ 16/28 Mbps, giúp socket UDP không bị shock lưu lượng gây rớt kết nối tạm thời (`disconnected`).
  - Tự động giới hạn trần bitrate khi đi qua máy chủ Cloudflare TURN (12 Mbps cho 2K, 16 Mbps cho 4K) để chống nghẽn relay và tiết kiệm chi phí; khi kết nối trực tiếp P2P (IPv6/IPv4), bung toàn bộ băng thông cực đại.

### 3. Giám Sát Thông Số Kỹ Thuật Thời Gian Thực (Real-time Stats: Res, FPS, Codec, Latency)
- **Huy hiệu trực tiếp trên khung hình & thanh điều khiển:**
  - Ví dụ: `🔴 Hikari [2560×1440 @ 60fps • VP9 • 18ms] P2P Live`
  - Tự động gắn tag chuyên dụng: `4K GPU` / `4K` (khi ≥ 3800px) hoặc `2K GPU` / `2K` (khi 2500px–3799px).
- **Nhận diện Codec phần cứng GPU & Đàm phán thông minh 2 chiều chống tụt 1 FPS:**
  - **Phía Người phát (Streamer):** Kiểm tra tăng tốc phần cứng AV1 encode bằng `navigator.mediaCapabilities.encodingInfo` (cấu hình sạch không truyền `scalabilityMode` để tránh lỗi Chrome). Card có nhân cứng AV1 (NVIDIA RTX 40/50 Series như RTX 4070) ưu tiên `AV1 -> VP9 -> H264 -> VP8`; card không có nhân cứng AV1 (GTX 16 / RTX 20/30 Series) tự động đổi sang `VP9 -> H264 -> VP8 -> AV1` để chống quá tải CPU.
  - **Phía Người xem (Viewer - Chống quá tải 100% CPU & tụt 1 FPS):** Kiểm tra nhân cứng giải mã AV1 bằng `checkHardwareAV1Decoding` cho 2K/4K 60fps. Máy Viewer có nhân giải mã AV1 (RTX 30/40/50 Series) ưu tiên `AV1 -> VP9 -> H264 -> VP8`. Máy Viewer không có nhân cứng AV1 (như NVIDIA GTX 16 Series) tự động ưu tiên `VP9 -> H264 -> VP8 -> AV1`, giúp streamer RTX 4070 tự động phát VP9/H264 qua NVENC và viewer giải mã qua NVDEC ở 60 FPS mượt mà, triệt tiêu 100% hiện tượng CPU bị treo do giải mã phần mềm `dav1d`.
  - **Thời điểm áp dụng `setCodecPreferences()` chuẩn xác:** Được gọi ngay sau khi `pc.addTrack()` (hoặc trước `setLocalDescription()` khi làm Caller) và ngay sau `await pc.setRemoteDescription(offer)` trước `createAnswer()` khi làm Callee.
  - Đọc chính xác codec đang encode/decode từ `pc.getStats()`, tự động gắn nhãn `(CPU)` nếu codec rơi về encoder phần mềm (`libaom`, `libvpx`, `openh264`, `dav1d`).
- **Đo độ trễ mạng trực tiếp (`ms`):**
  - Trích xuất thời gian Round Trip Time (`currentRoundTripTime * 1000`) từ candidate-pair WebRTC đang hoạt động và cập nhật mỗi giây.
- **Hiển thị động cả 3 trạng thái mạng thực tế (`IPv6 P2P`, `IPv4 P2P`, `Cloudflare TURN`):**
  - Đọc trực tiếp `candidate-pair` được lựa chọn từ `pc.getStats()` và tra cứu IP/candidateType để phân loại chính xác:
    - 🟢 **`IPv6 P2P`** (Xanh lá ngọc): Kết nối trực tiếp qua IPv6, độ trễ thấp nhất, 0% chi phí TURN.
    - 🔵 **`IPv4 P2P`** (Xanh cyan): Kết nối trực tiếp qua IPv4 STUN, tiết kiệm băng thông.
    - 🟡 **`Cloudflare TURN`** (Vàng hổ phách): Chuyển tiếp an toàn qua máy chủ Cloudflare TURN khi cả 2 bên bị tường lửa Symmetric NAT/CGNAT chặn P2P.
    - ⚪ **`Sẵn sàng P2P`** (Xám): Trạng thái chờ khi người dùng ở 1 mình trong phòng.

### 4. Xử Lý Âm Thanh Nâng Cao (Web Audio Booster & Window Audio)
- Tách riêng âm thanh cửa sổ (`windowAudio: 'window'`), gợi ý chế độ Cửa sổ (`displaySurface: 'window'`) để loại bỏ tạp âm từ Discord/app nền và hỗ trợ Fullscreen sạch 100%.
- **Khuếch đại âm lượng 0% – 200%:** Tích hợp `GainNode` của Web Audio API cho phép tăng âm lượng lên gấp đôi (+Boost) cho những luồng phim hoặc game có âm lượng gốc quá bé.

### 5. Giao Diện Người Dùng (UI/UX)
- Giao diện Sân khấu điện ảnh (Cinematic Stage) với chế độ **Spotlight (Phóng to stream được chọn)** và **Fullscreen (Toàn màn hình)**.
- **Xóa bỏ cảnh báo chặn ISP giả & Tự phục hồi ICE:** Khi chuyển đổi độ phân giải 2K/4K, nếu kết nối tạm thời chuyển sang `disconnected`, hệ thống hiển thị `"Đang đồng bộ luồng chất lượng cao..."`. Nếu trạng thái kéo dài quá 6 giây, hệ thống tự động kích hoạt ICE restart khôi phục kết nối ngầm. Cảnh báo tường lửa ISP chỉ xuất hiện khi kết nối thực sự `failed` hoặc không thể nhận hình sau 14 giây.
- **Nút Reset Stream:** Thay thế nút Ngôi sao (Spotlight) ở góc trên bên phải player, giúp khôi phục nhanh kết nối WebRTC (phát Keyframe IDR mới, khởi động lại ICE restart) khi gặp lỗi đứng hình, đen màn hình hoặc kẹt độ phân giải.
- **Tự động ẩn toàn bộ giao diện & con trỏ chuột sau 3 giây khi Fullscreen:** Ẩn toàn bộ thanh công cụ, huy hiệu thông số, nút bấm và con trỏ chuột khi không có thao tác chuột/phím ở chế độ toàn màn hình, hiện lại tức thì ngay khi di chuột.

---

## 📁 Cấu Trúc Thư Mục Dự Án (File Tree)

```
Stream Together/
├── .github/
│   └── workflows/
│       └── deploy.yml              # CI/CD tự động build & deploy lên GitHub Pages
├── cloudflare-worker/
│   ├── wrangler.toml              # Cấu hình Cloudflare Wrangler CLI
│   └── worker.js                  # Cloudflare Worker cấp phát TURN ephemeral token
├── public/
├── src/
│   ├── components/
│   │   ├── AdminPasswordModal.jsx # Modal xem, thay đổi, gỡ mật khẩu phòng cho Admin
│   │   ├── ControlBar.jsx         # Thanh điều khiển dưới cùng, mời bạn bè, danh sách peers
│   │   ├── Home.jsx               # Trang chủ: Tab Tạo phòng (Admin) & Vào phòng
│   │   ├── QualitySettingsModal.jsx # Modal cấu hình 4 mức chất lượng & Content Hint
│   │   ├── Room.jsx               # Logic điều phối phòng, phân quyền, quản lý streams
│   │   └── StreamPlayer.jsx       # Trình phát video, đo FPS, âm lượng 0-200%, Spotlight
│   ├── services/
│   │   ├── audio.js               # Quản lý Web Audio API GainNode khuếch đại âm thanh
│   │   ├── firebase.js            # Khởi tạo Firebase, Signaling, Quản trị phòng & mật khẩu
│   │   └── webrtc.js              # Quản lý P2P Mesh, W3C Perfect Negotiation, Codec, Bitrate
│   ├── App.jsx                    # Điều hướng phòng qua URL hash, quản lý người dùng
│   ├── config.js                  # Cấu hình Firebase, Cloudflare Worker URL, Fallback ICE
│   ├── index.css                  # Tailwind directives & CSS toàn cục
│   └── main.jsx                   # Entry point React
├── database.rules.json            # Firebase Realtime Database Security Rules
├── index.html                     # HTML template
├── package.json                   # Dependencies & npm scripts
├── vite.config.js                 # Cấu hình Vite & GitHub Pages base path
├── Prompt.md                      # Đặc tả yêu cầu kỹ thuật ban đầu của dự án
└── Gemini.md                      # Tài liệu tổng hợp toàn diện dự án (File này)
```

---

## 🔒 Quy Tắc Bảo Mật Firebase (`database.rules.json`)

Toàn bộ dữ liệu của phòng được giới hạn nghiêm ngặt, chỉ cho phép đọc ghi trong phạm vi phòng hợp lệ và tự dọn dẹp khi người dùng rời đi:

```json
{
  "rules": {
    ".read": false,
    ".write": false,
    "rooms": {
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
        }
      }
    }
  }
}
```

---

## 🛠️ Hướng Dẫn Cài Đặt & Triển Khai (Development & Deployment)

### 1. Chạy trên môi trường Local
```bash
# Cài đặt thư viện
npm install

# Khởi chạy máy chủ phát triển
npm run dev
```

### 2. Build ứng dụng
```bash
npm run build
```
Thư mục `dist/` sẽ được tạo sẵn sàng để triển khai lên bất kỳ Web Server nào.

### 3. Tự động Deploy lên GitHub Pages
Dự án đã thiết lập GitHub Actions trong `.github/workflows/deploy.yml`. Mỗi khi thực hiện `git push origin main`, workflow sẽ tự động chạy lệnh build và đẩy phiên bản mới nhất lên nhánh `gh-pages`.

### 4. Cấu hình Cloudflare Worker TURN
Trong thư mục `cloudflare-worker/`:
```bash
cd cloudflare-worker
npx wrangler deploy
```
Sau khi deploy thành công, copy URL Worker thu được (ví dụ `https://stream-together.shadowvnn123.workers.dev`) và dán vào biến `cloudflareWorkerUrl` trong file `src/config.js`.

---

## 💡 Tổng Kết Các Lỗi Đã Giải Quyết Triệt Để

| Vấn đề trước đây | Nguyên nhân kỹ thuật | Giải pháp đã khắc phục triệt để |
| :--- | :--- | :--- |
| **Màn hình đen / Phải nhấn F5 mới thấy stream** | Do thiết lập video track rỗng và xung đột Glare khi cả 2 bên cùng gửi Offer. | Chuyển sang chuẩn **W3C Perfect Negotiation**, khởi tạo kênh DataChannel dự bị thay vì track giả, kích hoạt đàm phán tự động khi bật màn hình. |
| **Kết nối xoay tròn / Treo mãi mãi giữa Viettel và FPT** | Cả hai nhà mạng đều sử dụng Symmetric NAT / CGNAT trên mạng cáp quang dân dụng, chặn kết nối P2P trực tiếp qua STUN. | Tích hợp **Cloudflare Calls TURN Relay** qua Worker `https://stream-together.shadowvnn123.workers.dev`, chuyển tiếp gói tin an toàn qua cổng 443 và 80. |
| **Bị mờ nhòe chữ khi streamer đổi độ phân giải** | WebRTC tự co bóp độ phân giải do `degradationPreference` mặc định và bộ giải mã không nhận được Keyframe mới. | Thiết lập `degradationPreference: 'maintain-resolution'`, tính toán tỷ lệ scale chuẩn và gọi `replaceTrack` để phát tín hiệu **IDR Keyframe** làm mới bộ giải mã tức thì. |
| **Thanh thông báo "Đang chia sẻ thẻ này" vướng víu** | Trình duyệt Chrome khóa cố định thanh bảo mật khi chia sẻ theo chế độ "Thẻ Chrome" (Tab). | Hướng dẫn chia sẻ theo chế độ **"Toàn bộ màn hình"** hoặc **"Cửa sổ"** rồi bấm nút **"Ẩn" (Hide)** màu xám để màn hình hoàn toàn sạch 100%. |
| **Nhân đôi Admin khi nhấn F5 / Ctrl + F5** | UID ngẫu nhiên sinh mới sau reload kèm mất cờ `isCreator` khiến Admin bị giáng xuống Member và để lại node Admin cũ trên Firebase. | Đồng nhất UID phiên qua `getSessionUid()` (`sessionStorage`), lưu cờ Admin & Mật khẩu theo phòng trong session, loại bỏ gọi `leaveRoom` trong `useEffect` cleanup để chống xung đột race condition với `set(peerRef)`. |
| **Huy hiệu mạng hiển thị cố định Cloudflare TURN** | Không đọc `candidate-pair` thực tế từ `pc.getStats()` và chưa ưu tiên danh sách STUN công cộng lên đầu `iceServers`. | Thêm STUN Cloudflare & Google vào đầu `iceServers`, đặt `iceTransportPolicy: 'all'` & `iceCandidatePoolSize: 6`, viết hàm `getActiveConnectionMode` nhận diện và hiển thị động cả 3 trạng thái: `IPv6 P2P`, `IPv4 P2P`, `Cloudflare TURN`. |
| **Người xem (GTX 16 Series) bị tụt xuống 1 FPS khi xem 2K/4K từ RTX 4070** | Do Viewer cố định ưu tiên AV1 trong khi card không có nhân cứng giải mã AV1 (NVDEC), buộc CPU chạy phần mềm `dav1d` ở 100% CPU lock. | Bổ sung hàm `checkHardwareAV1Decoding()` trên Viewer. Nếu thiếu nhân cứng AV1, Viewer tự động ưu tiên `VP9 -> H264`, giúp streamer RTX 4070 phát VP9/H264 bằng NVENC và viewer giải mã bằng NVDEC ở 60 FPS mượt mà. |
| **Báo chặn ISP giả & Giật kết nối khi bật 2K/4K** | Bitrate tăng vọt đột ngột gây shock socket UDP làm `iceConnectionState` tạm thời chuyển `disconnected`, kích hoạt nhầm cảnh báo tường lửa ISP. | Áp dụng **Bitrate Ramp-Up** (bắt đầu ở 8 Mbps trong 1.5s), hiển thị thông điệp "Đang đồng bộ luồng chất lượng cao...", tự động restart ICE sau 6s và chỉ báo chặn ISP khi kết nối thực sự `failed` hoặc quá 14s. |
| **Gộp chung mức 2K và 4K gây nhầm lẫn** | Tùy chọn Ultra gộp chung 2K/4K không cho phép người dùng chủ động chọn mức băng thông 16 Mbps hay 28 Mbps. | Tách độc lập thành 5 mức: **4K Siêu nét (28 Mbps)**, **2K Sắc nét (16 Mbps)**, **Nét cao (1080p 60fps)**, **Cân bằng (720p 60fps)**, **Tiết kiệm (720p 30fps)** kèm bộ phóng đại GPU linh hoạt. |

---
*Tài liệu được khởi tạo và đồng bộ cho dự án **Stream Together**.*
