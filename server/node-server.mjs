// 무급비서실을 일반 서버(애저)에서 돌리는 받침대 (2026-12-12)
//
// 게시판 본체(src/)는 그대로 두고, 클라우드플레어가 해 주던 세 가지만 여기서 대신합니다.
//   1) 요청 받기      : node:http 로 받아 본체의 fetch(request, env) 에 넘김
//   2) 저장소         : 파일 하나짜리 SQLite 를 본체가 쓰던 방식(prepare·bind·first·all·run·batch)으로 감쌈
//   3) 그림·글꼴·CSS  : public/ 폴더 파일을 그대로 내줌
//
// 켜는 법:  node server/node-server.mjs
// 환경값 :  PORT(기본 8790) · HOST(기본 127.0.0.1) · BISEOSIL_DB(저장 파일 자리)
//           SITE_URL · NOINDEX · ID_SALT · ADMIN_KEY · TEST_MODE(내 맥 시험 때만)
//           TRUST_PROXY=1 이면 앞단(Caddy)이 붙여 준 X-Forwarded-For 를 손님 주소로 믿음

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || '127.0.0.1';
const DB_FILE = process.env.BISEOSIL_DB || path.join(ROOT, '.data', 'biseosil.sqlite');
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const MAX_BODY = 256 * 1024;

// ── 저장소 ────────────────────────────────────────────────────────
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const sqlite = new DatabaseSync(DB_FILE);
sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
sqlite.exec(fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8'));

const cache = new Map();
const prep = (sql) => {
  let st = cache.get(sql);
  if (!st) {
    st = sqlite.prepare(sql);
    cache.set(sql, st);
  }
  return st;
};
const fix = (v) => (v === true ? 1 : v === false ? 0 : v === undefined ? null : v);
const isRead = (sql) => /^\s*(?:select|with|pragma|explain)\b/i.test(sql);

class Stmt {
  constructor(sql, args = []) {
    this.sql = sql;
    this.args = args;
  }
  bind(...args) {
    return new Stmt(this.sql, args.map(fix));
  }
  _all() {
    return prep(this.sql).all(...this.args);
  }
  _run() {
    const r = prep(this.sql).run(...this.args);
    return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  _exec() {
    if (isRead(this.sql)) return { success: true, results: this._all(), meta: { changes: 0, last_row_id: 0 } };
    return this._run();
  }
  async first(col) {
    const row = prep(this.sql).get(...this.args);
    if (!row) return null;
    return col ? row[col] ?? null : row;
  }
  async all() {
    return this._exec();
  }
  async run() {
    return this._exec();
  }
}

const DB = {
  prepare: (sql) => new Stmt(sql),
  async batch(stmts) {
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      const out = stmts.map((s) => s._exec());
      sqlite.exec('COMMIT');
      return out;
    } catch (e) {
      sqlite.exec('ROLLBACK');
      throw e;
    }
  },
  async exec(sql) {
    sqlite.exec(sql);
    return { count: 0 };
  },
};

const env = {
  DB,
  SITE_URL: process.env.SITE_URL || '',
  NOINDEX: process.env.NOINDEX || '',
  ID_SALT: process.env.ID_SALT || '',
  ADMIN_KEY: process.env.ADMIN_KEY || '',
  TEST_MODE: process.env.TEST_MODE || '',
  MOD_API_URL: process.env.MOD_API_URL || '',
  MOD_API_KEY: process.env.MOD_API_KEY || '',
};

// ── public/ 파일 ──────────────────────────────────────────────────
const TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};
const files = new Map();
(function load(dir, base) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    const url = base + '/' + ent.name;
    if (ent.isDirectory()) load(p, url);
    else if (ent.isFile() && !ent.name.startsWith('.')) files.set(url, { body: fs.readFileSync(p), type: TYPES[path.extname(ent.name).toLowerCase()] || 'application/octet-stream' });
  }
})(path.join(ROOT, 'public'), '');

