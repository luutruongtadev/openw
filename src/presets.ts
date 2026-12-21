import type { ProviderConfig } from './config.js';

export type Preset = { id: string; label: string; hint?: string; provider: ProviderConfig; keyEnv?: string; keyUrl?: string; local?: boolean };

export const presets: Preset[] = [
  { id: 'claude', label: 'Gói Claude đang đăng ký (Pro/Max)', hint: 'qua Claude Code đã đăng nhập, không cần API key', provider: { type: 'claude-cli' } },
  { id: 'anthropic', label: 'Claude API', provider: { type: 'anthropic' }, keyEnv: 'ANTHROPIC_API_KEY', keyUrl: 'https://platform.claude.com' },
  { id: 'openrouter', label: 'OpenRouter', hint: 'một key dùng hàng trăm model, tự lấy giá', provider: { type: 'openai', baseUrl: 'https://openrouter.ai/api/v1' }, keyEnv: 'OPENROUTER_API_KEY', keyUrl: 'https://openrouter.ai/keys' },
  { id: 'deepseek', label: 'DeepSeek', provider: { type: 'openai', baseUrl: 'https://api.deepseek.com' }, keyEnv: 'DEEPSEEK_API_KEY', keyUrl: 'https://platform.deepseek.com' },
  { id: 'gemini', label: 'Google Gemini', provider: { type: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' }, keyEnv: 'GEMINI_API_KEY', keyUrl: 'https://aistudio.google.com/apikey' },
  { id: 'openai', label: 'OpenAI', provider: { type: 'openai', baseUrl: 'https://api.openai.com/v1' }, keyEnv: 'OPENAI_API_KEY', keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'qwen', label: 'Qwen (Alibaba Cloud)', provider: { type: 'openai', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' }, keyEnv: 'DASHSCOPE_API_KEY' },
  { id: 'zai', label: 'GLM (Z.ai)', provider: { type: 'openai', baseUrl: 'https://api.z.ai/api/paas/v4' }, keyEnv: 'ZAI_API_KEY' },
  { id: 'moonshot', label: 'Kimi (Moonshot)', provider: { type: 'openai', baseUrl: 'https://api.moonshot.ai/v1' }, keyEnv: 'MOONSHOT_API_KEY' },
  { id: 'groq', label: 'Groq', provider: { type: 'openai', baseUrl: 'https://api.groq.com/openai/v1' }, keyEnv: 'GROQ_API_KEY', keyUrl: 'https://console.groq.com/keys' },
  { id: 'mistral', label: 'Mistral', provider: { type: 'openai', baseUrl: 'https://api.mistral.ai/v1' }, keyEnv: 'MISTRAL_API_KEY' },
  { id: 'ollama', label: 'Ollama', hint: 'chạy trên máy, miễn phí', provider: { type: 'openai', baseUrl: 'http://localhost:11434/v1' }, local: true },
  { id: 'lmstudio', label: 'LM Studio', hint: 'chạy trên máy, miễn phí', provider: { type: 'openai', baseUrl: 'http://localhost:1234/v1' }, local: true },
  { id: 'custom', label: 'API khác tương thích OpenAI', hint: 'tự nhập URL', provider: { type: 'openai' } },
];

/** First-party Claude API list prices, USD per 1M tokens. */
export const claudePrices: Record<string, { input: number; output: number; cacheRead?: number }> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
};
