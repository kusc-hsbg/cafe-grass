// 네이버 카페 전체 회원의 활동(글/댓글 작성일)을 수집해 data/ 에 저장한다.
//
// 수집 기간: "올해 1월 1일"과 "오늘부터 365일 전" 중 더 이른 날부터 (올해 + 최근 1년).
// 기간 밖 기록은 저장하지 않고, 지나간 기록은 매일 잘라 낸다.
//
// 일반 회원 권한으로 읽을 수 있는 것만 쓴다.
//   1) 전체글 목록   → 글 작성자·작성일, 글마다 댓글 수
//   2) 글별 댓글 목록 → 댓글 수가 바뀐 글만, 새 댓글의 작성자·작성일
// (회원별 댓글 목록 API 는 매니저·스탭 전용이라 쓰지 않는다)
//
// 평일에는 기간 안의 글 목록만 훑고, 기간 전에 쓰였지만 최근 댓글이 달리는 글(watch)은 따로 확인한다.
// 일요일(한국 시간)과 첫 실행에는 전체글 목록을 끝까지 훑어 오래된 글의 새 댓글도 찾는다.
//
// 공개 데이터에는 닉네임·memberKey·글/댓글 내용을 평문으로 남기지 않는다.
//   data/index.json  : { sha256(정규화된 닉네임) → 회원 파일 id }
//   data/m/{id}.json : 회원 한 명의 날짜별 글/댓글 수 (id = sha256(memberKey) 앞 16자)
//   data/cafe.json   : 카페 전체 날짜별 합계 + 전신갑주 단계별 회원 수
// 수집 진행 상태는 .cache/state.json (커밋하지 않음, Actions 에서는 actions/cache 로 유지).
// 상태가 없으면 자동으로 전체 수집한다.
//
// 쿠키: 환경변수 NAVER_COOKIE (Actions) 또는 .secrets/naver_cookie.txt (로컬)
// 사용: node scripts/collect.mjs [--full] [--summary]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'members.json'), 'utf8'));
const CAFE = CONFIG.cafeId;
const DATA = path.join(ROOT, 'data');
const STATE_FILE = path.join(ROOT, '.cache', 'state.json');
const DELAY = 300;

const fail = (msg) => {
  console.error(`::error::${msg}`);
  process.exit(1);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
// 사이트(index.html)와 같은 규칙이어야 한다.
const normNick = (n) => n.normalize('NFC').replace(/\s+/g, '').toLowerCase();
const nickHash = (n) => sha(`cafe-grass:${CAFE}:${normNick(n)}`);
const memberId = (key) => sha(`cafe-grass-member:${CAFE}:${key}`).slice(0, 16);
const KST = 9 * 3600 * 1000;
const kstDate = (ts) => new Date(ts + KST).toISOString().slice(0, 10);

// 수집 시작일 (KST): 올해 1월 1일과 365일 전 중 더 이른 날
const TODAY = kstDate(Date.now());
const SINCE = [`${TODAY.slice(0, 4)}-01-01`, kstDate(Date.now() - 365 * 86400000)].sort()[0];
const SINCE_TS = Date.parse(`${SINCE}T00:00:00+09:00`);

const readJson = (f, dflt) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : dflt);
const writeJson = (f, v) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(v) + '\n');
};
const addDays = (a = {}, b = {}) => {
  const out = { ...a };
  for (const [d, n] of Object.entries(b)) out[d] = (out[d] ?? 0) + n;
  return out;
};
const maxDays = (a = {}, b = {}) => {
  const out = { ...a };
  for (const [d, n] of Object.entries(b)) out[d] = Math.max(out[d] ?? 0, n);
  return out;
};
// 기간 안의 날짜만 남기고 정렬
const trimDays = (o = {}) => Object.fromEntries(Object.entries(o).filter(([d, n]) => d >= SINCE && n > 0).sort(([a], [b]) => a.localeCompare(b)));
const sumDays = (o = {}) => Object.values(o).reduce((a, b) => a + b, 0);

