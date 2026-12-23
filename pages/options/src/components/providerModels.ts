/**
 * The model list of a provider, as its own model endpoint reports it.
 *
 * A provider is asked for its models the way its chat client is addressed: `{baseUrl}/models` with the key in
 * a header, except for the providers whose API differs (Anthropic, Gemini, Ollama). The list is only read:
 * nothing is written to storage here, and the key never leaves the request headers.
 */
import { ProviderTypeEnum } from '@extension/storage';
import { t } from '@extension/i18n';

/** How long one model list request may take before it is given up */
export const MODEL_LIST_TIMEOUT_MS = 12_000;
/** Upper bound on the ids kept from one response */
export const MODEL_LIST_MAX = 2000;
/** Longest id kept, as the settings store takes names of this length at most */
const MODEL_ID_MAX_LENGTH = 120;

export type ModelListErrorCode =
  | 'unsupported'
  | 'noBaseUrl'
  | 'noApiKey'
  | 'timeout'
  | 'network'
  | 'http'
  | 'notJson'
  | 'noList'
  | 'empty';

/** A model list could not be fetched. `detail` is short text for the user and never holds the key. */
export class ModelListError extends Error {
  readonly code: ModelListErrorCode;
  readonly detail: string;
  readonly status?: number;

  constructor(code: ModelListErrorCode, detail = '', status?: number) {
    super(`${code}${detail ? `: ${detail}` : ''}`);
    this.name = 'ModelListError';
    this.code = code;
    this.detail = detail;
    this.status = status;
  }
}

export interface ModelListRequest {
  type?: ProviderTypeEnum;
  baseUrl?: string;
  apiKey?: string;
}

/** Where a provider serves its models when the saved configuration names no base URL */
const DEFAULT_BASE_URLS: Partial<Record<ProviderTypeEnum, string>> = {
  [ProviderTypeEnum.OpenAI]: 'https://api.openai.com/v1',
  [ProviderTypeEnum.Anthropic]: 'https://api.anthropic.com/v1',
  [ProviderTypeEnum.DeepSeek]: 'https://api.deepseek.com/v1',
  [ProviderTypeEnum.Gemini]: 'https://generativelanguage.googleapis.com/v1beta',
  [ProviderTypeEnum.Grok]: 'https://api.x.ai/v1',
  [ProviderTypeEnum.Ollama]: 'http://localhost:11434',
  [ProviderTypeEnum.OpenRouter]: 'https://openrouter.ai/api/v1',
  [ProviderTypeEnum.Groq]: 'https://api.groq.com/openai/v1',
  [ProviderTypeEnum.Cerebras]: 'https://api.cerebras.ai/v1',
  [ProviderTypeEnum.Llama]: 'https://api.llama.com/v1',
};

/** Providers whose model list is public or local, so it is fetched without a key */
const KEYLESS_TYPES = new Set<ProviderTypeEnum>([
  ProviderTypeEnum.Ollama,
  ProviderTypeEnum.OpenRouter,
  ProviderTypeEnum.CustomOpenAI,
]);

/** Azure names deployments, not models: its deployments are typed, not fetched */
export function canFetchModelList(type?: ProviderTypeEnum): boolean {
  return type !== ProviderTypeEnum.AzureOpenAI;
}

/** The base URL a provider's models are read from: the one in the form, or the provider's own default */
export function modelListBaseUrl(type?: ProviderTypeEnum, baseUrl?: string): string {
  return (baseUrl?.trim() || (type ? DEFAULT_BASE_URLS[type] : '') || '').replace(/\/+$/, '');
}

/** Whether a provider as it stands in the form can be asked for its models without further input */
export function canAutoFetchModelList(config: ModelListRequest): boolean {
  if (!canFetchModelList(config.type)) return false;
  if (!modelListBaseUrl(config.type, config.baseUrl)) return false;
  return Boolean(config.apiKey?.trim()) || (config.type ? KEYLESS_TYPES.has(config.type) : false);
}

/** The model list URL of a provider; Ollama serves `/api/tags` unless it is addressed through its `/v1` API */
export function modelListUrl(type?: ProviderTypeEnum, baseUrl?: string): string {
  const base = modelListBaseUrl(type, baseUrl);
  if (!base) throw new ModelListError('noBaseUrl');
  if (type === ProviderTypeEnum.Ollama && !/\/v\d+$/.test(base)) return `${base}/api/tags`;
  return `${base}/models`;
}

