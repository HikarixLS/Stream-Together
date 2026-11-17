Hãy xây dựng cho tôi một ứng dụng web chuyên dụng để stream màn hình (kèm âm thanh hệ thống) cho nhóm nhỏ (2–5 người), thiết kế tối ưu để kết nối mượt cả trong nước lẫn quốc tế (Việt Nam – Mỹ). Ứng dụng host miễn phí trên GitHub Pages, sử dụng Firebase Realtime Database làm Signaling Server và hệ thống đa server STUN/TURN (ưu tiên Cloudflare TURN, tự động chuyển sang server dự phòng khi cần). Không cần làm tính năng voice chat (micro) và không cần khung chat chữ.

### 1. Kiến trúc & Công nghệ yêu cầu
- **Frontend:** Sử dụng Vite + React + Tailwind CSS (giao diện Dark Mode hiện đại, tối giản, tập trung tối đa diện tích cho khung hình stream), cấu hình sẵn `base` trong `vite.config.js` để deploy không lỗi đường dẫn trên GitHub Pages.
- **Signaling (Firebase Realtime DB):**
  - Quản lý phòng qua URL hash (ví dụ: `/#room-xyz`). Nếu người dùng vào trang chủ chưa có hash, hiển thị form nhập tên hiển thị và nút "Tạo phòng mới" (tự sinh mã ngẫu nhiên) hoặc nhập mã phòng có sẵn.
  - Tổ chức dữ liệu gọn nhẹ chỉ gồm 2 nhánh: `rooms/{roomId}/peers/{uid}` và `rooms/{roomId}/signals/{pairId}`.
  - Bắt buộc gọi `onDisconnect().remove()` của Firebase ngay khi vào phòng để tự động xóa peer và dọn dẹp tín hiệu nếu người dùng tắt tab hoặc rớt mạng.
- **WebRTC Mesh & Chống xung đột:**
  - Thiết lập kết nối P2P Mesh giữa các thành viên trong phòng.
  - Tránh xung đột SDP (Glare) bằng quy tắc so sánh chuỗi `uid` theo thứ tự bảng chữ cái: người có `uid` nhỏ hơn luôn đóng vai trò Caller (tạo Offer), người còn lại làm Callee (nhận Offer và trả về Answer).
  - Chỉ thu luồng từ `getDisplayMedia({ video: true, audio: true })` (không xin quyền truy cập micro `getUserMedia`). Khi người dùng bật hoặc tắt chia sẻ màn hình, dùng renegotiation (`onnegotiationneeded`) để thêm/gỡ track mượt mà.

### 2. Bộ chọn 4 Mức Chất lượng Stream & Tối ưu băng thông
- Cung cấp **4 mức cấu hình chất lượng** cho phép chọn trước khi bấm Share Screen và **có thể đổi trực tiếp ngay trong lúc đang stream** (dùng `videoTrack.applyConstraints()` kết hợp cập nhật `RTCRtpSender.setParameters()` mà không cần tắt chia sẻ).
- Bắt buộc sử dụng ràng buộc `ideal` cho toàn bộ thông số độ phân giải và FPS để trình duyệt tự động khớp với độ phân giải gốc của màn hình người chia sẻ, tránh lỗi `OverconstrainedError` trên màn hình 1080p:
  1. **Ultra (2K/4K 60fps – 18 Mbps):** `width: { ideal: 3840 }, height: { ideal: 2160 }, frameRate: { ideal: 60 }`, `maxBitrate: 18000000` (kèm ghi chú nhỏ trên UI là tốn nhiều dữ liệu TURN $0.05/GB và khuyên dùng tối đa cho 1–3 người xem để không chạm trần 50–100 Mbps/allocation của Cloudflare).
  2. **Nét cao (1080p 60fps – 6 Mbps):** `width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 }`, `maxBitrate: 6000000`.
  3. **Cân bằng (720p 60fps – 3 Mbps):** `width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 }`, `maxBitrate: 3000000`.
  4. **Tiết kiệm / Mạng yếu (720p 30fps – 1.8 Mbps):** `width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }`, `maxBitrate: 1800000`.