// ── 전신갑주 규칙 (index.html 과 같아야 함) ─────────────────────────────
const RULES = {
  routineMin: 3, // 하루 글+댓글 3개 이상 → 루틴 완료
  pieces: [
    { need: 7, type: 'routine' },   // 진리의 허리띠
    { need: 14, type: 'routine' },  // 의의 호심경
    { need: 21, type: 'routine' },  // 평안의 복음의 신
    { need: 30, type: 'routine' },  // 믿음의 방패
    { need: 50, type: 'routine' },  // 구원의 투구
    { need: 150, type: 'active' },  // 성령의 검 (활동한 날 누적)
  ],
};
function armorCount(member) {
  const vals = Object.values(addDays(member.articles, member.comments)).filter((n) => n > 0);
  const routine = vals.filter((n) => n >= RULES.routineMin).length;
  return RULES.pieces.filter((p) => (p.type === 'routine' ? routine : vals.length) >= p.need).length;
}

// 기간 지난 기록 잘라내기 + 카페 전체 합계 + 전신갑주 단계별 회원 수
function writeSummary() {
  const cafeDays = {};
  const armorDist = Array(RULES.pieces.length + 1).fill(0);
  const dir = path.join(DATA, 'm');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  let members = 0;
  for (const f of files) {
    const file = path.join(dir, f);
    const d = readJson(file, {});
    const articles = trimDays(d.articles);
    const comments = trimDays(d.comments);
    if (!Object.keys(articles).length && !Object.keys(comments).length) {
      fs.rmSync(file);
      continue;
    }
    const m = { articles, comments, totalArticles: sumDays(articles), totalComments: sumDays(comments) };
    writeJson(file, m);
    for (const src of [articles, comments]) for (const [k, n] of Object.entries(src)) cafeDays[k] = (cafeDays[k] ?? 0) + n;
    armorDist[armorCount(m)]++;
    members++;
  }
  // 기록이 남은 회원만 닉네임으로 찾을 수 있게 한다
  const indexFile = path.join(DATA, 'index.json');
  const index = Object.fromEntries(Object.entries(readJson(indexFile, {})).filter(([, id]) => fs.existsSync(path.join(dir, `${id}.json`))));
  writeJson(indexFile, index);
  writeJson(path.join(DATA, 'cafe.json'), {
    cafeId: CAFE,
    cafeName: CONFIG.cafeName,
    cafeUrl: CONFIG.cafeUrl,
    updatedAt: new Date().toISOString(),
    since: SINCE,
    memberCount: members,
    armorDist,
    days: trimDays(cafeDays),
  });
  console.log(`요약: 기간 ${SINCE}~ · 회원 ${members}명 · 갑주 단계별 ${armorDist.join('/')}`);
}

// ── 네이버 요청 ───────────────────────────────────────────────────────
let COOKIE = '';
let requests = 0;
async function getJson(url, { soft = false } = {}) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    requests++;
    const res = await fetch(url, {
      headers: {
        Cookie: COOKIE,
        Referer: 'https://cafe.naver.com/',
        Origin: 'https://cafe.naver.com',
        Accept: 'application/json, text/plain, */*',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    });
    // 권한이 제한된 게시판 글은 401/403 이 날 수 있어 soft 요청은 오류로 돌려준다
    if ((res.status === 401 || res.status === 403) && soft) return { __error: `HTTP ${res.status}`, auth: true };
    if (res.status === 401 || res.status === 403) {
      fail(`네이버 인증 실패(HTTP ${res.status}). 쿠키가 만료됐을 수 있습니다. "쿠키갱신.bat"을 실행하세요.`);
    }
    if (res.ok) {
      const j = await res.json();
      const msg = j.message ?? j;
      if (msg.status && msg.status !== '200') return { __error: `${msg.error?.code} ${msg.error?.msg}` };
      return msg.result ?? j.result ?? j;
    }
    if (res.status === 404) return { __error: 'HTTP 404' };
    console.warn(`  HTTP ${res.status}, 재시도 ${attempt}/4`);
    await sleep(3000 * attempt);
  }
  return { __error: `요청 실패 ${url.split('?')[0]}` };
}

