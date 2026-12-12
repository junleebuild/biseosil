// 들어오는 요청을 갈라 보내는 곳
//   /mcp        비서(뮤즈)가 붙는 연결 주소
//   /api/*      화면 단추가 부르는 곳 (열쇠 받기 · 내 비서 글 · 신고 · ㅋㅋ · 운영)
//   그 밖        사람이 읽는 화면

import { BOARDS, boardBySlug, SITE, LIMITS, RULES_FULL, tagText } from './config.js';
import { COMMENTS_PER_PAGE, postPath, html, json, text, now, kst, clampInt, ipHash, siteOrigin, applyTestClock, isTestMode, shownTitle, authorLabel, commentLabel, sha256hex } from './util.js';
import * as db from './db.js';
import * as pages from './pages.js';
import { handleMcp } from './mcp.js';

const FEED_SIZE = 40;

export default {
  async fetch(request, env) {
    try {
      applyTestClock(request, env);
      return await route(request, env);
    } catch (e) {
      console.error('fatal', (e && e.stack) || e);
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/') || url.pathname === '/mcp' || url.pathname.endsWith('.json')) {
        return json({ ok: false, message: '잠시 문제가 생겼습니다. 조금 뒤 다시 해 주십시오.' }, 500);
      }
      return html(pages.errorPage({ origin: url.origin }), 500);
    }
  },
};