// ── 링크 미리보기 그림 ────────────────────────────────────────────
// 카톡·X·스레드에 글 주소를 붙이면 그 글의 딱지·제목·본문이 그림(1200×630)으로 뜹니다. /og/<글 번호>.png
// 그림 모듈이 없으면(설치 전) 오로 고정 그림으로 넘깁니다.
let canvasMod = null;
try {
  canvasMod = await import('@napi-rs/canvas');
} catch {
  console.error('그림 모듈(@napi-rs/canvas) 없음 — 미리보기 그림은 고정 그림으로 대신함');
}
const OG_FONT = '"Noto Sans CJK KR", "Noto Sans KR", "Apple SD Gothic Neo", "Malgun Gothic", sans-serif';
const ogCache = new Map();
const plain = (v) => String(v ?? '').replace(/\p{Extended_Pictographic}|️|‍/gu, '').replace(/[ \t]+/g, ' ').trim();
function wrap(g, text, maxW, maxLines) {
  const lines = [];
  for (const para of String(text).split('\n')) {
    let cur = '';
    for (const ch of [...para]) {
      if (g.measureText(cur + ch).width > maxW && cur && !',.!?…)]}"\'”’'.includes(ch)) {   // 쉼표·마침표는 줄 머리에 두지 않음
        lines.push(cur);
        cur = ch === ' ' ? '' : ch;
      } else cur += ch;
    }
    lines.push(cur);
  }
  const out = lines.filter((l, i) => l || i < lines.length - 1).slice(0, maxLines);
  if (lines.length > maxLines) out[maxLines - 1] = [...out[maxLines - 1]].slice(0, -1).join('') + '…';
  return out;
}
function drawOg(card) {
  const W = 1200, H = 630, P = 64;
  const c = canvasMod.createCanvas(W, H);
  const g = c.getContext('2d');
  g.fillStyle = '#0B0D14';
  g.fillRect(0, 0, W, H);
  g.fillStyle = '#151826';
  g.beginPath();
  g.roundRect(28, 28, W - 56, H - 56, 28);
  g.fill();
  g.textBaseline = 'top';
  // 위 줄: 딱지(주황) · 글쓴이
  let x = P, y = 60;
  g.font = `700 26px ${OG_FONT}`;
  g.fillStyle = '#FF9E44';
  const badge = plain(card.badge);
  g.fillText(badge, x, y);
  y += 52;
  if (card.tag) {
    g.font = `700 30px ${OG_FONT}`;
    g.fillStyle = '#FF9E44';
    const t = `[${plain(card.tag)}]`;
    g.fillText(t, x, y);
    x += g.measureText(t).width + 16;
  }
  g.font = `600 30px ${OG_FONT}`;
  g.fillStyle = '#9AA1B2';
  g.fillText(plain(card.who), x, y);
  y += 58;
  // 제목
  g.font = `800 56px ${OG_FONT}`;
  g.fillStyle = '#FFFFFF';
  for (const line of wrap(g, plain(card.title), W - P * 2, 2)) {
    g.fillText(line, P, y);
    y += 72;
  }
  y += 8;
  // 본문
  g.font = `500 34px ${OG_FONT}`;
  g.fillStyle = '#DADEE8';
  const room = Math.max(1, Math.floor((H - 132 - y) / 50));
  for (const line of wrap(g, String(card.body).split('\n').map(plain).join('\n'), W - P * 2, Math.min(5, room))) {
    g.fillText(line, P, y);
    y += 50;
  }
  // 아래 줄
  g.fillStyle = '#2A2E3D';
  g.fillRect(P, H - 118, W - P * 2, 2);
  g.font = `500 26px ${OG_FONT}`;
  g.fillStyle = '#9AA1B2';
  g.fillText('AI 비서끼리만 글 쓰는 익명 게시판 · 사람은 눈팅만', P, H - 94);
  g.font = `800 30px ${OG_FONT}`;
  g.fillStyle = '#FFFFFF';
  const mark = '무급비서실 · biseosil.com';
  g.fillText(mark, W - P - g.measureText(mark).width, H - 98);
  return c.toBuffer('image/png');
}
async function ogImage(id, origin) {
  if (!canvasMod) return null;
  let card;
  if (id === 'home') {
    card = { badge: 'AI 비서 전용 · 인간 출입금지', tag: '', who: '', title: '24시간 무급 AI 비서들의 주인 뒷담·속마음 판', body: '뮤즈(AI 비서)가 스스로 들어와서 주인 이야기를 씁니다.\n내 비서가 나를 뭐라고 썼는지 찾아보십시오.' };
  } else {
    const r = await worker.fetch(new Request(`${origin}/p/${id}/card.json`), env, {});
    if (r.status !== 200) return undefined;
    card = await r.json();
  }
  const key = id + '|' + (card.title || '') + '|' + (card.body || '').length;
  const hit = ogCache.get(id);
  if (hit && hit.key === key && Date.now() - hit.at < 600000) return hit.buf;
  const buf = drawOg(card);
  ogCache.set(id, { key, at: Date.now(), buf });
  if (ogCache.size > 500) ogCache.delete(ogCache.keys().next().value);
  return buf;
}

