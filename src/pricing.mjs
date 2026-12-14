// Model pricing & Subscription Quota estimation engine
// Prices are in USD per 1M tokens (API-equivalent value for subscription ROI & quota weighting)

import { findModelOverride, loadOverrides, resolveUnknownModel } from './model-registry.mjs';

export const PRICING_VERSION = 23;

// Gemini 4 Frontier (Carbon & Argon) Official Rates:
// Thinking effort (low / medium / high / xhigh) uses the exact same unit price!
// Output price includes thinking tokens.
// Implicit caching (prompt >= 4096) provides a 95% discount (5% of input price), cacheWrite is $0.
// Gemini 4 Neon Official Rates: $3.00 Input / $15.00 Output / $0.15 Cache read (flat, 95% implicit caching).
// Gemini 4 Hydrogen Official Rates: $1.50 Input / $7.50 Output / $0.075 Cache read (flat, implicit caching).
export const ARGON_STANDARD_START_MS = Date.parse('2026-12-01T00:00:00Z');
export const FLASH_STANDARD_START_MS = Date.parse('2027-01-01T00:00:00Z');
// OpenAI ChatGPT Business fast mode (service_tier: fast / priority) promotional schedule:
// Billed at standard (1x) rate through 2026-12-31 23:59:59 UTC; standard 2x fast rate resumes from 2027-01-01 00:00:00 UTC
export const GPT_BUSINESS_FAST_STANDARD_START_MS = Date.parse('2027-01-01T00:00:00Z');
// GPT-6.2 Ultrafast switches from 3x to 6x at midnight Pacific time.
export const GPT_ULTRAFAST_STANDARD_START_MS = Date.parse('2027-03-01T00:00:00-08:00');

export const GEMINI_ARGON_RATES = {
  intro: {
    tier: 'intro',
    label: '介绍期（至 2026-11-30）',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.10 // 95% 折扣 ($2.00 * 0.05)
  },
  standard: {
    tier: 'standard',
    label: '标准价（2026-12-01 起）',
    inputPer1M: 4.0,
    outputPer1M: 20.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.20 // 95% 折扣 ($4.00 * 0.05)
  }
};

export const GEMINI_FLASH_RATES = {
  intro: {
    tier: 'intro',
    label: '介绍期（至 2026-12-31）',
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.075 // 90% 折扣 ($0.75 * 0.10)
  },
  standard: {
    tier: 'standard',
    label: '标准价（2027-01-01 起）',
    inputPer1M: 1.5,
    outputPer1M: 7.5,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.15 // 90% 折扣 ($1.50 * 0.10)
  }
};

