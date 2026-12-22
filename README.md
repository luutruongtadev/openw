# openw

Trợ lý code trong terminal, **bạn chọn model cho từng việc**: model rẻ cho việc nhỏ, model mạnh cho việc khó. Mọi model dùng chung một bộ skill, tool và MCP.

| Nguồn | `type` | Cách trả tiền |
|---|---|---|
| Gói Claude đang đăng ký (Pro/Max) | `claude-cli` | Hạn mức của gói, chạy qua Claude Code đã đăng nhập |
| Claude API | `anthropic` | Theo token |
| DeepSeek, Gemini, OpenAI, OpenRouter, Qwen, GLM, Kimi, Groq, Mistral... | `openai` | Theo token |
| Ollama, LM Studio (chạy trên máy) | `openai` | Miễn phí |

## Cài đặt

macOS, Linux, hoặc Windows qua WSL:

```bash
curl -fsSL https://raw.githubusercontent.com/luutruongtadev/openw/HEAD/install.sh | bash
openw          # lần đầu sẽ hỏi để thêm model
```

Không cần `sudo` hay cài sẵn Node.js: máy chưa có Node 22 trở lên thì trình cài đặt tải một bản riêng cho openw. App nằm ở `~/.local/share/openw`, lệnh ở `~/.local/bin/openw`.

- Cập nhật: `openw update`
- Gỡ: xoá `~/.local/share/openw` và `~/.local/bin/openw`. Cấu hình và API key nằm riêng ở `~/.openw`.

