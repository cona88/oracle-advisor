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

1. MCP chính chủ từ [`steipete/oracle`](https://github.com/steipete/oracle), được pin ở npm `0.16.1`;
2. MCP local `oracle-followup`, bổ sung phần continuation mà Oracle MCP `0.16.1` chưa expose;
3. skill `oracle-advisor`, quy định lúc nào nên tham vấn, cách giới hạn file, mẫu verdict, và cách Codex kiểm chứng lại lời khuyên.

Plugin không fork hoặc nhúng source Oracle. MCP được chạy bằng `npx`, cần Node.js 24 trở lên.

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

Lần chạy đầu có thể tải và thực thi `@steipete/oracle@0.16.1` từ npm. Pin này cố định package Oracle cấp cao nhất nhưng không phải integrity lock cho toàn bộ dependency tree.

## Nguyên tắc an toàn

- Chỉ gửi tập file nhỏ nhất đủ trả lời câu hỏi; không gửi toàn repo mặc định.
- Không gửi `.env`, khóa riêng, certificate, credential, dữ liệu khách hàng hoặc artifact dữ liệu lớn.
- Kết quả Oracle chỉ là ý kiến tư vấn. Codex phải kiểm tra lại bằng code hiện tại và test trước khi áp dụng.
- Oracle không tự cấp quyền sửa file, chạy lệnh, stage, commit, deploy hoặc gửi thông điệp.
- Prompt, nội dung file, response, log và browser artifact có thể được lưu dưới `~/.oracle/sessions` cho đến khi được dọn có chủ đích.

Đọc [PRIVACY.md](PRIVACY.md) trước khi dùng với code hoặc dữ liệu nhạy cảm.

## Cập nhật upstream

Phiên bản Oracle nằm trong `.mcp.json`. Khi nâng phiên bản, cập nhật pin, đọc changelog upstream, chạy lại kiểm định plugin và handshake MCP, rồi mở task Codex mới để nạp cấu hình.
