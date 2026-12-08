// 자동화 전용 크롬 프로필(.profile)로 네이버에 접속해 로그인 쿠키를 갱신하고,
// .secrets/naver_cookie.txt 저장 + GitHub Secret(NAVER_COOKIE) 업데이트까지 한다.
//
// 처음 한 번은 창이 뜨면 직접 로그인한다("로그인 상태 유지" 체크).
// 이후에는 --headless 로 창 없이 돌려도 된다(작업 스케줄러용).
//
// 사용: node scripts/refresh-cookie.mjs [--headless] [--no-secret]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROFILE = path.join(ROOT, '.profile');
const SECRET_FILE = path.join(ROOT, '.secrets', 'naver_cookie.txt');
const REPO = 'kusc-hsbg/cafe-grass';
const GH_USER = 'kusc-hsbg';
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'members.json'), 'utf8'));

const headless = process.argv.includes('--headless');
const skipSecret = process.argv.includes('--no-secret');

async function loginCookies(ctx) {
  const cs = await ctx.cookies(['https://cafe.naver.com', 'https://apis.naver.com']);
  return cs.filter((c) => c.name === 'NID_AUT' || c.name === 'NID_SES');
}

async function isCafeMember(page) {
  return page.evaluate(async (cafeId) => {
    try {
      const r = await fetch(
        `https://apis.naver.com/cafe-web/cafe2/CafeMemberInfo.json?cafeId=${cafeId}`,
        { credentials: 'include' },
      );
      const j = await r.json();
      return JSON.stringify(j).includes('"memberid"') || JSON.stringify(j).includes('"memberId"');
    } catch {
      return false;
    }
  }, CONFIG.cafeId);
}

const ctx = await chromium.launchPersistentContext(PROFILE, {
  channel: 'chrome',
  headless,
  viewport: null,
  args: ['--disable-blink-features=AutomationControlled'],
});
const page = ctx.pages()[0] ?? (await ctx.newPage());

try {
  await page.goto(CONFIG.cafeUrl, { waitUntil: 'domcontentloaded' });
  let cookies = await loginCookies(ctx);

  if (cookies.length < 2) {
    if (headless) {
      throw new Error('로그인이 풀려 있습니다. "쿠키갱신.bat"을 창 모드로 실행해 다시 로그인하세요.');
    }
    console.log('브라우저 창에서 네이버에 로그인하세요. ("로그인 상태 유지" 체크) 최대 5분 대기합니다…');
    await page.goto(
      'https://nid.naver.com/nidlogin.login?url=' + encodeURIComponent(CONFIG.cafeUrl),
      { waitUntil: 'domcontentloaded' },
    );
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(2000);
      cookies = await loginCookies(ctx);
      if (cookies.length >= 2) break;
    }
    if (cookies.length < 2) throw new Error('5분 안에 로그인이 확인되지 않았습니다.');
    await page.goto(CONFIG.cafeUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    cookies = await loginCookies(ctx);
  }

  if (!(await isCafeMember(page))) {
    console.warn('경고: 이 계정이 카페 회원으로 확인되지 않습니다. 회원 계정으로 로그인했는지 확인하세요.');
  }

  const cookieStr = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
  fs.writeFileSync(SECRET_FILE, cookieStr);
  const persistent = cookies.every((c) => c.expires > 0);
  console.log(`쿠키 저장 완료 (${persistent ? '로그인 상태 유지 쿠키' : '세션 쿠키 — "로그인 상태 유지"를 체크하면 더 오래갑니다'})`);

  if (!skipSecret) {
    // 여러 gh 계정이 로그인돼 있어도 저장소 소유 계정의 토큰으로 설정한다.
    const token = execFileSync('gh', ['auth', 'token', '--user', GH_USER], { encoding: 'utf8' }).trim();
    execFileSync('gh', ['secret', 'set', 'NAVER_COOKIE', '--repo', REPO], {
      input: cookieStr,
      env: { ...process.env, GH_TOKEN: token },
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    console.log(`GitHub Secret NAVER_COOKIE 갱신 완료 (${REPO})`);
    // 새 쿠키로 바로 수집·배포 한 번 실행
    execFileSync('gh', ['workflow', 'run', 'update.yml', '--repo', REPO], {
      env: { ...process.env, GH_TOKEN: token },
      stdio: 'inherit',
    });
    console.log('GitHub 수집·배포를 시작했습니다.');
  }
} catch (e) {
  const closed = /has been closed/.test(e.message);
  console.error('실패:', closed ? '로그인 전에 브라우저 창이 닫혔습니다. 다시 실행해 창을 닫지 말고 로그인하세요.' : e.message);
  process.exitCode = 1;
} finally {
  await ctx.close();
}