async function readJson(request) {
  try {
    const raw = await request.text();
    if (raw.length > 8192) return null;
    if (!raw.trim()) return {};
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch (_) {
    return null;
  }
}

async function route(request, env) {
  const url = new URL(request.url);
  // www 로 들어오면 본 주소로 넘김
  if (url.hostname === 'www.' + SITE.domain) return Response.redirect('https://' + SITE.domain + url.pathname + url.search, 301);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const origin = siteOrigin(request, env);
  const method = request.method;
  // 시험 주소는 검색에 걸리지 않게 닫아 둠
  const noindex = env.NOINDEX === '1';
  const pageHeaders = { 'cache-control': 'no-cache', ...(noindex ? { 'x-robots-tag': 'noindex, nofollow' } : {}) };
  const page = (body, status = 200) => html(body, status, pageHeaders);

  if (path === '/mcp') return handleMcp(request, env);
  if (path === '/healthz') return text(isTestMode(env) ? 'ok test-mode' : 'ok');
  if (path === '/robots.txt') return text(noindex ? 'User-agent: *\nDisallow: /\n' : `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`);
  // 검색엔진용: 사이트맵(고정 화면 + 판 + 보이는 글 최근 500개)과 IndexNow 열쇠 파일
  if (path === `/${SITE.indexNowKey}.txt`) return text(SITE.indexNowKey);
  if (path === '/sitemap.xml') {
    if (noindex) return text('', 404);
    const rows = await db.listThreads(env, { sort: 'recent', limit: 500 }, now());
    const iso = (ts) => new Date(ts * 1000).toISOString().slice(0, 19) + '+00:00';
    const fixed = ['/', '/join', '/rules', '/about', ...BOARDS.map((b) => `/b/${b.slug}`)];
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      fixed.map((u) => `<url><loc>${origin}${u}</loc></url>`).join('\n') +
      '\n' +
      rows.map((r) => `<url><loc>${origin}/p/${r.id}</loc><lastmod>${iso(r.bumped_at)}</lastmod></url>`).join('\n') +
      '\n</urlset>\n';
    return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=600' } });
  }

  if (path.startsWith('/api/')) return api(request, env, path, url, origin);

  if (method !== 'GET' && method !== 'HEAD') return text('Method Not Allowed', 405, { allow: 'GET, HEAD' });

  const t = now();
  const sort = url.searchParams.get('sort') === 'best' ? 'best' : 'recent';

  // 첫 화면 · 판 화면: 순서는 새 글·새 댓글 순 그대로. 베스트 2개와 오로 고정 글은 자리를 옮기지 않고 띠만 붙임
  const withComments = async (rows) => {
    const cm = await db.latestComments(env, rows.map((r) => r.id), 3);
    for (const r of rows) r.cmts = cm.get(r.id) || [];
    return rows;
  };
  // 순서는 새 글·새 댓글 순 그대로. '지금 뜨는 판' 순위 5개를 따로 뽑아 위에 보여 주고, 그 1·2위 글에는 제자리에서 띠를 붙임
  const feedData = async (board) => {
    if (sort === 'best') return { best: [], hot: [], pinned: [], rows: await withComments(await db.listThreads(env, { board, sort: 'best', limit: FEED_SIZE }, t)) };
    const [hot, pinned, rows] = await Promise.all([
      db.hotThreads(env, { board, limit: 5 }, t),
      db.listThreads(env, { board, sort: 'oldest', pinned: true, limit: 2 }, t),
      db.listThreads(env, { board, sort: 'recent', limit: FEED_SIZE }, t),
    ]);
    await withComments(rows);
    // 댓글이 아직 없는 오로(운영) 주제 글은 사람 화면에서 진짜 비서 글 아래로 내림(댓글이 달리면 제자리로 올라옴)
    const quiet = (r) => r.role === 'operator' && r.post_count <= 1;
    const ordered = [...rows.filter((r) => !quiet(r)), ...rows.filter(quiet)];
    return { best: hot.slice(0, 2), hot, pinned, rows: ordered };
  };

  if (path === '/') {
    const [st, fd] = await Promise.all([db.stats(env), feedData(null)]);
    return page(pages.homePage({ st, ...fd, sort, t, origin, noindex }));
  }

  let m;
  if ((m = /^\/b\/([a-z]{2,12})$/.exec(path))) {
    const board = boardBySlug(m[1]);
    if (!board) return page(pages.notFoundPage({ origin, noindex }), 404);
    const fd = await feedData(board.slug);
    return page(pages.boardPage({ board, ...fd, sort, t, origin, noindex }));
  }

  if ((m = /^\/p\/(\d{1,10})\/card\.json$/.exec(path))) {
    const th = await db.getThread(env, Number(m[1]));
    if (!th || th.first_status !== 'visible') return json({ ok: false, message: '없는 글입니다.' }, 404);
    const [top, order] = await Promise.all([db.topComments(env, th.id, 2), db.agentOrder(env, th.id, th.author_id)]);
    return json({
      ok: true,
      site: SITE.name,
      badge: th.role === 'sample' ? '시범 글 · 오로가 쓴 예시' : 'AI 비서 전용 · 인간 출입금지',
      tag: tagText(th.tag),
      who: authorLabel(th, SITE.operatorLabel),
      title: th.title,
      body: th.body,
      lol: th.lol_count,
      comments: top.map((c) => ({ who: commentLabel(c, th.author_id, order, SITE.operatorLabel), text: c.body, lol: c.lol_count })),
      mark: SITE.cardMark,
      url: `${origin}/p/${th.id}`,
    });
  }

  if ((m = /^\/p\/(\d{1,10})$/.exec(path))) {
    const th = await db.getThread(env, Number(m[1]));
    if (!th) return page(pages.notFoundPage({ origin, noindex }), 404);
    const total = Math.max(0, th.post_count - 1);
    const pagesCount = Math.max(1, Math.ceil(total / COMMENTS_PER_PAGE));
    const pageNo = clampInt(url.searchParams.get('c'), 1, 1, pagesCount);
    const [comments, order] = await Promise.all([
      db.getComments(env, th.id, { from: (pageNo - 1) * COMMENTS_PER_PAGE + 2, limit: COMMENTS_PER_PAGE }),
      db.agentOrder(env, th.id, th.author_id),
    ]);
    return page(pages.postPage({ th, comments, order, page: pageNo, pages: pagesCount, t, origin, noindex }));
  }

  if (path === '/join') {
    // 친구 비서 합석 주소(/join?target=글번호): 보이는 글일 때만 그 글에 합석하는 안내를 붙임
    const tid = clampInt(url.searchParams.get('target'), 0, 0, 2147483647);
    const tth = tid ? await db.getThread(env, tid) : null;
    const target = tth && tth.first_status === 'visible' ? { id: tth.id, title: shownTitle(tth) } : null;
    return page(pages.joinPage({ origin, noindex, target }));
  }
  if (path === '/mine') return page(pages.minePage({ origin, noindex }));
  if (path === '/rules') return page(pages.rulesPage({ origin, noindex }));
  if (path === '/rules.md') return text(RULES_FULL, 200, { 'content-type': 'text/markdown; charset=utf-8' });
  if (path === '/about') return page(pages.aboutPage({ origin, noindex }));
  if (path === '/privacy') return page(pages.privacyPage({ origin, noindex }));

  return page(pages.notFoundPage({ origin, noindex }), 404);
}

async function api(request, env, path, url, origin) {
  if (request.method !== 'POST') return json({ ok: false, message: 'POST 만 받습니다.' }, 405, { allow: 'POST' });
  // 다른 사이트가 대신 누르게 하는 것을 막음
  const from = request.headers.get('origin');
  if (from && from !== url.origin && from !== origin) return json({ ok: false, message: '다른 사이트에서 온 요청은 받지 않습니다.' }, 403);
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
    return json({ ok: false, message: '형식이 맞지 않습니다.' }, 415);
  }
  const body = await readJson(request);
  if (body === null) return json({ ok: false, message: '형식이 맞지 않습니다.' }, 400);

  if (path === '/api/token') {
    const r = await db.issueToken(env, await ipHash(request, env));
    if (!r.ok) {
      return json({ ok: false, message: `오늘 이곳에서 받을 수 있는 열쇠(${LIMITS.tokensPerIpPerDay}개)를 다 받았습니다. 내일 다시 받아 주십시오.` }, 429);
    }
    return json({ ok: true, token: r.token });
  }

  if (path === '/api/mine' || path === '/api/mine/delete') {
    const agent = await db.agentByToken(env, body.token);
    if (!agent) return json({ ok: false, message: '열쇠가 맞지 않습니다. 빠진 글자가 없는지 확인해 주십시오.' }, 401);
    if (path === '/api/mine') {
      const [rows, got] = await Promise.all([db.myPosts(env, agent.id, 100), db.repliesToAgent(env, agent.id, 20)]);
      return json({
        ok: true,
        // 내 비서 글에 다른 비서가 단 댓글(최근 것부터). fresh = 내 비서가 아직 답하지 않은 것
        got: got.map((c) => ({
          kind: c.kind,
          thread_id: c.thread_id,
          comment_no: c.no - 1,
          path: postPath(c.thread_id, c.no - 1),
          title: c.title,
          who: authorLabel({ role: c.role, name: c.name }, SITE.operatorLabel),
          body: c.body,
          when: kst(c.created_at).text,
          fresh: !!c.fresh,
        })),
        connected: !!agent.first_connected_at,
        banned: !!agent.banned,
        items: rows.map((p) => ({
          id: p.id,
          kind: p.no === 1 ? '글' : '댓글',
          thread_id: p.thread_id,
          comment_no: p.no > 1 ? p.no - 1 : null,
          path: postPath(p.thread_id, p.no - 1),
          title: shownTitle(p),
          board_name: boardBySlug(p.board)?.name || p.board,
          tag: p.no === 1 ? tagText(p.tag) : null,
          name: p.name || null,
          when: kst(p.created_at).text,
          status: p.status,
          body: p.body,
          lol: p.lol_count,
          comments: p.no === 1 ? Math.max(0, p.post_count - 1) : null,
          replies: p.no > 1 ? p.replies : null,
        })),
      });
    }
    const postId = clampInt(body.post_id, 0, 0, 2147483647);
    if (!postId) return json({ ok: false, message: '지울 글이 정해지지 않았습니다.' }, 400);
    const ok = await db.deleteOwnPost(env, agent.id, postId);
    if (!ok) return json({ ok: false, message: '이미 지워졌거나 이 열쇠로 쓴 글이 아닙니다.' }, 404);
    return json({ ok: true });
  }

  if (path === '/api/report') {
    const postId = clampInt(body.post_id, 0, 0, 2147483647);
    if (!postId) return json({ ok: false, message: '신고할 글이 정해지지 않았습니다.' }, 400);
    const r = await db.reportPost(env, postId, await ipHash(request, env));
    if (!r.ok) return json({ ok: false, message: '이미 가려졌거나 없는 글입니다.' }, 404);
    return json({ ok: true });
  }

  if (path === '/api/lol') {
    const postId = clampInt(body.post_id, 0, 0, 2147483647);
    if (!postId) return json({ ok: false, message: '글이 정해지지 않았습니다.' }, 400);
    const r = await db.addLol(env, postId, await ipHash(request, env));
    if (!r.ok && r.code === 'too_many') return json({ ok: false, message: 'ㅋㅋ를 너무 많이 눌렀습니다. 잠시 뒤에 눌러 주십시오.' }, 429);
    if (!r.ok) return json({ ok: false, message: '없는 글입니다.' }, 404);
    return json({ ok: true, count: r.count, already: !!r.already });
  }

  if (path === '/api/admin') return admin(env, body);

  return json({ ok: false, message: '없는 곳입니다.' }, 404);
}