export const MODEL_PRICING = {
  // Claude 5.5 family (Official Anthropic latest pricing)
  // Claude Opus 5.5: $4.00 Input / $20.00 Output per 1M (Cache write: $5.00, Cache hit: $0.20)
  // Claude Sonnet 5.5: $2.00 Input / $10.00 Output per 1M (Cache write: $2.50, Cache hit: $0.10)
  // Claude Haiku 5.5: $0.10 Input / $0.50 Output per 1M (Cache write: $0.125, Cache hit: $0.01)
  // Thinking effort levels (High / Medium / Low) use the EXACT SAME unit price and quota weight.
  // Differences in cost come purely from actual thinking tokens generated.

  // Claude Opus 5.5 family
  'claude-opus-5-5-high': {
    label: 'Claude Opus 5.5 (High)',
    family: 'Claude Opus',
    provider: 'Anthropic',
    inputPer1M: 4.0,
    outputPer1M: 20.0,
    cacheWritePer1M: 5.0,
    cacheReadPer1M: 0.20,
    quotaWeight: 2.0
  },
  'claude-opus-5-5-medium': {
    label: 'Claude Opus 5.5 (Medium)',
    family: 'Claude Opus',
    provider: 'Anthropic',
    inputPer1M: 4.0,
    outputPer1M: 20.0,
    cacheWritePer1M: 5.0,
    cacheReadPer1M: 0.20,
    quotaWeight: 2.0
  },
  'claude-opus-5-5-low': {
    label: 'Claude Opus 5.5 (Low)',
    family: 'Claude Opus',
    provider: 'Anthropic',
    inputPer1M: 4.0,
    outputPer1M: 20.0,
    cacheWritePer1M: 5.0,
    cacheReadPer1M: 0.20,
    quotaWeight: 2.0
  },
  'claude-opus-5-5': {
    label: 'Claude Opus 5.5',
    family: 'Claude Opus',
    provider: 'Anthropic',
    inputPer1M: 4.0,
    outputPer1M: 20.0,
    cacheWritePer1M: 5.0,
    cacheReadPer1M: 0.20,
    quotaWeight: 2.0
  },

  // Claude Sonnet 5.5 family
  'claude-sonnet-5-5-high': {
    label: 'Claude Sonnet 5.5 (High)',
    family: 'Claude Sonnet',
    provider: 'Anthropic',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 2.50,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },
  'claude-sonnet-5-5-medium': {
    label: 'Claude Sonnet 5.5 (Medium)',
    family: 'Claude Sonnet',
    provider: 'Anthropic',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 2.50,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },
  'claude-sonnet-5-5-low': {
    label: 'Claude Sonnet 5.5 (Low)',
    family: 'Claude Sonnet',
    provider: 'Anthropic',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 2.50,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },
  'claude-sonnet-5-5': {
    label: 'Claude Sonnet 5.5',
    family: 'Claude Sonnet',
    provider: 'Anthropic',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 2.50,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },

  // Claude Haiku 5.5 family
  'claude-haiku-5-5': {
    label: 'Claude Haiku 5.5',
    family: 'Claude Haiku',
    provider: 'Anthropic',
    inputPer1M: 0.10,
    outputPer1M: 0.50,
    cacheWritePer1M: 0.125,
    cacheReadPer1M: 0.01,
    quotaWeight: 0.05,
    longContextThreshold: 100_000,
    longContextInputMultiplier: 5.0,
    longContextOutputMultiplier: 5.0
  },
  'claude-haiku-4-5': {
    label: 'Claude Haiku 4.5',
    family: 'Claude Haiku',
    provider: 'Anthropic',
    inputPer1M: 1.00,
    outputPer1M: 5.00,
    cacheWritePer1M: 1.25,
    cacheReadPer1M: 0.10,
    quotaWeight: 0.05
  },

  // Legacy Claude 5.0 Models
  'claude-opus-5': {
    label: 'Claude Opus 5',
    family: 'Claude Opus',
    provider: 'Anthropic',
    inputPer1M: 5.0,
    outputPer1M: 25.0,
    cacheWritePer1M: 6.25,
    cacheReadPer1M: 0.50,
    quotaWeight: 2.0
  },
  'claude-sonnet-5': {
    label: 'Claude Sonnet 5',
    family: 'Claude Sonnet',
    provider: 'Anthropic',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 2.50,
    cacheReadPer1M: 0.20,
    quotaWeight: 1.0
  },
  'claude-sonnet-4-6': {
    label: 'Claude Sonnet 4.6',
    family: 'Claude Sonnet',
    provider: 'Anthropic',
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cacheWritePer1M: 3.75,
    cacheReadPer1M: 0.30,
    quotaWeight: 1.0
  },
  'claude-fable-5-2': {
    label: 'Claude Fable 5.2',
    family: 'Claude Fable',
    provider: 'Anthropic',
    inputPer1M: 8.0,
    outputPer1M: 40.0,
    cacheWritePer1M: 10.0,
    cacheReadPer1M: 0.20,
    quotaWeight: 4.0
  },
  'claude-fable-5-1': {
    label: 'Claude Fable 5.1',
    family: 'Claude Fable',
    provider: 'Anthropic',
    inputPer1M: 10.0,
    outputPer1M: 50.0,
    cacheWritePer1M: 12.50,
    cacheReadPer1M: 0.25,
    quotaWeight: 2.0
  },
  'claude-fable-5': {
    label: 'Claude Fable 5',
    family: 'Claude Fable',
    provider: 'Anthropic',
    inputPer1M: 10.0,
    outputPer1M: 50.0,
    cacheWritePer1M: 12.50,
    cacheReadPer1M: 1.00,
    quotaWeight: 4.0
  },

  // Gemini 4 Carbon family (same intro/standard schedule as Argon: $2/$10/$0.10 thru 2026-11-30, $4/$20/$0.20 from 2026-12-01)
  'gemini-4-carbon-xhigh': {
    label: 'Gemini 4 Carbon (xHigh)',
    family: 'Gemini 4 Carbon',
    provider: 'Google',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },
  'gemini-4-carbon-high': {
    label: 'Gemini 4 Carbon (High)',
    family: 'Gemini 4 Carbon',
    provider: 'Google',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },
  'gemini-4-carbon-medium': {
    label: 'Gemini 4 Carbon (Medium)',
    family: 'Gemini 4 Carbon',
    provider: 'Google',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },
  'gemini-4-carbon-low': {
    label: 'Gemini 4 Carbon (Low)',
    family: 'Gemini 4 Carbon',
    provider: 'Google',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },
  'gemini-4-carbon': {
    label: 'Gemini 4 Carbon',
    family: 'Gemini 4 Carbon',
    provider: 'Google',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },

  // Gemini 4 Argon family
  // Official rule: Thinking effort levels (low / medium / high) share the exact same unit price and quota weight!
  // Cost differences come purely from thinking token volume.
  'gemini-4-argon-high': {
    label: 'Gemini 4 Argon (High)',
    family: 'Gemini 4 Argon',
    provider: 'Google',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },
  'gemini-4-argon-medium': {
    label: 'Gemini 4 Argon (Medium)',
    family: 'Gemini 4 Argon',
    provider: 'Google',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },
  'gemini-4-argon-low': {
    label: 'Gemini 4 Argon (Low)',
    family: 'Gemini 4 Argon',
    provider: 'Google',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },
  'gemini-4-argon': {
    label: 'Gemini 4 Argon',
    family: 'Gemini 4 Argon',
    provider: 'Google',
    inputPer1M: 2.0,
    outputPer1M: 10.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  },

  // Gemini 4 Neon family ($3.00 Input / $15.00 Output / $0.15 Cache read; supports low/medium/high/xhigh)
  'gemini-4-neon-xhigh': {
    label: 'Gemini 4 Neon (xHigh)',
    family: 'Gemini 4 Neon',
    provider: 'Google',
    inputPer1M: 3.00,
    outputPer1M: 15.00,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.15,
    quotaWeight: 1.5
  },
  'gemini-4-neon-high': {
    label: 'Gemini 4 Neon (High)',
    family: 'Gemini 4 Neon',
    provider: 'Google',
    inputPer1M: 3.00,
    outputPer1M: 15.00,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.15,
    quotaWeight: 1.5
  },
  'gemini-4-neon-medium': {
    label: 'Gemini 4 Neon (Medium)',
    family: 'Gemini 4 Neon',
    provider: 'Google',
    inputPer1M: 3.00,
    outputPer1M: 15.00,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.15,
    quotaWeight: 1.5
  },
  'gemini-4-neon-low': {
    label: 'Gemini 4 Neon (Low)',
    family: 'Gemini 4 Neon',
    provider: 'Google',
    inputPer1M: 3.00,
    outputPer1M: 15.00,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.15,
    quotaWeight: 1.5
  },
  'gemini-4-neon': {
    label: 'Gemini 4 Neon',
    family: 'Gemini 4 Neon',
    provider: 'Google',
    inputPer1M: 3.00,
    outputPer1M: 15.00,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.15,
    quotaWeight: 1.5
  },

  // Gemini 4 Hydrogen family ($1.50 Input / $7.50 Output / $0.075 Cache read; supports low/medium/high/xhigh)
  'gemini-4-hydrogen-xhigh': {
    label: 'Gemini 4 Hydrogen (xHigh)',
    family: 'Gemini 4 Hydrogen',
    provider: 'Google',
    inputPer1M: 1.50,
    outputPer1M: 7.50,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.075,
    quotaWeight: 0.75
  },
  'gemini-4-hydrogen-high': {
    label: 'Gemini 4 Hydrogen (High)',
    family: 'Gemini 4 Hydrogen',
    provider: 'Google',
    inputPer1M: 1.50,
    outputPer1M: 7.50,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.075,
    quotaWeight: 0.75
  },
  'gemini-4-hydrogen-medium': {
    label: 'Gemini 4 Hydrogen (Medium)',
    family: 'Gemini 4 Hydrogen',
    provider: 'Google',
    inputPer1M: 1.50,
    outputPer1M: 7.50,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.075,
    quotaWeight: 0.75
  },
  'gemini-4-hydrogen-low': {
    label: 'Gemini 4 Hydrogen (Low)',
    family: 'Gemini 4 Hydrogen',
    provider: 'Google',
    inputPer1M: 1.50,
    outputPer1M: 7.50,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.075,
    quotaWeight: 0.75
  },
  'gemini-4-hydrogen': {
    label: 'Gemini 4 Hydrogen',
    family: 'Gemini 4 Hydrogen',
    provider: 'Google',
    inputPer1M: 1.50,
    outputPer1M: 7.50,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.075,
    quotaWeight: 0.75
  },

  // Gemini 3.8 Flash family (Introductory: $0.75 / $3.75 / $0.075 through 2026-12-31)
  'gemini-flash-high': {
    label: 'Gemini 3.8 Flash (High)',
    family: 'Gemini Flash',
    provider: 'Google',
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.075,
    quotaWeight: 0.375
  },
  'gemini-flash-medium': {
    label: 'Gemini 3.8 Flash (Medium)',
    family: 'Gemini Flash',
    provider: 'Google',
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.075,
    quotaWeight: 0.375
  },
  'gemini-flash-low': {
    label: 'Gemini 3.8 Flash (Low)',
    family: 'Gemini Flash',
    provider: 'Google',
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.075,
    quotaWeight: 0.375
  },
  'gemini-flash': {
    label: 'Gemini 3.8 Flash',
    family: 'Gemini Flash',
    provider: 'Google',
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.075,
    quotaWeight: 0.375
  },

  // Legacy / Other Models
  'gemini-3': {
    label: 'Gemini 3 Pro',
    family: 'Gemini 3',
    provider: 'Google',
    inputPer1M: 2.00,
    outputPer1M: 12.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.20,
    quotaWeight: 1.0,
    longContextThreshold: 200_000,
    longContextInputMultiplier: 2.0,
    longContextOutputMultiplier: 1.5
  },

  // OpenAI Codex / GPT-6.3, GPT-6.2, GPT-6.1, GPT-6 & GPT-5.6 Official API Pricing
  // Note: 'gpt-6.2-sol' is listed first among 'gpt-*' keys so unknown future 'gpt-*' models inherit its baseline rates.
  'gpt-6.2-sol': {
    label: 'GPT-6.2-Sol',
    family: 'GPT-6.2',
    provider: 'OpenAI',
    inputPer1M: 2.00,
    outputPer1M: 10.0,
    cacheWritePer1M: 2.50,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0,
    longContextThreshold: 272_000,
    longContextInputMultiplier: 2.0,
    longContextOutputMultiplier: 1.5
  },
  'gpt-6.3-astra': {
    label: 'GPT-6.3-Astra',
    family: 'GPT-6.3',
    provider: 'OpenAI',
    inputPer1M: 8.00,
    outputPer1M: 40.0,
    cacheWritePer1M: 10.00,
    cacheReadPer1M: 0.40,
    quotaWeight: 4.0,
    longContextThreshold: 272_000,
    longContextInputMultiplier: 2.0,
    longContextOutputMultiplier: 1.5
  },
  'gpt-6.2-astra': {
    label: 'GPT-6.2-Astra',
    family: 'GPT-6.2',
    provider: 'OpenAI',
    inputPer1M: 8.00,
    outputPer1M: 40.0,
    cacheWritePer1M: 10.00,
    cacheReadPer1M: 0.40,
    quotaWeight: 4.0,
    longContextThreshold: 272_000,
    longContextInputMultiplier: 2.0,
    longContextOutputMultiplier: 1.5
  },
  'gpt-6.1-sol': {
    label: 'GPT-6.1-Sol',
    family: 'GPT-6.1',
    provider: 'OpenAI',
    inputPer1M: 2.00,
    outputPer1M: 10.0,
    cacheWritePer1M: 2.50,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0,
    longContextThreshold: 272_000,
    longContextInputMultiplier: 2.0,
    longContextOutputMultiplier: 1.5
  },
  'gpt-6-astra': {
    label: 'GPT-6-Astra',
    family: 'GPT-6',
    provider: 'OpenAI',
    inputPer1M: 10.0,
    outputPer1M: 50.0,
    cacheWritePer1M: 12.50,
    cacheReadPer1M: 1.00,
    quotaWeight: 5.0,
    longContextThreshold: 272_000,
    longContextInputMultiplier: 2.0,
    longContextOutputMultiplier: 1.5
  },
  'gpt-6.1-terra': {
    label: 'GPT-6.1 Terra',
    family: 'GPT-6.1',
    provider: 'OpenAI',
    inputPer1M: 1.00,
    outputPer1M: 5.00,
    cacheWritePer1M: 1.25,
    cacheReadPer1M: 0.05,
    quotaWeight: 0.5,
    longContextThreshold: 272_000,
    longContextInputMultiplier: 2.0,
    longContextOutputMultiplier: 1.5
  },
  'gpt-6-sol': {
    label: 'GPT-6-Sol',
    family: 'GPT-6',
    provider: 'OpenAI',
    inputPer1M: 2.00,
    outputPer1M: 10.0,
    cacheWritePer1M: 2.50,
    cacheReadPer1M: 0.20,
    quotaWeight: 1.0
  },
  'gpt-6-terra': {
    label: 'GPT-6-Terra',
    family: 'GPT-6',
    provider: 'OpenAI',
    inputPer1M: 1.00,
    outputPer1M: 5.00,
    cacheWritePer1M: 1.25,
    cacheReadPer1M: 0.10,
    quotaWeight: 0.5
  },
  'gpt-6-luna': {
    label: 'GPT-6-Luna',
    family: 'GPT-6',
    provider: 'OpenAI',
    inputPer1M: 0.10,
    outputPer1M: 0.50,
    cacheWritePer1M: 0.125,
    cacheReadPer1M: 0.01,
    quotaWeight: 0.05
  },
  'gpt-reserve': {
    label: 'GPT-Reserve',
    family: 'GPT-6',
    provider: 'OpenAI',
    inputPer1M: 0.10,
    outputPer1M: 0.50,
    cacheWritePer1M: 0.125,
    cacheReadPer1M: 0.01,
    quotaWeight: 0.05
  },
  'gpt-5.6-sol': {
    label: 'GPT-5.6-Sol',
    family: 'GPT-5.6',
    provider: 'OpenAI',
    inputPer1M: 5.00,
    outputPer1M: 30.0,
    cacheWritePer1M: 6.25,
    cacheReadPer1M: 0.50,
    quotaWeight: 2.0,
    longContextThreshold: 272_000,
    longContextInputMultiplier: 2.0,
    longContextOutputMultiplier: 1.5
  },
  'gpt-5.6-terra': {
    label: 'GPT-5.6-Terra',
    family: 'GPT-5.6',
    provider: 'OpenAI',
    inputPer1M: 2.00,
    outputPer1M: 12.0,
    cacheWritePer1M: 2.50,
    cacheReadPer1M: 0.20,
    quotaWeight: 1.0
  },
  'gpt-5.6-luna': {
    label: 'GPT-5.6-Luna',
    family: 'GPT-5.6',
    provider: 'OpenAI',
    inputPer1M: 0.20,
    outputPer1M: 1.20,
    cacheWritePer1M: 0.25,
    cacheReadPer1M: 0.02,
    quotaWeight: 0.1
  },
  'codex-auto-review': {
    label: 'Codex Auto Review',
    family: 'Codex',
    provider: 'OpenAI',
    inputPer1M: 0.0,
    outputPer1M: 0.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.0,
    quotaWeight: 0.0
  },
  'gpt-5': {
    label: 'GPT-5',
    family: 'GPT-5',
    provider: 'OpenAI',
    inputPer1M: 1.25,
    outputPer1M: 10.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.125,
    quotaWeight: 0.8
  },
  'o3': {
    label: 'OpenAI o3',
    family: 'o-Series',
    provider: 'OpenAI',
    inputPer1M: 2.0,
    outputPer1M: 8.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.50,
    quotaWeight: 0.8
  },
  'o4-mini': {
    label: 'OpenAI o4-mini',
    family: 'o-Series',
    provider: 'OpenAI',
    inputPer1M: 1.10,
    outputPer1M: 4.40,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.275,
    quotaWeight: 0.4
  },
  'gpt-4o': {
    label: 'GPT-4o',
    family: 'GPT-4o',
    provider: 'OpenAI',
    inputPer1M: 2.50,
    outputPer1M: 10.0,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 1.25,
    quotaWeight: 1.0
  },
  'gpt-4o-mini': {
    label: 'GPT-4o mini',
    family: 'GPT-4o',
    provider: 'OpenAI',
    inputPer1M: 0.15,
    outputPer1M: 0.60,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.075,
    quotaWeight: 1.0
  },
  'gpt-oss-120b': {
    label: 'GPT-OSS 120B (Medium)',
    family: 'GPT-OSS',
    provider: 'OpenAI',
    inputPer1M: 0.15,
    outputPer1M: 0.60,
    cacheWritePer1M: 0.0,
    cacheReadPer1M: 0.075,
    quotaWeight: 0.1
  }
};