/** The headers of a model list request; the key goes into the header the provider reads it from */
export function modelListHeaders(type?: ProviderTypeEnum, apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const key = apiKey?.trim();
  if (!key) return headers;
  if (type === ProviderTypeEnum.Anthropic) {
    return {
      ...headers,
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    };
  }
  if (type === ProviderTypeEnum.Gemini) return { ...headers, 'x-goog-api-key': key };
  return { ...headers, Authorization: `Bearer ${key}` };
}

function idOf(entry: unknown): string {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return '';
  const record = entry as Record<string, unknown>;
  const id = record.id ?? record.name ?? record.model;
  return typeof id === 'string' ? id : '';
}

/**
 * The model ids of a model list response: OpenAI's `{data:[{id}]}`, Ollama's `{models:[{name}]}` or
 * Gemini's `{models:[{name:'models/…'}]}`. Ids are trimmed, de-duplicated, sorted and capped.
 */
export function parseModelList(body: unknown): string[] {
  const root = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const items = Array.isArray(root.data) ? root.data : Array.isArray(root.models) ? root.models : null;
  if (!items) throw new ModelListError('noList');

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    // Gemini answers with its own path, e.g. "models/gemini-3.8-flash"; the chat client takes the bare name
    const id = idOf(item)
      .trim()
      .replace(/^models\//, '');
    if (!id || id.length > MODEL_ID_MAX_LENGTH || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (!ids.length) throw new ModelListError('empty');
  return ids.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())).slice(0, MODEL_LIST_MAX);
}

/** Text of a failed response, short enough for a status line */
async function errorText(response: Response): Promise<string> {
  try {
    const body = (await response.text()).trim();
    if (!body) return '';
    try {
      const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
      const message = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message || parsed.message;
      if (message) return String(message).slice(0, 120);
    } catch {
      // not JSON: the raw text below is the best there is
    }
    return body.slice(0, 120);
  } catch {
    return '';
  }
}

/** An error text with the key taken out, so a failure can be shown without leaking it */
function scrub(text: string, key: string): string {
  const clean = key ? text.split(key).join('***') : text;
  return clean.replace(/\s+/g, ' ').trim().slice(0, 120);
}

/** The models a provider offers right now, sorted and de-duplicated. Throws a {@link ModelListError}. */
export async function fetchProviderModels(request: ModelListRequest): Promise<string[]> {
  const { type } = request;
  if (!canFetchModelList(type)) throw new ModelListError('unsupported');

  const url = modelListUrl(type, request.baseUrl);
  const key = request.apiKey?.trim() ?? '';
  if (!key && !(type ? KEYLESS_TYPES.has(type) : false)) throw new ModelListError('noApiKey');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_LIST_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: modelListHeaders(type, request.apiKey),
        signal: controller.signal,
        cache: 'no-store',
      });
    } catch (error) {
      throw controller.signal.aborted
        ? new ModelListError('timeout')
        : new ModelListError('network', scrub(error instanceof Error ? error.message : String(error), key));
    }
    if (!response.ok) {
      throw new ModelListError('http', scrub(await errorText(response), key), response.status);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ModelListError('notJson');
    }
    return parseModelList(body);
  } finally {
    clearTimeout(timer);
  }
}

/** What to show for a failed fetch: one short line, in the language of the options page */
export function modelListErrorMessage(error: unknown, providerLabel: string): string {
  if (!(error instanceof ModelListError)) {
    const detail = error instanceof Error ? error.message : String(error);
    return t('options_models_fetch_err', [detail.slice(0, 120)]);
  }
  const detail = (() => {
    switch (error.code) {
      case 'unsupported':
        return t('options_models_fetch_detail_unsupported', [providerLabel]);
      case 'noBaseUrl':
        return t('options_models_fetch_detail_noBaseUrl', [providerLabel]);
      case 'noApiKey':
        return t('options_models_fetch_detail_noApiKey', [providerLabel]);
      case 'timeout':
        return t('options_models_fetch_detail_timeout');
      case 'http': {
        const status = t('options_models_fetch_detail_http', [String(error.status ?? '')]);
        return error.detail ? `${status} — ${error.detail}` : status;
      }
      case 'notJson':
        return t('options_models_fetch_detail_notJson');
      case 'noList':
        return t('options_models_fetch_detail_noList');
      case 'empty':
        return t('options_models_fetch_detail_empty');
      default:
        return t('options_models_fetch_detail_network', [error.detail]);
    }
  })();
  return t('options_models_fetch_err', [detail]);
}