Muốn dùng gói Claude: cài [Claude Code](https://code.claude.com/docs), chạy `claude` để đăng nhập, rồi chọn "Claude subscription" trong `openw add`.

## Dùng

```bash
openw                         # mở giao diện
openw -m opus "sửa lỗi này"   # mở với model chỉ định
openw -c                      # tiếp tục phiên gần nhất của thư mục
git diff --staged | openw -p -m re "viết commit message"   # chạy một lần, dùng trong script
openw add | models | default <tên> | remove <tên>
```

Trong giao diện:

| Gõ | Tác dụng |
|---|---|
| `/model` | Chọn model và đặt làm mặc định; `/model re` để đổi nhanh trong phiên |
| `@re tóm tắt file này` | Chỉ câu này dùng model `re`, vẫn chung hội thoại |
| `/<tên-skill>` | Chạy skill |
| `/cost` | Token và chi phí theo từng model |
| `/compact`, `/clear`, `/skills`, `/mcp`, `/agents`, `/hooks`, `/help` | |
| `shift+tab` | `ASK` (hỏi quyền) → `AUTO-EDIT` (tự nhận sửa file) → `PLAN` (chỉ đọc) |
| `esc` | Dừng |
| `alt+enter`, `ctrl+j`, hoặc `\` rồi `enter` | Xuống dòng |

Đổi model giữa chừng không mất ngữ cảnh. Model cũng có thể tự giao việc cho model khác qua tool `Agent`: giao xuống model rẻ hơn thì tự do, giao lên model đắt hơn (hoặc chưa rõ giá) thì phải hỏi bạn.

## Cấu hình: `~/.openw/config.json`

`openw add` tự ghi file này. Ví dụ đầy đủ:

```json
{
  "defaultModel": "re",
  "providers": {
    "claude": { "type": "claude-cli" },
    "anthropic": { "type": "anthropic", "apiKey": "$ANTHROPIC_API_KEY" },
    "openrouter": { "type": "openai", "baseUrl": "https://openrouter.ai/api/v1", "apiKey": "$OPENROUTER_API_KEY" },
    "ollama": { "type": "openai", "baseUrl": "http://localhost:11434/v1" }
  },
  "models": {
    "re": {
      "provider": "openrouter",
      "model": "<tên model trên OpenRouter>",
      "description": "việc nhỏ: tóm tắt, sửa vặt, viết commit",
      "contextWindow": 128000,
      "price": { "input": 0.1, "output": 0.4 }
    },
    "opus": { "provider": "claude", "model": "opus", "description": "việc khó, thiết kế, debug sâu" }
  },
  "skillModels": { "viet-commit": "re", "review": "opus" },
  "permissions": { "allow": ["Bash(npm test:*)", "Bash(git status)", "mcp__github__*"] },
  "mcpServers": {
    "github": { "type": "http", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" } }
  }
}
```

- `apiKey`: ghi thẳng key, hoặc `"$TEN_BIEN"` để đọc từ biến môi trường. Với `anthropic`, bỏ trống thì SDK tự tìm: `ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart`
- `skillModels`: skill nào luôn chạy bằng model nào khi bạn gõ `/<tên-skill>`.
- Mỗi model còn nhận `maxTokens`, `effort`, `extraBody` (trường thêm vào request).
- `contextWindow` mặc định 128000. Hội thoại tự được tóm tắt khi đầy 80%.
- Dự án có thể có `.openw/config.json`, nhưng chỉ đặt được `defaultModel` và `skillModels`.

### Skill, MCP và hướng dẫn dùng chung với Claude Code

- **Skill**: `.openw/skills`, `.claude/skills`, `~/.openw/skills`, `~/.claude/skills`, và các plugin Claude Code đang bật (tắt bằng `"importClaudePlugins": false`). Skill trong plugin tên là `/plugin:skill`, gõ tắt `/skill` nếu không trùng.
- **MCP**: plugin Claude Code đang bật và `~/.claude.json` (tắt bằng `"importClaudeMcp": false`), `~/.openw/config.json`, và `.mcp.json` của dự án sau khi bạn duyệt.
  - Server cần đăng nhập: `openw login` để chọn từ danh sách, hoặc `openw login canva`. Bỏ đăng nhập: `openw logout canva`. Token lưu ở `~/.openw/mcp-auth.json`.
  - Khi có quá nhiều tool MCP, openw chỉ gửi tên tool; model tra chi tiết lúc cần (`McpSearch`, `McpCall`) để đỡ tốn token.
  - Tắt một server của plugin: `"mcpServers": { "small-business:slack": { "disabled": true } }`.
- **Agent trong plugin**: model tự giao việc khi hợp, hoặc bạn nhắc tên agent. Agent chạy bằng model đang dùng; muốn gán model riêng thì thêm `"agentModels": { "plugin:agent": "re" }`.
- **Hook trong plugin**: tự chạy như trong Claude Code, tức là chạy lệnh trên máy bạn mà không hỏi. Xem bằng `/hooks`, tắt hết bằng `"importClaudeHooks": false`.
- **Hướng dẫn**: `CLAUDE.md`, `AGENTS.md`, `~/.claude/CLAUDE.md`.

## Hoạt động thế nào

- `anthropic` và `openai`: openw tự chạy vòng lặp gọi model và tool.
- `claude-cli`: openw chạy lệnh `claude -p` chính thức, tắt tool gốc và đưa tool của openw vào qua một MCP server nội bộ (chỉ nghe ở 127.0.0.1, có token). openw không đọc hay lưu thông tin đăng nhập Claude, và bỏ `ANTHROPIC_API_KEY` khi gọi để không bị tính tiền API.

## Giới hạn hiện tại

- Chưa đọc được ảnh và PDF.
- Một số dịch vụ MCP chỉ cho ứng dụng họ đã duyệt đăng nhập, nên `openw login` có thể bị từ chối.
- Hook trong plugin: chỉ chạy loại `command`, cho các sự kiện `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SubagentStart`, `SubagentStop`, `Stop`, `PreCompact`. Hook khác bị bỏ qua và openw báo lúc mở.
- Trên Windows, tool `Bash` dùng Git Bash nếu có, không thì PowerShell. Phần Windows chưa được kiểm thử, nên dùng WSL.

## Phát triển

Cần Node.js 22 trở lên.

```bash
git clone https://github.com/luutruongtadev/openw && cd openw
npm install
npm test
```
