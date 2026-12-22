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

const aliasError = (v: string | undefined) => (/^[\w.-]+$/.test(v ?? '') ? undefined : 'Use letters, digits, - _ . only');
const num = (v: string | undefined) => (!v || Number(v) >= 0 ? undefined : 'Enter a number');

export async function addModel(): Promise<boolean> {
  p.intro('openw · add a model');
  try {
    for (;;) {
      await addOne();
      if (!must(await p.confirm({ message: 'Add another model?', initialValue: false }))) break;
    }
    p.outro('All set. Run `openw` to start.');
    return true;
  } catch (e) {
    if (!(e instanceof Cancelled)) throw e;
    p.cancel('Cancelled.');
    return false;
  }
}

async function addOne(): Promise<void> {
  const config = normalize(readJson(configPath()));
  const presetId = must(
    await p.select({ message: 'Where does the model come from?', maxItems: 14, options: presets.map((x) => ({ value: x.id, label: x.label, hint: x.hint })) }),
  );
  const preset = presets.find((x) => x.id === presetId)!;
  let providerId = preset.id;
  let provider: ProviderConfig = { ...preset.provider };

  if (provider.type === 'claude-cli') {
    if (!findClaude(config.claudePath)) p.log.warn('The `claude` command was not found. Install Claude Code, then run `claude` to sign in: https://code.claude.com/docs');
  } else if (config.providers[providerId] && providerId !== 'custom') {
    provider = config.providers[providerId];
    p.log.info(`Reusing your saved ${preset.label} settings.`);
  } else {
    if (providerId === 'custom') {
      providerId = must(await p.text({ message: 'Name this provider', placeholder: 'my-api', validate: (v) => aliasError(v) ?? (config.providers[v!] ? 'That name is taken' : undefined) }));
      provider.baseUrl = must(
        await p.text({ message: 'Base URL (the part before /chat/completions)', placeholder: 'https://example.com/v1', validate: (v) => (URL.canParse(v ?? '') ? undefined : 'Not a valid URL') }),
      ).replace(/\/+$/, '');
    }
    if (!preset.local) {
      const fromEnv = preset.keyEnv && process.env[preset.keyEnv];
      const useEnv = fromEnv && must(await p.confirm({ message: `Use the key in ${preset.keyEnv}?` }));
      if (useEnv) provider.apiKey = `$${preset.keyEnv}`;
      else {
        const key = must(await p.password({ message: `API key${preset.keyUrl ? ` (get one at ${preset.keyUrl})` : ''}${providerId === preset.id ? '' : ' (leave empty if not needed)'}` }));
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
        message: 'Model (type to search)',
        maxItems: 12,
        options: [
          ...listed.map((m) => ({ value: m.id, label: m.id, hint: m.price ? `$${round(m.price.input)}/$${round(m.price.output)} per 1M tokens` : undefined })),
          { value: other, label: 'Type a model name' },
        ],
      }),
    );
  }
  if (model === other) model = must(await p.text({ message: 'Model name', validate: (v) => (v?.trim() ? undefined : 'A model name is required') })).trim();
  const known = listed.find((m) => m.id === model);

  const alias = must(
    await p.text({
      message: 'Short name for this model',
      initialValue: model.split('/').at(-1)!.replace(/[^\w.-]/g, '-'),
      validate: (v) => aliasError(v) ?? (config.models[v!] ? 'That name is taken' : undefined),
    }),
  );
  const description = must(await p.text({ message: 'What is it good at? (other models use this to delegate)', placeholder: 'small tasks: summaries, quick fixes, commit messages', defaultValue: '' }));

  const entry: ModelConfig = { provider: providerId, model };
  if (description) entry.description = description;
  if (known?.contextWindow) entry.contextWindow = known.contextWindow;
  const listedPrice = known?.price && { input: round(known.price.input), output: round(known.price.output) };
  const price = listedPrice ?? (providerId === 'anthropic' ? claudePrices[model] : undefined);
  if (price) entry.price = price;
  else if (preset.local) entry.price = { input: 0, output: 0 };
  else if (provider.type !== 'claude-cli') {
    const input = must(await p.text({ message: 'Input price, USD per 1M tokens (leave empty to skip cost tracking)', defaultValue: '', validate: num }));
    if (input) entry.price = { input: Number(input), output: Number(must(await p.text({ message: 'Output price, USD per 1M tokens', defaultValue: '0', validate: num }))) };
  }

  const makeDefault = !config.defaultModel || must(await p.confirm({ message: 'Make it the default model?', initialValue: false }));
  updateConfig((c) => {
    c.providers[providerId] = provider;
    c.models[alias] = entry;
    if (makeDefault) c.defaultModel = alias;
  });
  p.log.success(`Saved "${alias}" to ${configPath()}`);
}

const round = (n: number) => Number(n.toPrecision(3));

async function fetchModels(provider: ProviderConfig): Promise<ListedModel[]> {
  if (provider.type === 'claude-cli') return ['opus', 'sonnet', 'haiku'].map((id) => ({ id }));
  const s = p.spinner();
  s.start('Fetching models');
  try {
    const key = resolveSecret(provider.apiKey, 'provider');
    const list = provider.type === 'anthropic' ? await listAnthropicModels(key, provider.baseUrl) : await listOpenAIModels(provider.baseUrl!, key);
    s.stop(`${list.length} models found`);
    return list;
  } catch (e: any) {
    s.stop(`Could not list models: ${e.message}. You can still type a name.`);
    return [];
  }
}