- Cho phép chọn chế độ ưu tiên nội dung: **Chơi game / Đọc chữ** (`videoTrack.contentHint = 'detail'`) hoặc **Xem phim** (`videoTrack.contentHint = 'motion'`).
- Ưu tiên codec **AV1** (tối ưu cho 2K/4K) rồi đến **VP9** thông qua `RTCRtpTransceiver.setCodecPreferences()` nếu trình duyệt hỗ trợ.

### 3. Tính năng giao diện (UI/UX)
- **Khu vực sân khấu (Stage):** Chiếm phần lớn màn hình, hiển thị lưới các màn hình đang được chia sẻ. Bấm vào một stream bất kỳ sẽ phóng to màn hình đó làm trung tâm (Spotlight) kèm nút bật toàn màn hình (Fullscreen).
- **Âm lượng riêng cho từng luồng Stream:** Trên góc mỗi khung stream của người xem, tích hợp thanh trượt chỉnh âm lượng âm thanh hệ thống của stream đó từ **0% đến 200%** (dùng Web Audio API `GainNode` để kích âm khi game hoặc phim quá nhỏ) kèm nút tắt tiếng (Mute) nhanh.
- **Thanh thành viên & Điều khiển dưới cùng:** Hiển thị danh sách người đang trong phòng (kèm huy hiệu *Live* cho người đang share), Nút Chia sẻ màn hình / Dừng chia sẻ (kèm menu chọn nhanh 4 mức chất lượng và chế độ Chơi game / Xem phim), Nút Copy link mời phòng, Nút Rời phòng, và badge hiển thị trạng thái kết nối mạng (đang dùng **Cloudflare TURN** hay **Chế độ miễn phí STUN / Backup TURN**).

### 4. Hệ thống Đa TURN Dự phòng (Failover) & Triển khai tự động
- **Cấu trúc `src/config.js` hỗ trợ Failover:**
  - Khai báo biến `cloudflareWorkerUrl` (có thể để trống hoặc tắt bất cứ lúc nào) và mảng `fallbackIceServers` chứa sẵn các STUN miễn phí tốc độ cao gồm `stun:stun.cloudflare.com:3478`, `stun:stun.l.google.com:19302`, và `stun:stun1.l.google.com:19302`, kèm các object mẫu có chú thích rõ ràng để tôi dễ dàng điền thêm server TURN miễn phí dự phòng khác (như Metered.ca Open Relay với `urls`, `username`, `credential`).
  - Viết hàm khởi tạo `getIceServers()` dùng `try/catch` kèm `AbortController` timeout 4 giây khi gọi `cloudflareWorkerUrl`. Nếu gọi thành công, gộp danh sách `iceServers` từ Cloudflare với `fallbackIceServers`. Nếu Worker bị tắt, hết tín dụng, hoặc trả về lỗi, ứng dụng không bị crash mà tự động chuyển sang dùng `fallbackIceServers` ngay lập tức.
- **Cloudflare Worker bảo mật (`cloudflare-worker/worker.js`):**
  - Gửi request `POST` kèm header `Authorization: Bearer ${env.TURN_API_TOKEN}`, `Content-Type: application/json`, và body `JSON.stringify({ ttl: 86400 })` tới `https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_TOKEN_ID}/credentials/generate-ice-servers`.
  - Chuẩn hóa dữ liệu trả về thành dạng mảng (`Array.isArray(data.iceServers) ? data.iceServers : [data.iceServers]`) để tương thích tuyệt đối với `RTCPeerConnection`.
  - Kiểm tra header `Origin` và xử lý `OPTIONS` (CORS preflight) để chỉ cho phép domain GitHub Pages của tôi gọi tới Worker.
- **Triển khai & Hướng dẫn:**
  - Tạo sẵn file `.github/workflows/deploy.yml` để GitHub Actions tự động build và deploy lên GitHub Pages mỗi khi push code lên nhánh `main`.
  - Viết kèm file `README.md` hướng dẫn chi tiết vị trí dán key Firebase, cách thêm TURN dự phòng vào `src/config.js`, cách deploy/tắt Cloudflare Worker khi cần giữ chi phí $0, và kèm bộ Firebase Security Rules an toàn (chỉ cho 2 node `peers` và `signals`) để copy dán vào Firebase Console.