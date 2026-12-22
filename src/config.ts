import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.5.0';

export type ProviderType = 'claude-cli' | 'anthropic' | 'openai';

export type ProviderConfig = {
  type: ProviderType;
  baseUrl?: string;
  /** Literal key, or "$ENV_NAME" to read it from the environment. */
  apiKey?: string;
  headers?: Record<string, string>;
};

export type ModelConfig = {
  provider: string;
  model: string;
  /** What this model is good for. Shown in the picker and to models that delegate work. */
  description?: string;
  contextWindow?: number;
  maxTokens?: number;
  effort?: string;
  /** USD per 1M tokens. */
  price?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /** Extra fields merged into the request body. */
  extraBody?: Record<string, unknown>;
};

export type McpServerConfig = {
  type?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
  /** For servers that only accept a pre-registered OAuth client. */
  oauth?: { clientId?: string; clientSecret?: string; callbackPort?: number };
  /** Set by openw on servers that come from a Claude Code plugin. */
  fromPlugin?: boolean;
};

export type Config = {
  defaultModel?: string;
  providers: Record<string, ProviderConfig>;
  models: Record<string, ModelConfig>;
  /** Skill name -> model alias to run it with. */
  skillModels: Record<string, string>;
  mcpServers: Record<string, McpServerConfig>;
  /** Also load MCP servers configured in Claude Code (~/.claude.json). Default true. */
  importClaudeMcp?: boolean;
  /** Also load skills, agents, MCP servers and hooks from enabled Claude Code plugins. Default true. */
  importClaudePlugins?: boolean;
  /** Set to false to load plugins without running their hooks. */
  importClaudeHooks?: boolean;
  /** Plugin agent name -> model alias to run it with. */
  agentModels?: Record<string, string>;
  permissions: { allow: string[] };
  /** Hashes of project .mcp.json files the user agreed to run. */
  trustedMcp: string[];
  claudePath?: string;
  maxSteps?: number;
};

export type ResolvedModel = ModelConfig & {
  alias: string;
  type: ProviderType;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
};

export const home = () => process.env.OPENW_HOME ?? path.join(os.homedir(), '.openw');
export const configPath = () => path.join(home(), 'config.json');

export function readJson(file: string): any {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e: any) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return undefined;
    throw e;
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (e: any) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
}

export function normalize(raw: any = {}): Config {
  return {
    ...raw,
    providers: raw.providers ?? {},
    models: raw.models ?? {},
    skillModels: raw.skillModels ?? {},
    mcpServers: raw.mcpServers ?? {},
    permissions: { allow: raw.permissions?.allow ?? [] },
    trustedMcp: raw.trustedMcp ?? [],
  };
}

/**
 * A project's .openw/config.json may only pick among models the user already
 * configured. Providers, MCP servers and permissions stay user-level so that
 * cloning a repo can never redirect API keys or run commands.
 */
export function loadConfig(cwd: string): Config {
  const config = normalize(readJson(configPath()));
  const project = path.join(cwd, '.openw', 'config.json');
  if (path.resolve(project) !== path.resolve(configPath())) {
    const p = readJson(project);
    if (typeof p?.defaultModel === 'string' && config.models[p.defaultModel]) config.defaultModel = p.defaultModel;
    for (const [skill, alias] of Object.entries(p?.skillModels ?? {})) {
      if (typeof alias === 'string' && config.models[alias]) config.skillModels[skill] = alias;
    }
  }
  return config;
}

/** Read-modify-write of the user config, so project overrides never leak into it. */
export function updateConfig(change: (c: Config) => void): void {
  const config = normalize(readJson(configPath()));
  change(config);
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  const tmp = `${configPath()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, configPath());
}

export function resolveSecret(value: string | undefined, what: string): string | undefined {
  if (!value) return undefined;
  const env = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(value);
  if (!env) return value;
  const found = process.env[env[1]];
  if (!found) throw new Error(`Environment variable ${env[1]} is not set (API key for ${what}).`);
  return found;
}

export function resolveModel(config: Config, alias: string): ResolvedModel {
  const model = config.models[alias];
  if (!model) {
    throw new Error(`No model named "${alias}". Available: ${Object.keys(config.models).join(', ') || '(none)'}`);
  }
  const provider = config.providers[model.provider];
  if (!provider) throw new Error(`Model "${alias}" uses provider "${model.provider}", which is not configured.`);
  if (!['claude-cli', 'anthropic', 'openai'].includes(provider.type)) {
    throw new Error(`Provider "${model.provider}" has an unknown type: ${provider.type}`);
  }
  if (provider.type === 'openai' && !provider.baseUrl) throw new Error(`Provider "${model.provider}" has no baseUrl.`);
  return {
    ...model,
    alias,
    type: provider.type,
    baseUrl: provider.baseUrl?.replace(/\/+$/, ''),
    apiKey: resolveSecret(provider.apiKey, model.provider),
    headers: provider.headers,
  };
}

export function defaultAlias(config: Config): string | undefined {
  if (config.defaultModel && config.models[config.defaultModel]) return config.defaultModel;
  return Object.keys(config.models)[0];
}