// 전체글 목록(최신순). scanAll 이 아니면 수집 시작일보다 오래된 글이 나오면 멈춘다.
async function crawlArticleList(scanAll) {
  const articles = []; // { id, key, nick, ts, cc }
  for (let page = 1; page <= 5000; page++) {
    const q = new URLSearchParams({ page, pageSize: 50, sortBy: 'TIME', viewType: 'L' });
    const r = await getJson(`https://apis.naver.com/cafe-web/cafe-boardlist-api/v1/cafes/${CAFE}/menus/0/articles?${q}`);
    if (r.__error) fail(`전체글 목록 오류: ${r.__error}`);
    if (page === 1) console.log(`전체글 ${r.pageInfo?.totalArticleCount?.toLocaleString() ?? '?'}개 · ${scanAll ? '전체 확인' : `${SINCE} 이후만 확인`}`);
    const list = r.articleList ?? [];
    let reachedOld = false;
    for (const { type, item } of list) {
      if (type !== 'ARTICLE' || !item?.writerInfo?.memberKey) continue;
      if (item.writeDateTimestamp < SINCE_TS) reachedOld = true;
      articles.push({ id: item.articleId, key: item.writerInfo.memberKey, nick: item.writerInfo.nickName, ts: item.writeDateTimestamp, cc: item.commentCount ?? 0 });
    }
    if (page % 100 === 0) console.log(`  ${page}페이지…`);
    if (list.length === 0 || (!scanAll && reachedOld)) break;
    await sleep(DELAY);
  }
  return articles;
}

// 글 하나의 댓글: 최신순으로 읽다가 이미 본 댓글(lastCid)이나 수집 시작일 이전 댓글을 만나면 멈춘다
async function crawlArticleComments(articleId, lastCid) {
  const found = []; // { key, nick, ts }
  let maxCid = lastCid, newestTs = 0;
  for (let page = 1; page <= 500; page++) {
    const r = await getJson(`https://apis.naver.com/cafe-web/cafe-articleapi/v2/cafes/${CAFE}/articles/${articleId}/comments/pages/${page}?requestFrom=A&orderBy=desc`, { soft: true });
    if (r.__error) return { found, maxCid, newestTs, error: r.__error, auth: r.auth };
    const items = r.comments?.items ?? [];
    let stop = false;
    for (const c of items) {
      if (c.id <= lastCid || c.updateDate < SINCE_TS) { stop = true; continue; }
      maxCid = Math.max(maxCid, c.id);
      newestTs = Math.max(newestTs, c.updateDate);
      if (c.isDeleted || !c.writer?.memberKey) continue;
      found.push({ key: c.writer.memberKey, nick: c.writer.nick, ts: c.updateDate });
    }
    if (stop || !r.hasNext || items.length === 0) break;
    await sleep(DELAY);
  }
  return { found, maxCid, newestTs };
}

