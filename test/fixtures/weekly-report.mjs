import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const EXAMPLE_NOW = '2026-12-06T12:00:00+08:00';
export const WEEK_START = '2026-11-22T16:00:00.000Z';
export const WEEK_END = '2026-11-29T16:00:00.000Z';
export const PRIVATE_MARKERS = {
  prompt: 'fixture-private-prompt',
  title: 'fixture-private-title',
  session: 'fixture-private-session',
  path: 'fixture-private-path',
  account: 'fixture-private-account',
  credential: 'fixture-private-credential',
  model: 'gpt-5.4-fixture-private-model',
  speed: 'priority-fixture-private-speed',
  plan: 'pro-fixture-private-plan',
  pool: 'premium-fixture-private-pool',
};

export function event(timestamp, type, payload) {
  return { timestamp, type, payload };
}

export function token(timestamp, info, rateLimits) {
  return event(timestamp, 'event_msg', {
    type: 'token_count',
    info,
    rate_limits: rateLimits,
  });
}

export function usage(total, input, output, cached, reasoning) {
  return {
    total_tokens: total,
    input_tokens: input,
    output_tokens: output,
    cached_input_tokens: cached,
    reasoning_output_tokens: reasoning,
  };
}

export async function writeRollout(codexRoot, relativePath, entries) {
  const file = path.join(codexRoot, relativePath);
  const lines = entries.map(entry => typeof entry === 'string' ? entry : JSON.stringify(entry));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${lines.join('\n')}\n`, 'utf8');
}

function quotaWindow(usedPercent, duration, resetsAt, policy) {
  return {
    used_percent: usedPercent,
    window_minutes: duration,
    resets_at: Date.parse(resetsAt) / 1000,
    policy,
  };
}

export async function writeExampleRollouts(codexRoot) {
  const beforeWeek = '2026-11-22T15:58:00.000Z';
  const fastAt = '2026-11-25T08:00:00.000Z';
  const plan = { plan_type: 'pro', limit_id: 'codex' };
  const firstRollout = [
    event(beforeWeek, 'session_meta', {
      id: PRIVATE_MARKERS.session,
      cwd: `C:/${PRIVATE_MARKERS.path}`,
      title: PRIVATE_MARKERS.title,
      account_id: PRIVATE_MARKERS.account,
      authorization: PRIVATE_MARKERS.credential,
    }),
    event(beforeWeek, 'turn_context', { model: 'gpt-5.4', service_tier: 'default' }),
    token(beforeWeek, { total_token_usage: usage(100, 75, 25, 20, 6) }, plan),
    event(WEEK_START, 'response_item', {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: PRIVATE_MARKERS.prompt }],
    }),
    token(WEEK_START, {
      total_token_usage: usage(130, 96, 34, 27, 9),
      last_token_usage: usage(30, 21, 9, 7, 3),
    }, {
      ...plan,
      primary: quotaWindow(95.75, 300, '2026-11-22T17:00:00.000Z'),
      secondary: quotaWindow(62.5, 10080, '2026-11-30T00:00:00.000Z'),
    }),
    token('2026-11-23T14:00:00.000Z', {
      total_token_usage: usage(180, 131, 49, 39, 13),
    }, plan),
    event(fastAt, 'turn_context', { model: 'gpt-5.4', service_tier: 'priority' }),
    token(fastAt, {
      last_token_usage: usage(20, 14, 4, 0, 2),
      last_usage_includes_reasoning: false,
    }, {
      ...plan,
      primary: quotaWindow(3.25, 300, '2026-11-25T13:00:00.000Z'),
    }),
    token('2026-11-26T08:00:00.000Z', null, {
      limit_id: 'premium',
      plan_type: 'pro',
      primary: quotaWindow(18.5, 300, '2026-11-26T13:00:00.000Z', 'fixed'),
    }),
    token('2026-11-27T08:00:00.000Z', null, {
      limit_id: PRIVATE_MARKERS.pool,
      plan_type: 'pro',
      primary: quotaWindow(100, 300, '2026-11-27T13:00:00.000Z'),
    }),
    token(WEEK_END, {
      last_token_usage: usage(100, 90, 10, 0, 0),
    }, {
      ...plan,
      primary: quotaWindow(74, 300, '2026-11-29T21:00:00.000Z'),
    }),
  ];
  const secondRollout = [
    event(beforeWeek, 'session_meta', { id: 'fixture-second-session' }),
    event(beforeWeek, 'turn_context', {
      model: PRIVATE_MARKERS.model,
      service_tier: PRIVATE_MARKERS.speed,
    }),
    token(beforeWeek, { total_token_usage: usage(40, 30, 10, 0, 0) }, plan),
    token('2026-11-24T08:00:00.000Z', {
      total_token_usage: usage(52, 38, 14, 0, 0),
    }, plan),
    token('2026-11-29T15:59:59.999Z', {
      last_token_usage: usage(11, 7, 4),
    }, plan),
  ];
  await Promise.all([
    writeRollout(codexRoot, 'sessions/2026/11/22/rollout-example-first.jsonl', firstRollout),
    writeRollout(codexRoot, 'archived_sessions/rollout-example-first.jsonl', firstRollout),
    writeRollout(codexRoot, 'archived_sessions/rollout-example-second.jsonl', secondRollout),
  ]);
}
