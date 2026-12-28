import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';

export const PROVIDERS = ['deepseek', 'anthropic', 'openai'] as const;
export type Provider = (typeof PROVIDERS)[number];

const DEFAULTS: Record<Provider, { key: string; model: string }> = {
  deepseek: { key: 'DEEPSEEK_API_KEY', model: 'deepseek-chat' },
  anthropic: { key: 'ANTHROPIC_API_KEY', model: 'claude-sonnet-5-5' },
  openai: { key: 'OPENAI_API_KEY', model: 'gpt-5-mini' },
};

export class ModelConfigError extends Error {}

/**
 * The model that drives the agent, from CHARTER_MODEL_PROVIDER (deepseek by default) and
 * CHARTER_MODEL. DeepSeek goes through the AI SDK's OpenAI-compatible provider.
 */
export function modelFromEnv(env: NodeJS.ProcessEnv = process.env): { model: LanguageModel; label: string } {
  const provider = (env.CHARTER_MODEL_PROVIDER ?? 'deepseek').toLowerCase() as Provider;
  if (!PROVIDERS.includes(provider)) throw new ModelConfigError(`CHARTER_MODEL_PROVIDER must be one of ${PROVIDERS.join(', ')}`);
  const { key, model: fallback } = DEFAULTS[provider];
  const apiKey = env[key];
  if (!apiKey) throw new ModelConfigError(`set ${key} for the ${provider} model (or choose another with CHARTER_MODEL_PROVIDER)`);
  const id = env.CHARTER_MODEL || fallback;
  const label = `${provider}/${id}`;
  switch (provider) {
    case 'deepseek':
      return { model: createOpenAICompatible({ name: 'deepseek', baseURL: env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1', apiKey })(id), label };
    case 'anthropic':
      return { model: createAnthropic({ apiKey })(id), label };
    case 'openai':
      return { model: createOpenAI({ apiKey })(id), label };
  }
}