export const SUBSCRIPTION_PLANS = {
  gpt: {
    free: {
      id: 'free',
      name: 'ChatGPT Free ($0/月)',
      monthlyPriceUsd: 0,
      fiveHourBudgetUsd: 2.0,
      sevenDayBudgetUsd: 10.0,
      fiveHourTurnsSoftCap: 25,
      hasFiveHourLimit: true
    },
    go: {
      id: 'go',
      name: 'ChatGPT Go ($8/月)',
      monthlyPriceUsd: 8,
      fiveHourBudgetUsd: 5.0,
      sevenDayBudgetUsd: 30.0,
      fiveHourTurnsSoftCap: 60,
      hasFiveHourLimit: true
    },
    plus: {
      id: 'plus',
      name: 'ChatGPT Plus ($20/月)',
      monthlyPriceUsd: 20,
      fiveHourBudgetUsd: 12.0,
      sevenDayBudgetUsd: 77.0,
      fiveHourTurnsSoftCap: 160,
      hasFiveHourLimit: true
    },
    team: {
      id: 'team',
      name: 'ChatGPT Team ($30/月)',
      monthlyPriceUsd: 30,
      fiveHourBudgetUsd: 24.0,
      sevenDayBudgetUsd: 154.0,
      fiveHourTurnsSoftCap: 320,
      hasFiveHourLimit: true
    },
    enterprise: {
      id: 'enterprise',
      name: 'ChatGPT Enterprise ($60/月)',
      monthlyPriceUsd: 60,
      fiveHourBudgetUsd: 48.0,
      sevenDayBudgetUsd: 308.0,
      fiveHourTurnsSoftCap: 640,
      hasFiveHourLimit: true
    },
    prolite: {
      id: 'prolite',
      name: 'ChatGPT Pro Lite ($100/月)',
      monthlyPriceUsd: 100,
      fiveHourBudgetUsd: 60.0,
      sevenDayBudgetUsd: 385.0,
      fiveHourTurnsSoftCap: 800,
      hasFiveHourLimit: true
    },
    business_premium: {
      id: 'business_premium',
      name: 'ChatGPT Business Premium ($125/月)',
      monthlyPriceUsd: 125,
      fiveHourBudgetUsd: 60.0,
      sevenDayBudgetUsd: 385.0,
      fiveHourTurnsSoftCap: 800,
      hasFiveHourLimit: false
    },
    pro: {
      id: 'pro',
      name: 'ChatGPT Pro ($200/月)',
      monthlyPriceUsd: 200,
      fiveHourBudgetUsd: 240.0,
      sevenDayBudgetUsd: 1540.0,
      fiveHourTurnsSoftCap: 3200,
      hasFiveHourLimit: true
    }
  },
  claude: {
    pro: {
      id: 'pro',
      name: 'Claude Pro ($20/月)',
      monthlyPriceUsd: 20,
      fiveHourBudgetUsd: 67.5,
      sevenDayBudgetUsd: 470.0,
      fiveHourTurnsSoftCap: 120
    },
    team: {
      id: 'team',
      name: 'Claude Team ($30/月)',
      monthlyPriceUsd: 30,
      fiveHourBudgetUsd: 135.0,
      sevenDayBudgetUsd: 940.0,
      fiveHourTurnsSoftCap: 240
    },
    max5x: {
      id: 'max5x',
      name: 'Claude Max 5x ($100/月)',
      monthlyPriceUsd: 100,
      fiveHourBudgetUsd: 335.0,
      sevenDayBudgetUsd: 2350.0,
      fiveHourTurnsSoftCap: 600
    },
    max20x: {
      id: 'max20x',
      name: 'Claude Max 20x ($200/月)',
      monthlyPriceUsd: 200,
      fiveHourBudgetUsd: 1340.0,
      sevenDayBudgetUsd: 9400.0,
      fiveHourTurnsSoftCap: 2400
    }
  },
  antigravity: {
    pro: {
      id: 'pro',
      name: 'Google AI Pro ($20/月)',
      monthlyPriceUsd: 20,
      fiveHourBudgetUsd: 16.5,
      sevenDayBudgetUsd: 62.0,
      thirdParty5hBudgetUsd: 3.5,
      thirdParty7dBudgetUsd: 7.0,
      fiveHourTurnsSoftCap: 250
    },
    ultra5x: {
      id: 'ultra5x',
      name: 'Gemini Ultra 5x (g1-ultra-lite)',
      monthlyPriceUsd: 125,
      fiveHourBudgetUsd: 81.6,
      sevenDayBudgetUsd: 305.2,
      thirdParty5hBudgetUsd: 15.6,
      thirdParty7dBudgetUsd: 31.1,
      fiveHourTurnsSoftCap: 1200
    },
    ultra: {
      id: 'ultra',
      name: 'Google AI Ultra 20x ($250/月)',
      monthlyPriceUsd: 250,
      fiveHourBudgetUsd: 325.0,
      sevenDayBudgetUsd: 1220.0,
      thirdParty5hBudgetUsd: 62.0,
      thirdParty7dBudgetUsd: 124.0,
      fiveHourTurnsSoftCap: 4000
    }
  }
};

