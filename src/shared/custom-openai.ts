// src/shared/custom-openai.ts
// -------------------------------------------------------------------
// Generic OpenAI-compatible Chat Completions client.
//
// This is a provider-neutral sibling of open-router.ts and venice.ts used for
// user-configured "custom" API groups (Settings → Custom API). Each group
// supplies its own base URL + API key, and the wire protocol is the standard
// OpenAI /chat/completions shape, so a single client works for any compatible
// endpoint (local servers, proxies, third-party gateways, ...).
//
// The shared MODEL_CAPABILITIES registry is reused for per-model handling of
// Anthropic-style thinking blocks, the temperature=1 requirement, and the
// max_tokens floor when thinking is active. Unknown custom models fall back to
// conservative defaults via getCapability().
// -------------------------------------------------------------------

import { getCapability } from './model-capabilities';
export type { ModelCapability } from './model-capabilities';
import { buildMultimodalUserContent } from './attachments';
import type { InferenceAttachment } from './attachments';

// ─── Public Types ──────────────────────────────────────

export interface CustomOpenAIRequest {
  systemPrompt: string;
  userPrompt: string;
  model: string;
  apiKey: string;
  /** Required: OpenAI-compatible base URL (the part before /chat/completions). */
  baseUrl: string;
  /** Optional display name for this provider, used in logs and error messages. */
  providerName?: string;
  temperature?: number;
  temperature_claude?: number;
  maxTokens?: number;
  topP?: number;
  /** Enable deep thinking / extended reasoning when the model supports it */
  deepThinking?: boolean;
  /** Budget tokens for Anthropic-style thinking (default 10 000) */
  thinkingBudget?: number;
  /** Enable web search (only honoured when the model/provider exposes it) */
  webSearch?: boolean;
  /** Binary attachments (images / PDFs) embedded as a multimodal Data-URI payload. */
  attachments?: InferenceAttachment[];
}

export interface CustomOpenAIResult {
  /** Final visible assistant reply */
  text: string;
  /** Internal reasoning trace, if the model returned one */
  reasoning?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  /** Raw finish_reason reported by the provider */
  finishReason?: string;
  /** True when the response was cut off before completion (finish_reason === 'length') */
  truncated?: boolean;
}

// ─── Internal Response Shape ────────────────────────────────────

interface ContentBlock {
  type: 'text' | 'thinking' | 'redacted_thinking';
  text?: string;
  thinking?: string;
}

interface CustomChoice {
  message: {
    role: string;
    content: string | ContentBlock[];
    reasoning?: string;
    reasoning_content?: string;
  };
  finish_reason: string;
}

interface CustomResponse {
  id: string;
  choices: CustomChoice[];
  usage?: CustomOpenAIResult['usage'];
}

// ─── Helpers ──────────────────────────────────────────────

function extractContent(choice: CustomChoice): Pick<CustomOpenAIResult, 'text' | 'reasoning'> {
  const { message } = choice;
  if (Array.isArray(message.content)) {
    const blocks = message.content as ContentBlock[];
    const text = blocks
      .filter(b => b.type === 'text' && b.text)
      .map(b => b.text!)
      .join('\n')
      .trim();
    const reasoning =
      blocks
        .filter(b => b.type === 'thinking' && b.thinking)
        .map(b => b.thinking!)
        .join('\n')
        .trim() || undefined;
    return { text, reasoning };
  }
  return {
    text: (message.content as string) ?? '',
    // Accept reasoning under either `reasoning` (OpenAI-compat) or
    // `reasoning_content` (DeepSeek-style).
    reasoning:
      (message.reasoning?.trim() || message.reasoning_content?.trim()) || undefined,
  };
}

// ─── Main Export ────────────────────────────────────────────

/**
 * Call a custom OpenAI-compatible Chat Completions API.
 *
 * The signature and return type deliberately mirror callOpenRouter() / callVenice()
 * so the main-process IPC layer can dispatch to it with minimal glue code.
 */
