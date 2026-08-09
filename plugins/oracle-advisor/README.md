# Oracle Advisor for Codex

`oracle-advisor` là plugin Codex dùng một mô hình thứ hai làm cố vấn độc lập theo workflow do skill hướng dẫn:

- phản biện thiết kế trước khi Codex code;
- review implementation và diff sau khi code;
- phân xử các giả thuyết debug hoặc trade-off kiến trúc;
- đưa ý kiến thứ hai khi Codex bị kẹt;
- tiếp tục đúng session Oracle cũ khi có bằng chứng hoặc câu hỏi nối tiếp.
- khôi phục đúng câu trả lời khi nhiều Chrome tab trùng URL nhưng chứa trạng
  thái PRE_CODE/POST_CODE khác nhau.

Plugin kết hợp hai phần:

1. runtime MCP từ [`steipete/oracle`](https://github.com/steipete/oracle), được build và khóa checksum tại commit `573b6c7d87e8d2ea9556f2a9596585975017e1de`;
2. MCP local `oracle-followup`, bổ sung phần continuation mà Oracle MCP chưa expose;
3. skill `oracle-advisor`, quy định lúc nào nên tham vấn, cách giới hạn file, mẫu verdict, và cách Codex kiểm chứng lại lời khuyên.

Plugin nhúng tarball runtime đã build từ source MIT chính chủ, không duy trì fork
logic riêng của Oracle. Checksum SHA-256 được kiểm tra trước khi chạy; dependency
runtime vẫn được `npx` cài từ npm và cần Node.js 24 trở lên.

Đây không phải lifecycle hook và không tự động khóa việc code, merge hoặc deploy. Skill có thể tự nhận ra lúc nên chuẩn bị một cuộc tham vấn, nhưng chỉ được chạy dry-run; mọi live call đều cần người dùng duyệt scope và route trong task hiện tại.

## Cài trong Codex

Thêm public marketplace rồi cài plugin:

```powershell
codex plugin marketplace add cona88/oracle-advisor
codex plugin add oracle-advisor@cona88-oracle-advisor
```

Khởi động lại Codex, rồi bắt đầu một task mới để Codex nạp skill và MCP.

## Cách dùng

Trong một task Codex mới, có thể yêu cầu:

- `Dùng $oracle-advisor phản biện kế hoạch này trước khi code.`
- `Dùng $oracle-advisor review phần code vừa hoàn thành.`
- `Hỏi Oracle ý kiến thứ hai về nguyên nhân bug này.`
- `Tiếp tục session Oracle vừa rồi với kết quả test mới này.`

Skill cũng có thể tự kích hoạt cho thay đổi rủi ro hoặc xuyên nhiều module. Với việc gọi ngầm, Codex chỉ được chuẩn bị và dry-run. Trước mọi live call, Codex phải hiển thị file scope, token estimate, engine/model, provider/cost route, browser plan và local persistence, rồi chờ duyệt rõ ràng.

## Tiếp tục session cũ trong v0.2

Tool `oracle_followup` có hai bước:

1. `preview`: chọn parent session, chạy dry-run chính chủ của Oracle, khóa prompt/file/model/config bằng một approval token dùng một lần;
2. `execute`: chỉ nhận token đó và `confirmLive:true`, rồi tiếp tục session đã duyệt.

Nếu Codex còn giữ `sessionId`, tool dùng đúng ID đó. Nếu không, tool chỉ tự chọn session hoàn tất mới nhất trong đúng workspace và hiển thị lựa chọn ở preview; nó không lấy session mới nhất toàn máy.

Các bảo vệ được tích hợp:

- chỉ nhận file tuyệt đối, file thường, nằm trong workspace; từ chối glob, symlink/junction và file có vẻ chứa credential;
- kiểm tra lại hash file, toàn bộ cấu hình Oracle hiệu lực, parent metadata, response ID hiệu lực và route environment trước khi gửi;
- luôn truyền `--retain-hours 0`, nên preview/execute không tự dọn các Oracle session cũ;
- live call chỉ nhận bản sao tạm riêng đã đối chiếu lại kích thước/SHA-256 và đặt read-only; thay đổi file trong workspace sau đó không đổi nội dung đã duyệt;
- tách `followupModel` của nhánh parent khỏi `model` của lượt API mới;
- stable slug không lấy nội dung prompt làm tên session;
- heartbeat khi chạy lâu, chống hai follow-up đồng thời trên cùng parent trong một tiến trình MCP;
- approval token hết hạn sau 20 phút, dùng đúng một lần;
- không retry tự động khi timeout hoặc chưa rõ prompt đã được gửi hay chưa.

Sau khi một follow-up thành công, Codex dùng `childSessionId` làm parent cho lượt tiếp theo.

Nếu metadata ghi `browser.runtime.promptSubmitted=false`, ChatGPT chưa nhận
prompt. Đây là lỗi cấu hình/chọn model-effort trước khi submit, không phải một
lượt Oracle đang chạy hoặc dở dang. Không wait, reattach, harvest hay follow-up
session đó; sửa cấu hình rồi tạo consultation mới qua preview/approval bình
thường. `oracle_followup` và `oracle_recover` đều chặn trường hợp này trước khi
gọi Oracle.

## Khôi phục browser result khi tab bị trùng

Nếu kết quả harvest cũ, sai mode, hoặc khác câu trả lời đang thấy trong Chrome,
Codex phải dùng `oracle_recover` trước khi retry:

1. gọi `operation: "inspect"` với exact `sessionId` và `workspaceRoot`;
2. so sánh mọi candidate theo `state`, model, số turn và
   `lastAssistantSnippet`; không chọn chỉ vì URL trùng;
3. gọi `operation: "harvest"` với exact `targetId`, fingerprint vừa inspect và
   `confirmTargetSelection: true`.

Tool sẽ kiểm tra lại target/fingerprint ngay trước harvest, rồi gọi Oracle với
`--browser-tab <targetId> --no-recover`. Nó không gửi prompt mới, không gọi model
và không phát sinh chi phí model; tuy nhiên nó cập nhật harvest metadata trong
session local. Target ID là dữ liệu tạm thời: phải rediscover ở mỗi lần lỗi,
không tái sử dụng ID từ lần trước.

## Cấu hình mô hình

Oracle dùng API nếu môi trường đã có API key phù hợp; nếu không, có thể dùng browser mode với tài khoản ChatGPT đã đăng nhập. Xem hướng dẫn upstream để cấu hình chi tiết:

- [Oracle README](https://github.com/steipete/oracle)
- [Oracle MCP documentation](https://github.com/steipete/oracle/blob/main/docs/mcp.md)

Không ghi API key, cookie, token hoặc credential vào repo hay prompt.

Với UI ChatGPT mới trong ảnh, route Pro hiện tại là:

- model `gpt-5.6-sol`;
- `browserThinkingTime: "pro"` tương ứng `Advanced` → `Effort` → `Pro` (5/5);
- `extra-high` chỉ là Extra High không-Pro (4/5);
- không dùng preset legacy `chatgpt-pro-heavy` nếu mục tiêu là Pro 5/5 hiện tại.

Mức `pro` fail-closed: nếu Oracle không xác nhận được đúng row Pro trước khi
submit, run dừng với `promptSubmitted=false` và không phát sinh lượt model.

Tarball runtime local có SHA-256
`e8643380d2987687282abeb26c9d5c63ba55489b8df6e7cd317033af4cac46e0`.
Lần chạy đầu có thể tải dependency từ npm; tarball cấp cao nhất đã được đóng gói
và kiểm tra checksum, nhưng dependency tree chưa phải integrity lock hoàn chỉnh.

## Nguyên tắc an toàn

- Chỉ gửi tập file nhỏ nhất đủ trả lời câu hỏi; không gửi toàn repo mặc định.
- Không gửi `.env`, khóa riêng, certificate, credential, dữ liệu khách hàng hoặc artifact dữ liệu lớn.
- Kết quả Oracle chỉ là ý kiến tư vấn. Codex phải kiểm tra lại bằng code hiện tại và test trước khi áp dụng.
- Oracle không tự cấp quyền sửa file, chạy lệnh, stage, commit, deploy hoặc gửi thông điệp.
- Prompt, nội dung file, response, log và browser artifact có thể được lưu dưới `~/.oracle/sessions` cho đến khi được dọn có chủ đích.

Đọc [PRIVACY.md](PRIVACY.md) trước khi dùng với code hoặc dữ liệu nhạy cảm.

## Cập nhật upstream

Phiên bản/commit/checksum Oracle nằm trong `mcp/oracle-runtime.mjs` và tarball
`vendor/`. Khi nâng phiên bản, đọc changelog upstream, build từ SHA cụ thể, cập
nhật checksum, chạy lại upstream regression, plugin regression và MCP handshake,
rồi mở task Codex mới để nạp cấu hình.
