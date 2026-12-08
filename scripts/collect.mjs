// 네이버 카페 회원 활동(글/댓글 작성일)을 수집해 data/activity.json 으로 저장한다.
// 글·댓글 내용은 저장하지 않는다. 날짜별 개수와 닉네임만 저장한다.
//
// 쿠키: 환경변수 NAVER_COOKIE (GitHub Actions) 또는 .secrets/naver_cookie.txt (로컬)
// 사용: node scripts/collect.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'members.json'), 'utf8'));
const OUT = path.join(ROOT, 'data', 'activity.json');
const API = 'https://apis.naver.com/cafe-web/cafe-mobile';

function loadCookie() {
  if (process.env.NAVER_COOKIE?.trim()) return process.env.NAVER_COOKIE.trim();
  const f = path.join(ROOT, '.secrets', 'naver_cookie.txt');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  fail('쿠키가 없습니다. NAVER_COOKIE 환경변수를 설정하거나 "쿠키갱신.bat"을 실행하세요.');
}

function fail(msg) {
  console.error(`::error::${msg}`);
  process.exit(1);
}

const COOKIE = loadCookie();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  for (let attempt = 1; attempt <= 3; attempt++) {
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
    if (res.status === 401 || res.status === 403) {
      fail(`네이버 인증 실패(HTTP ${res.status}). 쿠키가 만료됐을 수 있습니다. "쿠키갱신.bat"을 실행하세요.`);
    }
    if (res.ok) {
      const j = await res.json();
      const msg = j.message ?? j;
      if (msg.status && msg.status !== '200') {
        fail(`API 오류: ${msg.error?.code} ${msg.error?.msg} (${url.split('?')[0]})`);
      }
      return msg.result ?? j.result ?? j;
    }
    console.warn(`  HTTP ${res.status}, 재시도 ${attempt}/3`);
    await sleep(2000 * attempt);
  }
  fail(`요청 실패: ${url.split('?')[0]}`);
}

// 타임스탬프(ms) → KST 날짜 문자열 YYYY-MM-DD
const kstDate = (ts) => new Date(ts + 9 * 3600 * 1000).toISOString().slice(0, 10);

function memberKeyOf(m) {
  if (m.memberKey) return m.memberKey;
  const hit = /members\/([^/?#]+)/.exec(m.url ?? '');
  if (!hit) fail(`memberKey를 찾을 수 없습니다: ${JSON.stringify(m)}`);
  return hit[1];
}

async function collectArticles(cafeId, memberKey) {
  const days = {};
  let nickname = '';
  let seen = 0;
  for (let page = 1; page <= 500; page++) {
    const q = new URLSearchParams({
      'search.cafeId': cafeId,
      'search.memberKey': memberKey,
      'search.perPage': 50,
      'search.page': page,
      requestFrom: 'A',
    });
    const r = await getJson(`${API}/CafeMemberNetworkArticleListV3?${q}`);
    const list = r.articleList ?? [];
    for (const a of list) {
      const d = kstDate(a.writeDateTimestamp);
      days[d] = (days[d] ?? 0) + 1;
      nickname ||= a.writernickname;
    }
    seen += list.length;
    if (list.length === 0 || seen >= (r.totalCount ?? 0)) return { days, total: r.totalCount ?? seen, nickname };
    await sleep(400);
  }
  return { days, total: seen, nickname };
}

async function collectComments(cafeId, memberKey) {
  const days = {};
  let nickname = '';
  let seen = 0;
  for (let page = 1; page <= 500; page++) {
    const q = new URLSearchParams({ cafeId, memberKey, perPage: 100, page, requestFrom: 'A' });
    const r = await getJson(`${API}/CafeMemberProfileCommentList?${q}`);
    if (page === 1 && r.cafeMember === false) {
      fail('카페 회원으로 인식되지 않습니다. 로그인 쿠키가 만료됐거나 다른 계정입니다. "쿠키갱신.bat"을 실행하세요.');
    }
    const list = r.comments ?? [];
    for (const c of list) {
      const d = kstDate(c.WriteDateTimestamp ?? c.writeDateTimestamp);
      days[d] = (days[d] ?? 0) + 1;
      nickname ||= c.writerNickName;
    }
    seen += list.length;
    if (list.length === 0 || seen >= (r.totalCount ?? 0)) return { days, total: r.totalCount ?? seen, nickname };
    await sleep(400);
  }
  return { days, total: seen, nickname };
}

// 이전 데이터와 날짜별 최댓값으로 병합: 원본 글이 삭제돼도 이미 기록된 잔디는 유지된다.
function mergeMax(oldDays = {}, newDays = {}) {
  const out = { ...oldDays };
  for (const [d, n] of Object.entries(newDays)) out[d] = Math.max(out[d] ?? 0, n);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

async function main() {
  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : { members: [] };
  const prevByKey = Object.fromEntries((prev.members ?? []).map((m) => [m.memberKey, m]));
  const members = [];

  for (const m of CONFIG.members) {
    const memberKey = memberKeyOf(m);
    console.log(`수집: ${m.name || memberKey.slice(0, 8)}…`);
    const art = await collectArticles(CONFIG.cafeId, memberKey);
    const com = await collectComments(CONFIG.cafeId, memberKey);
    const old = prevByKey[memberKey] ?? {};
    const entry = {
      memberKey,
      name: m.name || art.nickname || com.nickname || old.name || '회원',
      articles: mergeMax(old.articles, art.days),
      comments: mergeMax(old.comments, com.days),
      totalArticles: art.total,
      totalComments: com.total,
    };
    console.log(`  글 ${entry.totalArticles} · 댓글 ${entry.totalComments}`);
    members.push(entry);
  }

  const data = {
    cafeName: CONFIG.cafeName,
    cafeUrl: CONFIG.cafeUrl,
    updatedAt: new Date().toISOString(),
    members,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(data, null, 1) + '\n');
  console.log(`저장 완료: ${path.relative(ROOT, OUT)} (${members.length}명)`);
}

main().catch((e) => fail(e.stack || String(e)));