export async function callCustomOpenAI(params: CustomOpenAIRequest, signal?: AbortSignal): Promise<CustomOpenAIResult> {
  const {
    systemPrompt,
    userPrompt,
    model,
    apiKey,
    baseUrl,
    providerName,
    temperature = 0.7,
    temperature_claude = 1,
    maxTokens = 32_768,
    topP = 1.0,
    deepThinking = false,
    thinkingBudget = 10_000,
  } = params;

  const label = providerName && providerName.trim() ? providerName.trim() : 'Custom API';

  if (!baseUrl) throw new Error(`${label} base URL is required. Please set it in Settings.`);
  if (!apiKey) throw new Error(`${label} API key is required. Please set it in Settings.`);
  if (!model) throw new Error('Model name is required');

  const cap = getCapability(model);
  const thinkingActive = deepThinking && (cap.anthropicThinking || cap.nativeReasoning);

  const effectiveTemp = thinkingActive && cap.requiresTempOne ? temperature_claude : temperature;
  const effectiveMaxTokens = thinkingActive
    ? Math.max(maxTokens, (cap.thinkingMinTokens ?? 16_000) + thinkingBudget)
    : maxTokens;

  const body: Record<string, unknown> = {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: buildMultimodalUserContent(userPrompt, params.attachments) },
    ],
    temperature: effectiveTemp,
    max_tokens: effectiveMaxTokens,
    top_p: topP,
    stream: false,
  };

  // Anthropic-style thinking block for Claude-family models routed via a gateway.
  if (thinkingActive && cap.anthropicThinking) {
    body['thinking'] = { type: 'enabled', budget_tokens: thinkingBudget };
  }

  const timeoutSignal = AbortSignal.timeout(600_000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let dispatcher: unknown;
  try {
    const undici = await import('undici');
    dispatcher = new undici.Agent({
      headersTimeout: 620_000,
      bodyTimeout: 620_000,
      keepAliveTimeout: 620_000,
      keepAliveMaxTimeout: 620_000,
      connectTimeout: 30_000,
    });
  } catch {
    dispatcher = undefined;
  }

  const url = baseUrl.replace(/\/+$/, '') + '/chat/completions';

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: combinedSignal,
    // @ts-expect-error - `dispatcher` is a Node/undici-specific fetch option not in the DOM lib types
    ...(dispatcher ? { dispatcher } : {}),
  });

  if (!response.ok) {
    let detail = '';
    try {
      const err = await response.json();
      detail = err?.error?.message || err?.message || JSON.stringify(err);
    } catch {
      detail = await response.text();
    }
    throw new Error(`${label} API error (${response.status}): ${detail}`);
  }

  const data = (await response.json()) as CustomResponse;
  console.log(`[${label}] Raw API response:`, JSON.stringify(data, null, 2));

  if (!data.choices?.length) throw new Error(`No choices returned from ${label}`);

  const choice = data.choices[0];
  const finishReason = choice.finish_reason;
  const extracted = extractContent(choice);

  const truncated = finishReason === 'length';

  if (finishReason === 'content_filter') {
    console.warn(`[${label}] Response stopped by content filter.`);
  }
  if (truncated) {
    console.warn(
      `[${label}] Response was TRUNCATED (finish_reason=length). ` +
      `Completion tokens: ${data.usage?.completion_tokens ?? 'unknown'}. ` +
      `Consider increasing max_tokens or reducing prompt/output size.`
    );
  }

  if (!extracted.text) {
    if (truncated) {
      throw new Error(
        `${label} response was truncated (hit max_tokens) before any visible content was produced. Try increasing max_tokens or shortening the prompt.`
      );
    }
    throw new Error(`Empty content in ${label} response`);
  }

  return {
    text: extracted.text,
    reasoning: extracted.reasoning,
    usage: data.usage,
    finishReason,
    truncated,
  };
}
