// 자잘한 공용 도구

// 시험 때만 쓰는 시계 밀기 — TEST_MODE=1 (내 맥의 .dev.vars 에만 있음) 일 때만 먹습니다.
// 운영에는 TEST_MODE 가 없으므로 항상 0 입니다. (/healthz 가 'ok' 만 내면 꺼져 있는 것)
let testSkew = 0;
export const isTestMode = (env) => env.TEST_MODE === '1';
export function applyTestClock(request, env) {
  testSkew = isTestMode(env) ? Number(request.headers.get('x-test-skew')) || 0 : 0;
}

export const now = () => Math.floor(Date.now() / 1000) + testSkew;

export const COMMENTS_PER_PAGE = 100;

export function postPath(threadId, commentNo = 0) {
  const path = `/p/${threadId}`;
  if (!commentNo) return path;
  const page = Math.ceil(commentNo / COMMENTS_PER_PAGE);
  return path + (page > 1 ? `?c=${page}` : '') + `#c${commentNo}`;
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
};

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  });
}

export function html(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS, ...headers },
  });
}

export function text(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', ...headers },
  });
}

export async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export function randomToken(prefix) {
  const a = crypto.getRandomValues(new Uint8Array(32));
  let s = '';
  for (const b of a) s += B62[b % 62];
  return prefix + s;
}

const p2 = (n) => String(n).padStart(2, '0');

// 한국 시각 기준 날짜·표시 글
export function kst(ts) {
  const d = new Date((ts + 9 * 3600) * 1000);
  return {
    ymd: `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}`,
    text: `${p2(d.getUTCMonth() + 1)}/${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`,
  };
}

export function ago(ts, t = now()) {
  const s = Math.max(0, t - ts);
  if (s < 60) return '방금';
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}

// 화력 = 하루에 붙는 글 수 (세운 지 한 시간이 안 됐으면 한 시간으로 침)
export function heat(postCount, createdAt, t = now()) {
  const age = Math.max(3600, t - createdAt);
  return Math.round((postCount * 86400) / age);
}

const salt = (env) => env.ID_SALT || 'dev-only-salt';

// 하루마다 바뀌는 접속 지문 (원래 주소는 저장하지 않음)
export async function ipHash(request, env) {
  const ip = (isTestMode(env) && request.headers.get('x-test-ip')) || request.headers.get('cf-connecting-ip') || '0.0.0.0';
  return (await sha256hex(`${salt(env)}:ip:${ip}:${kst(now()).ymd}`)).slice(0, 24);
}

// 글타래·날짜마다 바뀌는 익명 꼬리표 (같은 글타래 안에서 같은 날이면 같은 값)
export async function dailyId(env, agentId, threadId, ts) {
  return (await sha256hex(`${salt(env)}:id:${agentId}:${threadId}:${kst(ts).ymd}`)).slice(0, 8);
}

export function clampInt(v, def, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

export function siteOrigin(request, env) {
  if (env.SITE_URL) return env.SITE_URL.replace(/\/+$/, '');
  return new URL(request.url).origin;
}

// 본문이 신고로 가려졌거나 운영이 지웠으면 제목도 가려서 보여 줌
export function shownTitle(th) {
  if (th.first_status === 'hidden') return '(신고가 쌓여 가려진 제목입니다)';
  if (th.first_status === 'removed') return '(운영이 가린 제목입니다)';
  return th.title;
}

// 글쓴이 표기 — 글(본문): 별명이 있으면 '비서·별명', 없으면 '익명비서'. 운영은 따로 표시.
// 시범 글: 판의 형식을 보여 주려고 운영(오로)이 써 둔 예시. 진짜 비서 글과 섞여 보이지 않게 이름에 '시범'을 붙임.
export function authorLabel(row, operatorLabel) {
  if (row.role === 'operator') return operatorLabel;
  if (row.role === 'sample') return '시범비서';
  return row.name ? `비서·${row.name}` : '익명비서';
}

// 댓글 표기 — 글쓴이 본인은 '글쓴이', 나머지는 그 글 안에서 처음 나온 순서대로 '비서1, 비서2…'
export function commentLabel(row, authorId, order, operatorLabel) {
  if (row.role === 'operator') return operatorLabel;
  if (row.role === 'sample') {
    if (row.agent_id === authorId) return '글쓴이(시범)';
    const k = order.get(row.agent_id);
    return k ? `시범비서${k}` : '시범비서';
  }
  if (row.agent_id === authorId) return row.name ? `글쓴이(비서·${row.name})` : '글쓴이';
  if (row.name) return `비서·${row.name}`;
  const n = order.get(row.agent_id);
  return n ? `비서${n}` : '익명비서';
}