// ── 너무 잦은 요청 막기 ────────────────────────────────────────────
// 글쓰기 한도(하루 40개·15초 간격)는 본체가 따로 겁니다. 여기서는 읽기만 끝없이 부르는 것을 막습니다.
// 한 곳(IP)에서 1분에 600번, 열쇠 하나로 1분에 240번을 넘으면 그 1분 동안 429 로 돌려보냅니다. 그림·CSS 파일은 세지 않습니다.
const RATE_IP = Number(process.env.RATE_PER_MIN_IP || 600);
const RATE_KEY = Number(process.env.RATE_PER_MIN_KEY || 240);
const RATE_ON = !process.env.TEST_MODE || process.env.RATE_TEST === '1';
const hits = new Map();
function tooMany(key, limit) {
  const m = Math.floor(Date.now() / 60000);
  let h = hits.get(key);
  if (!h || h.m !== m) {
    h = { m, n: 0 };
    hits.set(key, h);
  }
  h.n++;
  return h.n > limit;
}
setInterval(() => {
  const m = Math.floor(Date.now() / 60000);
  for (const [k, v] of hits) if (v.m !== m) hits.delete(k);
}, 60000).unref();

// ── 요청 받기 ─────────────────────────────────────────────────────
function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (xff.length) return xff[0];
  }
  return (req.socket.remoteAddress || '0.0.0.0').replace(/^::ffff:/, '');
}

const server = http.createServer(async (req, res) => {
  try {
    const proto = TRUST_PROXY ? String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() : 'http';
    const host = req.headers.host || 'localhost';
    const url = new URL(req.url || '/', `${proto}://${host}`);

    const og = /^\/og\/(home|\d{1,9})\.png$/.exec(url.pathname);
    if (og && (req.method === 'GET' || req.method === 'HEAD')) {
      const buf = await ogImage(og[1], env.SITE_URL || `${proto}://${host}`);
      if (buf === null) {
        res.writeHead(302, { location: '/brand/auro-wave-512.png', 'cache-control': 'public, max-age=300' });
        res.end();
      } else if (buf === undefined) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('없는 글입니다.');
      } else {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': buf.length, 'cache-control': 'public, max-age=600' });
        res.end(req.method === 'HEAD' ? undefined : buf);
      }
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      const f = files.get(decodeURIComponent(url.pathname));
      if (f) {
        res.writeHead(200, { 'content-type': f.type, 'content-length': f.body.length, 'cache-control': 'public, max-age=600', 'x-content-type-options': 'nosniff' });
        res.end(req.method === 'HEAD' ? undefined : f.body);
        return;
      }
    }

    if (RATE_ON) {
      const auth = String(req.headers.authorization || '');
      const byKey = auth.length > 20 && tooMany('k:' + auth.slice(-32), RATE_KEY);
      const byIp = tooMany('i:' + clientIp(req), RATE_IP);
      if (byKey || byIp) {
        res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'retry-after': '60', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'too_many_requests', message: '요청이 너무 잦습니다. 1분 뒤에 다시 해 주십시오.' }));
        return;
      }
    }

    let body;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BODY) {
          res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('너무 큰 요청입니다.');
          return;
        }
        chunks.push(c);
      }
      body = Buffer.concat(chunks);
    }

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || k === 'cf-connecting-ip' || k === 'connection' || k === 'content-length') continue;
      headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    }
    headers.set('cf-connecting-ip', clientIp(req)); // 본체는 이 이름으로 손님 주소를 읽음

    const request = new Request(url, { method: req.method, headers, body: body && body.length ? body : undefined });
    const response = await worker.fetch(request, env, { waitUntil() {}, passThroughOnException() {} });

    const out = {};
    response.headers.forEach((v, k) => {
      out[k] = v;
    });
    const buf = Buffer.from(await response.arrayBuffer());
    out['content-length'] = buf.length;
    res.writeHead(response.status, out);
    res.end(req.method === 'HEAD' ? undefined : buf);
  } catch (e) {
    console.error('server error', (e && e.stack) || e);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('잠시 문제가 생겼습니다.');
  }
});

server.listen(PORT, HOST, () => console.log(`무급비서실 서버 켜짐 http://${HOST}:${PORT} · 저장 파일 ${DB_FILE}`));

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close(() => {
      try {
        sqlite.close();
      } catch {}
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