async function main() {
  if (process.argv.includes('--summary')) return writeSummary();

  COOKIE = (() => {
    if (process.env.NAVER_COOKIE?.trim()) return process.env.NAVER_COOKIE.trim();
    const f = path.join(ROOT, '.secrets', 'naver_cookie.txt');
    if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
    fail('쿠키가 없습니다. NAVER_COOKIE 환경변수를 설정하거나 "쿠키갱신.bat"을 실행하세요.');
  })();

  const saved = readJson(STATE_FILE, null);
  const full = process.argv.includes('--full') || !saved || saved.version !== 2;
  const sunday = new Date(Date.now() + KST).getUTCDay() === 0;
  const scanAll = full || sunday;
  // state.articles: { articleId: [댓글 수, 마지막으로 본 댓글 id, 마지막 댓글 시각] }
  // state.nicks: { memberKey: [닉네임…] }
  const st = full ? { version: 2, articles: {}, nicks: {} } : saved;
  console.log(`수집 기간 ${SINCE} ~ ${TODAY} · ${full ? '전체 수집' : scanAll ? '주간 전체 확인' : '변경분 수집'}`);

  const fresh = {}; // memberKey → { articles: {date:n}, comments: {date:n} }
  const bump = (key, kind, ts) => {
    if (ts < SINCE_TS) return;
    const m = (fresh[key] ??= { articles: {}, comments: {} });
    const d = kstDate(ts);
    m[kind][d] = (m[kind][d] ?? 0) + 1;
  };
  const rememberNick = (key, nick) => {
    if (!nick) return;
    const list = (st.nicks[key] ??= []);
    if (!list.includes(nick)) list.push(nick);
  };

  // 1) 글 목록. 처음 보는 글만 작성 기록으로 세고, 댓글 수가 바뀐 글을 골라 둔다.
  const list = await crawlArticleList(scanAll);
  const listed = new Set();
  let newArticles = 0;
  const toCheck = new Set();
  for (const a of list) {
    listed.add(a.id);
    const known = st.articles[a.id];
    if (!known) {
      if (a.ts >= SINCE_TS) { rememberNick(a.key, a.nick); bump(a.key, 'articles', a.ts); newArticles++; }
      st.articles[a.id] = [0, 0, 0];
    }
    if (a.cc > 0 && st.articles[a.id][0] !== a.cc) toCheck.add(a.id);
    st.articles[a.id][0] = a.cc;
  }
  // 평일: 이번 목록에 안 나온 오래된 글 중 기간 안에 댓글이 달렸던 글도 확인
  if (!scanAll) {
    for (const [id, rec] of Object.entries(st.articles)) if (!listed.has(+id) && rec[2] >= SINCE_TS) toCheck.add(+id);
  }
  console.log(`확인한 글 ${list.length}개 · 새 글 ${newArticles}개 · 댓글 확인할 글 ${toCheck.size}개`);

  // 2) 댓글 읽기
  let newComments = 0, errors = 0, authStreak = 0, i = 0;
  for (const id of toCheck) {
    i++;
    const rec = st.articles[id];
    const r = await crawlArticleComments(id, rec[1]);
    if (r.error) { errors++; if (!r.auth) rec[0] = -1; } // 일시 오류는 다음에 다시 시도, 권한 없는 글은 건너뜀
    authStreak = r.auth ? authStreak + 1 : 0;
    if (authStreak >= 20) fail('댓글 조회가 연속 20번 인증 실패했습니다. 쿠키가 만료됐을 수 있습니다. "쿠키갱신.bat"을 실행하세요.');
    for (const c of r.found) {
      rememberNick(c.key, c.nick);
      bump(c.key, 'comments', c.ts);
      newComments++;
    }
    rec[1] = r.maxCid;
    rec[2] = Math.max(rec[2], r.newestTs);
    if (i % 100 === 0) console.log(`  댓글 확인 ${i}/${toCheck.size}… (새 댓글 ${newComments}개)`);
    await sleep(DELAY);
  }
  console.log(`새 댓글 ${newComments}개${errors ? ` (읽지 못한 글 ${errors}개)` : ''}`);

  // 3) 회원 파일 갱신. 전체 수집 때는 기존 기록과 최댓값 병합(삭제된 글의 잔디 유지), 변경분 수집 때는 더한다.
  const merge = full ? maxDays : addDays;
  for (const [key, add] of Object.entries(fresh)) {
    const file = path.join(DATA, 'm', `${memberId(key)}.json`);
    const prev = readJson(file, { articles: {}, comments: {} });
    writeJson(file, { articles: merge(prev.articles, add.articles), comments: merge(prev.comments, add.comments) });
  }
  const index = {};
  for (const [key, nicks] of Object.entries(st.nicks)) for (const n of nicks) index[nickHash(n)] = memberId(key);
  writeJson(path.join(DATA, 'index.json'), index);
  writeJson(STATE_FILE, st);
  // 이전 버전의 단일 파일(닉네임 평문)은 제거
  fs.rmSync(path.join(DATA, 'activity.json'), { force: true });
  writeSummary(); // 기간 지난 기록 정리 + 합계
  console.log(`완료: 요청 ${requests}회`);
}

main().catch((e) => fail(e.stack || String(e)));