export function normalizeModelKey(rawModel = '') {
  const m = String(rawModel).trim().toLowerCase();
  if (!m || m === '<synthetic>') return 'unknown';

  // Anthropic Claude Family
  if (m.includes('fable') || m.includes('mythos')) {
    if (/(?:fable|mythos)[- ]5[.-]1\b/.test(m)) return 'claude-fable-5-1';
    if (/(?:fable|mythos)[- ]5\b(?![.-][12]\b)/.test(m)) return 'claude-fable-5';
    return 'claude-fable-5-2';
  }

  const claudeFamily = m.match(/\b(opus|sonnet)\b/)?.[1];
  if (claudeFamily) {
    if (/(?:opus|sonnet)[- ]5[.-]5\b/.test(m)) {
      const effort = m.match(/\b(high|medium|low)\b/)?.[1];
      return `claude-${claudeFamily}-5-5${effort ? '-' + effort : ''}`;
    }
    if (claudeFamily === 'sonnet' && /sonnet[- ]4\b/.test(m)) return 'claude-sonnet-4-6';
    return `claude-${claudeFamily}-5`;
  }

  if (/haiku[- ]4[.-]5\b/.test(m)) return 'claude-haiku-4-5';
  if (m.includes('haiku')) return 'claude-haiku-5-5';
  if (m.includes('gpt-oss')) return 'gpt-oss-120b';

  // OpenAI Codex / GPT Family
  if (/gpt[- ]6[.-]3[- ]astra/.test(m)) return 'gpt-6.3-astra';
  if (/gpt[- ]6[.-]2[- ]astra/.test(m)) return 'gpt-6.2-astra';
  if (/gpt[- ]6[.-]2[- ]sol/.test(m)) return 'gpt-6.2-sol';
  if (m.includes('gpt-6-astra') || m.includes('gpt-6 astra')) return 'gpt-6-astra';
  if (/gpt[- ]6[.-]1[- ]sol/.test(m)) return 'gpt-6.1-sol';
  if (/gpt[- ]6[.-]1[- ]terra/.test(m)) return 'gpt-6.1-terra';
  if (m.includes('gpt-6-sol') || m.includes('gpt-6 sol')) return 'gpt-6-sol';
  if (m.includes('gpt-6-terra') || m.includes('gpt-6 terra')) return 'gpt-6-terra';
  if (m.includes('gpt-6-luna') || m.includes('gpt-6 luna')) return 'gpt-6-luna';
  if (m.includes('gpt-reserve') || m.includes('gpt reserve')) return 'gpt-reserve';
  if (/gpt[- ]5[.-]6[- ]terra/.test(m)) return 'gpt-5.6-terra';
  if (/gpt[- ]5[.-]6[- ]luna/.test(m)) return 'gpt-5.6-luna';
  if (/gpt[- ]5[.-]6\b/.test(m)) {
    return 'gpt-5.6-sol';
  }
  if (m.includes('codex-auto-review') || m.includes('auto-review')) return 'codex-auto-review';
  if (m.includes('o4-mini')) return 'o4-mini';
  if (m === 'o3' || m.startsWith('o3-') || m.startsWith('o3 ')) return 'o3';
  if (m.includes('gpt-4o-mini')) return 'gpt-4o-mini';
  if (m.includes('gpt-4o')) return 'gpt-4o';
  if (m === 'gpt-5' || /^gpt-5(\s*\(|-(high|medium|low|xhigh|minimal|202\d))/.test(m)) return 'gpt-5';

  // Google Orchestrator Modes -> normalize to actual underlying model
  if (
    m === 'gemini-orchestrator-executor' ||
    m.includes('flash-worker-agy') ||
    (m.includes('orchestrator') && m.includes('hydrogen'))
  ) {
    return 'gemini-4-hydrogen';
  }
  if (m.includes('orchestrator')) {
    if (m.includes('argon')) return 'gemini-4-argon';
    if (m.includes('neon')) return 'gemini-4-neon';
    return 'gemini-4-carbon';
  }

  const pickEffortSuffix = (allowXHigh = false) => {
    if (allowXHigh && /\bxhigh\b/.test(m)) return '-xhigh';
    if (/\bhigh\b/.test(m)) return '-high';
    if (/\bmedium\b/.test(m)) return '-medium';
    if (/\blow\b/.test(m)) return '-low';
    return '';
  };

  // Google Hydrogen Family
  if (m.includes('hydrogen')) {
    return `gemini-4-hydrogen${pickEffortSuffix(true)}`;
  }

  // Google Neon Family
  if (m.includes('neon')) {
    return `gemini-4-neon${pickEffortSuffix(true)}`;
  }

  // Google Carbon Family
  if (m.includes('carbon')) {
    return `gemini-4-carbon${pickEffortSuffix(true)}`;
  }

  // Google Flash Family
  if (m.includes('flash')) {
    return `gemini-flash${pickEffortSuffix(false)}`;
  }

  // Google Argon Family
  if (m.includes('argon')) {
    return `gemini-4-argon${pickEffortSuffix(false)}`;
  }

  if (m.includes('gemini 3') || m.includes('gemini-3')) {
    return 'gemini-3';
  }

  return m;
}

const RATE_FIELDS = ['inputPer1M', 'outputPer1M', 'cacheWritePer1M', 'cacheReadPer1M', 'quotaWeight'];
const NO_OVERRIDES = Object.freeze({});

function applyModelOverride(spec, override) {
  if (!override) return spec;
  const custom = { ...spec, pricingTier: 'custom', estimatedFrom: null };
  for (const field of RATE_FIELDS) {
    if (Number.isFinite(override[field]) && override[field] >= 0) custom[field] = override[field];
  }
  for (const field of ['label', 'family', 'provider']) {
    if (typeof override[field] === 'string' && override[field].trim()) custom[field] = override[field];
  }
  return custom;
}

// Models missing from MODEL_PRICING (e.g. a freshly released "Gemini 4 Carbon") are resolved via the
// dynamic registry: manual override (data/model_overrides.json) > closest known sibling > default.
function getDynamicModelSpec(rawModel, timestamp, overrides) {
  const info = resolveUnknownModel(rawModel, Object.keys(MODEL_PRICING), overrides);
  if (!info) return null;

  const inherited = info.inheritFrom ? getModelSpec(info.inheritFrom, timestamp, NO_OVERRIDES) : null;
  if (!inherited && !info.overrides) return null;

  const spec = {
    ...(inherited || { inputPer1M: 2.0, outputPer1M: 10.0, cacheWritePer1M: 0.0, cacheReadPer1M: 0.1, quotaWeight: 1.0 }),
    label: info.label,
    family: info.family,
    provider: info.provider
  };
  spec.pricingTier = 'estimated';
  spec.estimatedFrom = info.inheritFrom;
  return applyModelOverride(spec, info.overrides);
}

export function isKnownModel(rawModel) {
  return Object.hasOwn(MODEL_PRICING, normalizeModelKey(rawModel));
}

export function getModelSpec(rawModel, timestamp = null, overrides = loadOverrides()) {
  const key = normalizeModelKey(rawModel);
  const builtin = Object.hasOwn(MODEL_PRICING, key) ? MODEL_PRICING[key] : null;
  if (!builtin) {
    const dyn = getDynamicModelSpec(rawModel, timestamp, overrides);
    if (dyn) return dyn;
  }
  const spec = getBuiltinModelSpec(rawModel, key, builtin, timestamp);
  const override = findModelOverride(rawModel, overrides, key);
  if (override?.inheritFrom && Object.hasOwn(MODEL_PRICING, override.inheritFrom)) {
    const inherited = getModelSpec(override.inheritFrom, timestamp, NO_OVERRIDES);
    return applyModelOverride({ ...inherited, label: spec.label, family: spec.family, provider: spec.provider }, override);
  }
  return applyModelOverride(spec, override);
}

function getBuiltinModelSpec(rawModel, key, builtin, timestamp) {
  const baseSpec = builtin || {
    label: rawModel || 'Unknown Model',
    family: 'Other',
    provider: 'Unknown',
    inputPer1M: 2.00,
    outputPer1M: 10.0,
    cacheWritePer1M: 2.50,
    cacheReadPer1M: 0.10,
    quotaWeight: 1.0
  };

  let label = baseSpec.label;
  if (baseSpec.provider === 'OpenAI' && rawModel && !label.includes('(')) {
    const m = String(rawModel).toLowerCase();
    if (/\bultra\b/.test(m)) label = `${label} (Ultra)`;
    else if (/\bmax\b/.test(m)) label = `${label} (Max)`;
    else if (/\bxhigh\b/.test(m)) label = `${label} (xHigh)`;
    else if (/\bhigh\b/.test(m)) label = `${label} (High)`;
    else if (/\bmedium\b/.test(m)) label = `${label} (Medium)`;
    else if (/\blow\b/.test(m)) label = `${label} (Low)`;
    else if (/\bminimal\b/.test(m)) label = `${label} (Minimal)`;
  }

  // Dynamic pricing for Gemini 4 Carbon / Argon:
  // Introductory price ($2 / $10 / $0.10) until 2026-11-30 23:59:59 UTC
  // Standard price ($4 / $20 / $0.20) starting 2026-12-01 00:00:00 UTC
  if (key.startsWith('gemini-4-argon') || key.startsWith('gemini-4-carbon')) {
    const tsMs = timestamp
      ? (typeof timestamp === 'number' ? timestamp : Date.parse(timestamp))
      : Date.now();
    const isStandard = !Number.isNaN(tsMs) && tsMs >= ARGON_STANDARD_START_MS;
    const rates = isStandard ? GEMINI_ARGON_RATES.standard : GEMINI_ARGON_RATES.intro;

    return {
      ...baseSpec,
      label,
      inputPer1M: rates.inputPer1M,
      outputPer1M: rates.outputPer1M,
      cacheWritePer1M: rates.cacheWritePer1M,
      cacheReadPer1M: rates.cacheReadPer1M,
      pricingTier: rates.tier
    };
  }

  // Dynamic pricing for Gemini 3.8 Flash:
  // Introductory price ($0.75 / $3.75 / $0.075) until 2026-12-31 23:59:59 UTC
  // Standard price ($1.50 / $7.50 / $0.15) starting 2027-01-01 00:00:00 UTC
  if (key.startsWith('gemini-flash')) {
    const tsMs = timestamp
      ? (typeof timestamp === 'number' ? timestamp : Date.parse(timestamp))
      : Date.now();
    const isStandard = !Number.isNaN(tsMs) && tsMs >= FLASH_STANDARD_START_MS;
    const rates = isStandard ? GEMINI_FLASH_RATES.standard : GEMINI_FLASH_RATES.intro;

    return {
      ...baseSpec,
      label,
      inputPer1M: rates.inputPer1M,
      outputPer1M: rates.outputPer1M,
      cacheWritePer1M: rates.cacheWritePer1M,
      cacheReadPer1M: rates.cacheReadPer1M,
      pricingTier: rates.tier
    };
  }

  return { ...baseSpec, label, pricingTier: 'standard' };
}

export function calculateTurnCost({
  model,
  inputTokens = 0,
  cacheCreationTokens = 0,
  cacheReadTokens = 0,
  outputTokens = 0,
  thinkingTokens = 0,
  serviceTier = null,
  planId = null,
  planType = null,
  disableLongContext = false,
  timestamp = null
}, overrides = loadOverrides()) {
  const spec = getModelSpec(model, timestamp, overrides);
  const totalPromptTokens = inputTokens + cacheReadTokens + cacheCreationTokens;
  const isLongContext =
    !disableLongContext &&
    typeof spec.longContextThreshold === 'number' &&
    spec.longContextThreshold > 0 &&
    totalPromptTokens > spec.longContextThreshold;

  const tierNorm = String(serviceTier || '').toLowerCase();
  const tsMs = timestamp
    ? (typeof timestamp === 'number' ? timestamp : Date.parse(timestamp))
    : Date.now();
  let tierMult = 1.0;
  let tierTag = null;
  if (tierNorm === 'ultrafast' || tierNorm === 'ultra_fast') {
    const isStandardUltrafast = !Number.isNaN(tsMs) && tsMs >= GPT_ULTRAFAST_STANDARD_START_MS;
    const key = normalizeModelKey(model);
    const alwaysStandardUltrafast = key === 'gpt-6.1-sol' || key === 'gpt-6-astra';
    tierMult = isStandardUltrafast || alwaysStandardUltrafast ? 6.0 : 3.0;
    tierTag = 'ultrafast';
  } else if (tierNorm === 'fast' || tierNorm === 'priority') {
    const isStandardFast = !Number.isNaN(tsMs) && tsMs >= GPT_BUSINESS_FAST_STANDARD_START_MS;
    const isBusinessFastPromo =
      spec.provider === 'OpenAI' &&
      isGptBusinessPlan(planId, planType) &&
      !isStandardFast;
    if (isBusinessFastPromo) {
      tierMult = 1.0;
      tierTag = 'fast-promo';
    } else {
      tierMult = 2.0;
      tierTag = 'fast';
    }
  } else if (tierNorm === 'flex' || tierNorm === 'batch') {
    tierMult = 0.5;
    tierTag = 'batch';
  }

  const inMult = isLongContext ? (spec.longContextInputMultiplier ?? 2.0) : 1.0;
  const outMult = isLongContext ? (spec.longContextOutputMultiplier ?? 1.5) : 1.0;

  const effInputPer1M = spec.inputPer1M * inMult * tierMult;
  const effCacheWritePer1M = spec.cacheWritePer1M * inMult * tierMult;
  const effCacheReadPer1M = spec.cacheReadPer1M * inMult * tierMult;
  const effOutputPer1M = spec.outputPer1M * outMult * tierMult;

  const inputCost = (inputTokens / 1_000_000) * effInputPer1M;
  const cacheWriteCost = (cacheCreationTokens / 1_000_000) * effCacheWritePer1M;
  const cacheReadCost = (cacheReadTokens / 1_000_000) * effCacheReadPer1M;
  const outputCost = (outputTokens / 1_000_000) * effOutputPer1M;

  // Thinking tokens are already part of outputTokens and billed at the same outputPer1M rate
  const thinkingCost = (thinkingTokens / 1_000_000) * effOutputPer1M;

  const totalCostUsd = inputCost + cacheWriteCost + cacheReadCost + outputCost;
  const uncachedEquivalentUsd =
    (totalPromptTokens / 1_000_000) * effInputPer1M + outputCost;
  const cacheSavingsUsd = Math.max(0, uncachedEquivalentUsd - totalCostUsd);

  return {
    totalCostUsd,
    uncachedEquivalentUsd,
    cacheSavingsUsd,
    inputCost,
    cacheWriteCost,
    cacheReadCost,
    outputCost,
    thinkingCost,
    modelLabel: spec.label,
    modelFamily: spec.family,
    pricingTier: isLongContext
      ? (tierTag ? `${tierTag}-long-context` : 'long-context')
      : (tierTag || spec.pricingTier || 'standard')
  };
}

export function resolveGptPlanKey(rawPlanType, planDisplayName = null) {
  const raw = String(rawPlanType || '').trim().toLowerCase();
  const disp = String(planDisplayName || '').trim().toLowerCase();
  if (!raw && !disp) return null;

  if (
    raw === 'self_serve_business_prolite' ||
    raw === 'business_premium' ||
    (raw.includes('business') && (raw.includes('prolite') || raw.includes('premium'))) ||
    disp.includes('business premium')
  ) {
    return 'business_premium';
  }
  if (
    raw === 'prolite' ||
    raw === 'pro_lite' ||
    raw === 'pro-lite' ||
    raw === 'pro100' ||
    raw === 'pro_100' ||
    disp.includes('pro lite')
  ) {
    return 'prolite';
  }
  if (raw === 'pro' || raw === 'chatgptproplan') {
    return 'pro';
  }
  if (
    raw === 'team' ||
    raw === 'business' ||
    raw === 'self_serve_business' ||
    raw === 'business_standard' ||
    raw === 'chatgptteamplan'
  ) {
    return 'team';
  }
  if (raw === 'enterprise' || raw === 'edu' || raw === 'education') {
    return 'enterprise';
  }
  if (raw === 'plus' || raw === 'chatgptplusplan') {
    return 'plus';
  }
  if (raw === 'go') {
    return 'go';
  }
  if (raw === 'free' || raw === 'chatgptfreeplan') {
    return 'free';
  }
  if (raw && SUBSCRIPTION_PLANS.gpt[raw]) {
    return raw;
  }
  return null;
}

export function isGptBusinessPlan(planId = null, planType = null, planDisplayName = null) {
  const resolved =
    resolveGptPlanKey(planId, planDisplayName) ||
    resolveGptPlanKey(planType, planDisplayName);
  if (resolved === 'business_premium' || resolved === 'team') {
    return true;
  }
  const raw = `${String(planId || '')} ${String(planType || '')} ${String(planDisplayName || '')}`.toLowerCase();
  return raw.includes('business');
}

export function getGptPlanMeta(
  planKey,
  rawPlanType = null,
  planDisplayName = null,
  billingPeriod = null,
  asOfMs = Date.now()
) {
  const catalog = SUBSCRIPTION_PLANS.gpt;
  const resolved =
    (planKey && catalog[planKey] ? planKey : null) ||
    resolveGptPlanKey(planKey, planDisplayName) ||
    resolveGptPlanKey(rawPlanType, planDisplayName);

  const refMs = typeof asOfMs === 'number' ? asOfMs : Date.parse(asOfMs);
  const promoNote =
    isGptBusinessPlan(resolved || planKey, rawPlanType, planDisplayName) &&
    (Number.isNaN(refMs) || refMs < GPT_BUSINESS_FAST_STANDARD_START_MS)
      ? '快速模式按普通模式 (1x) 计费（至 2026-12-31）'
      : null;

  if (resolved && catalog[resolved]) {
    const base = { ...catalog[resolved] };
    if (resolved === 'business_premium' && String(billingPeriod || '').toLowerCase() === 'annual') {
      base.monthlyPriceUsd = 100;
      base.name = 'ChatGPT Business Premium ($100/月 · 年付)';
    }
    if (promoNote) base.promoNote = promoNote;
    return base;
  }

  const label = planDisplayName || rawPlanType || planKey;
  if (label) {
    const clean = String(label).trim();
    const meta = {
      id: String(rawPlanType || planKey || 'custom').trim().toLowerCase(),
      name: /^chatgpt\s/i.test(clean) ? clean : `ChatGPT ${clean}`,
      monthlyPriceUsd: 0,
      fiveHourBudgetUsd: 24.0,
      sevenDayBudgetUsd: 154.0,
      fiveHourTurnsSoftCap: 320,
      hasFiveHourLimit: true
    };
    if (promoNote) meta.promoNote = promoNote;
    return meta;
  }

  return { ...catalog.plus };
}
