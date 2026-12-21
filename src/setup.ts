import * as p from '@clack/prompts';
import { configPath, normalize, readJson, resolveSecret, updateConfig, type ModelConfig, type ProviderConfig } from './config.js';
import { claudePrices, presets } from './presets.js';
import { listAnthropicModels } from './providers/anthropic.js';
import { findClaude } from './providers/claude-cli.js';
import { listOpenAIModels, type ListedModel } from './providers/openai.js';

class Cancelled extends Error {}
function must<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) throw new Cancelled();
  return value as Exclude<T, symbol>;
}

const aliasError = (v: string | undefined) => (/^[\w.-]+$/.test(v ?? '') ? undefined : 'Chỉ dùng chữ không dấu, số, - _ .');
const num = (v: string | undefined) => (!v || Number(v) >= 0 ? undefined : 'Nhập một số');

export async function addModel(): Promise<boolean> {
  p.intro('openw · thêm model');
  try {
    for (;;) {
      await addOne();
      if (!must(await p.confirm({ message: 'Thêm model nữa không?', initialValue: false }))) break;
    }
    p.outro('Xong. Chạy `openw` để bắt đầu.');
    return true;
  } catch (e) {
    if (!(e instanceof Cancelled)) throw e;
    p.cancel('Đã huỷ.');
    return false;
  }
}

async function addOne(): Promise<void> {
  const config = normalize(readJson(configPath()));
  const presetId = must(
    await p.select({ message: 'Dùng nguồn nào?', maxItems: 14, options: presets.map((x) => ({ value: x.id, label: x.label, hint: x.hint })) }),
  );
  const preset = presets.find((x) => x.id === presetId)!;
  let providerId = preset.id;
  let provider: ProviderConfig = { ...preset.provider };

  if (provider.type === 'claude-cli') {
    if (!findClaude(config.claudePath)) p.log.warn('Chưa thấy lệnh `claude`. Cài Claude Code rồi chạy `claude` để đăng nhập: https://code.claude.com/docs');
  } else if (config.providers[providerId] && providerId !== 'custom') {
    provider = config.providers[providerId];
    p.log.info(`Dùng lại cấu hình ${preset.label} đã có.`);
  } else {
    if (providerId === 'custom') {
      providerId = must(await p.text({ message: 'Đặt tên cho nguồn này', placeholder: 'my-api', validate: (v) => aliasError(v) ?? (config.providers[v!] ? 'Tên đã có' : undefined) }));
      provider.baseUrl = must(
        await p.text({ message: 'Base URL (phần đứng trước /chat/completions)', placeholder: 'https://example.com/v1', validate: (v) => (URL.canParse(v ?? '') ? undefined : 'URL không hợp lệ') }),
      ).replace(/\/+$/, '');
    }
    if (!preset.local) {
      const fromEnv = preset.keyEnv && process.env[preset.keyEnv];
      const useEnv = fromEnv && must(await p.confirm({ message: `Dùng key trong biến môi trường ${preset.keyEnv}?` }));
      if (useEnv) provider.apiKey = `$${preset.keyEnv}`;
      else {
        const key = must(await p.password({ message: `API key${preset.keyUrl ? ` (lấy ở ${preset.keyUrl})` : ''}${providerId === preset.id ? '' : ', bỏ trống nếu không cần'}` }));
        if (key?.trim()) provider.apiKey = key.trim();
      }
    }
  }

  const listed = await fetchModels(provider);
  const other = '\0other';
  let model = other;
  if (listed.length) {
    model = must(
      await p.autocomplete({
        message: 'Model (gõ để tìm)',
        maxItems: 12,
        options: [
          ...listed.map((m) => ({ value: m.id, label: m.id, hint: m.price ? `$${round(m.price.input)}/$${round(m.price.output)} mỗi 1M token` : undefined })),
          { value: other, label: 'Tự nhập tên model' },
        ],
      }),
    );
  }
  if (model === other) model = must(await p.text({ message: 'Tên model', validate: (v) => (v?.trim() ? undefined : 'Cần nhập tên model') })).trim();
  const known = listed.find((m) => m.id === model);

  const alias = must(
    await p.text({
      message: 'Đặt tên ngắn để gọi model này',
      initialValue: model.split('/').at(-1)!.replace(/[^\w.-]/g, '-'),
      validate: (v) => aliasError(v) ?? (config.models[v!] ? 'Tên đã có' : undefined),
    }),
  );
  const description = must(await p.text({ message: 'Dùng tốt cho việc gì? (model khác dựa vào đây để giao việc)', placeholder: 'việc nhỏ: tóm tắt, sửa vặt, viết commit', defaultValue: '' }));

  const entry: ModelConfig = { provider: providerId, model };
  if (description) entry.description = description;
  if (known?.contextWindow) entry.contextWindow = known.contextWindow;
  const listedPrice = known?.price && { input: round(known.price.input), output: round(known.price.output) };
  const price = listedPrice ?? (providerId === 'anthropic' ? claudePrices[model] : undefined);
  if (price) entry.price = price;
  else if (preset.local) entry.price = { input: 0, output: 0 };
  else if (provider.type !== 'claude-cli') {
    const input = must(await p.text({ message: 'Giá đầu vào, USD mỗi 1M token (bỏ trống nếu không cần tính tiền)', defaultValue: '', validate: num }));
    if (input) entry.price = { input: Number(input), output: Number(must(await p.text({ message: 'Giá đầu ra, USD mỗi 1M token', defaultValue: '0', validate: num }))) };
  }

  const makeDefault = !config.defaultModel || must(await p.confirm({ message: 'Đặt làm model mặc định?', initialValue: false }));
  updateConfig((c) => {
    c.providers[providerId] = provider;
    c.models[alias] = entry;
    if (makeDefault) c.defaultModel = alias;
  });
  p.log.success(`Đã lưu "${alias}" vào ${configPath()}`);
}

const round = (n: number) => Number(n.toPrecision(3));

async function fetchModels(provider: ProviderConfig): Promise<ListedModel[]> {
  if (provider.type === 'claude-cli') return ['opus', 'sonnet', 'haiku'].map((id) => ({ id }));
  const s = p.spinner();
  s.start('Đang lấy danh sách model');
  try {
    const key = resolveSecret(provider.apiKey, 'provider');
    const list = provider.type === 'anthropic' ? await listAnthropicModels(key, provider.baseUrl) : await listOpenAIModels(provider.baseUrl!, key);
    s.stop(`Có ${list.length} model`);
    return list;
  } catch (e: any) {
    s.stop(`Không lấy được danh sách: ${e.message}. Bạn vẫn tự nhập được.`);
    return [];
  }
}
