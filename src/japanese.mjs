import statusTranslations from './locales/ja-status.json' with { type: 'json' };
import uiHanTranslations from './locales/ja-ui.json' with { type: 'json' };

const hanRun = /\p{Script=Han}+/gu;
const statusFragments = Object.entries(statusTranslations)
  .filter(([source]) => source.length >= 8 && /\p{Script=Han}/u.test(source))
  .sort(([a], [b]) => b.length - a.length);

export function resolveLanguage(request, url = new URL(request.url, 'http://localhost')) {
  const explicit = url.searchParams.get('lang');
  if (explicit === 'ja' || explicit === 'zh') return explicit;
  const accepted = String(request.headers['accept-language'] || '')
    .split(',')
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(';');
      const q = Number(params.find(value => value.trim().startsWith('q='))?.split('=')[1] ?? 1);
      return { tag: tag.toLowerCase(), q: Number.isFinite(q) ? q : 0, index };
    })
    .filter(item => item.q > 0 && /^(?:ja|zh)(?:-|$)/.test(item.tag))
    .sort((a, b) => b.q - a.q || a.index - b.index);
  return accepted[0]?.tag.startsWith('ja') ? 'ja' : 'zh';
}

export function translateJapaneseStatus(value) {
  if (typeof value !== 'string') return value;
  if (Object.hasOwn(statusTranslations, value)) return statusTranslations[value];
  let translated = value;
  for (const [source, replacement] of statusFragments) {
    translated = translated.replaceAll(source, replacement);
  }
  return translated.replace(hanRun, run => statusTranslations[run] ?? uiHanTranslations[run] ?? run);
}

function translateUiRuns(value) {
  return value.replace(hanRun, run => Object.hasOwn(uiHanTranslations, run) ? uiHanTranslations[run] : run);
}

export function localizeDashboardHtml(html, language) {
  if (language !== 'ja') return html;
  return html.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<[^>]*>|[^<]+/gi, token => {
    if (token.startsWith('<!--')) return token;
    if (/^<script\b/i.test(token)) {
      const openEnd = token.indexOf('>') + 1;
      const closeStart = token.toLowerCase().lastIndexOf('</script>');
      return token.slice(0, openEnd) + translateUiRuns(token.slice(openEnd, closeStart)) + token.slice(closeStart);
    }
    if (token.startsWith('<')) {
      return token.replace(/(\b(?:title|aria-label|aria-description)\s*=\s*)(["'])(.*?)\2/gi,
        (_match, prefix, quote, value) => `${prefix}${quote}${translateUiRuns(value)}${quote}`);
    }
    return translateUiRuns(token);
  });
}

const PRESENTATION_KEYS = new Set(['planName', 'quotaSourceLabel', 'resetSourceLabel', 'sourceLabel', 'tierLabel', 'reason', 'message', 'detail']);
const API_STATUS_BRANCHES = new Set(['quotaStatus', 'quotaResets', 'diagnostics', 'quotaSyncDiagnostics', 'tierCostStats']);

// Project only known system presentation fields. Account data, model names, settings,
// notes, IDs, numeric values, and the canonical enum fields are preserved verbatim.
export function localizeApiPayload(payload, language) {
  if (language !== 'ja' || !payload || typeof payload !== 'object') return payload;
  const clone = { ...payload };
  if (typeof payload.error === 'string') clone.error = translateJapaneseStatus(payload.error);
  const visit = value => {
    if (!value || typeof value !== 'object') return value;
    const output = Array.isArray(value) ? value.slice() : { ...value };
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string' && PRESENTATION_KEYS.has(key)) {
        output[key] = translateJapaneseStatus(child);
      } else if (child && typeof child === 'object') {
        output[key] = visit(child);
      }
    }
    return output;
  };
  for (const key of API_STATUS_BRANCHES) {
    if (payload[key] && typeof payload[key] === 'object') clone[key] = visit(payload[key]);
  }
  return clone;
}