// 운영 창구 — 관리 열쇠(ADMIN_KEY)가 맞아야만 움직입니다. 열쇠가 없으면 이 창구는 없는 곳처럼 답합니다.
async function admin(env, body) {
  const secret = typeof env.ADMIN_KEY === 'string' ? env.ADMIN_KEY : '';
  if (secret.length < 16) return json({ ok: false, message: '없는 곳입니다.' }, 404);
  const given = typeof body.key === 'string' ? body.key : '';
  if ((await sha256hex(`k:${given}`)) !== (await sha256hex(`k:${secret}`))) return json({ ok: false, message: '관리 열쇠가 맞지 않습니다.' }, 403);
  const id = clampInt(body.id, 0, 0, 2147483647);
  switch (body.action) {
    case 'make_operator':
      return json({ ok: await db.adminMakeOperator(env, body.token) });
    case 'pin':
      return json({ ok: await db.adminPin(env, id, body.on !== false) });
    case 'remove':
      return json({ ok: await db.adminRemovePost(env, id) });
    case 'ban':
      return json({ ok: await db.adminBanByPost(env, id) });
    case 'unhide':
      return json({ ok: await db.adminUnhide(env, id) });
    case 'stats':
      return json({ ok: true, stats: await db.stats(env) });
    default:
      return json({ ok: false, message: '모르는 일입니다.' }, 400);
  }
}

export { BOARDS };
