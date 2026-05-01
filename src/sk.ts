/**
 * SK브로드밴드 자동화 - myspeed.skbroadband.com SLA 속도측정
 *
 * Flow (실제 테스트를 통해 검증된 플로우):
 *   1. https://myspeed.skbroadband.com/sla/slatest/introduce.asp 접속
 *   2. "품질보증(SLA) 테스트" 버튼 클릭 (class="redbtn btntolayer") → 레이어 팝업
 *   3. 레이어에서 회선 선택 (radio button - el-radio 컴포넌트, value="0")
 *   4. "#measureBtn" 클릭 → 테스트 시작
 *   5. 5회 자동 측정 완료 대기 (각 300초 간격 → 총 ~25분)
 *   6. 결과 파싱 (SLA pass/fail)
 *   7. fail이면 "이의신청" 버튼 클릭
 *
 * 로그인 플로우:
 *   - 로그인 없이 접속 → B world/T아이디 로그인으로 리다이렉트
 *   - 로그인 후 비밀번호 변경 안내 → "다음에 하기" 클릭 (3개월 유예)
 *   - 로그인 완료 후 SLA 소개 페이지로 복귀
 */

import { Browser, BrowserContext, Page, chromium } from 'playwright';
import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { Config, DATA_DIR } from './config';
import chalk from 'chalk';

const SK_SLA_URL = 'https://myspeed.skbroadband.com/speed/speedSla.jsp';
// TEST_TIMEOUT_MIN 환경변수로 타임아웃 조절 가능 (기본 40분)
const SLA_TEST_TIMEOUT_MS = (parseInt(process.env.TEST_TIMEOUT_MIN || '0') || 40) * 60 * 1000;
const POLL_INTERVAL_MS = 15 * 1000; // 15초 — 라운드 변화를 빠르게 감지

// ─── 진행 UI 헬퍼 ────────────────────────────────────────────────

const STEPS = {
  login:   { num: 1, total: 5, label: '로그인' },
  layer:   { num: 2, total: 5, label: 'SLA 테스트 준비' },
  measure: { num: 3, total: 5, label: '속도 측정' },
  parse:   { num: 4, total: 5, label: '결과 분석' },
  action:  { num: 5, total: 5, label: '감면 처리' },
};

function stepHeader(step: { num: number; total: number; label: string }): void {
  const bar = '●'.repeat(step.num) + '○'.repeat(step.total - step.num);
  console.log(chalk.cyan(`\n  ${bar}  `) + chalk.bold(`[${step.num}/${step.total}] ${step.label}`));
}

function info(msg: string): void {
  console.log(chalk.dim(`       ${msg}`));
}

function formatElapsed(ms: number): string {
  const min = Math.floor(ms / 60000);
  const sec = Math.floor((ms % 60000) / 1000);
  return min > 0 ? `${min}분 ${sec}초` : `${sec}초`;
}

/** 측정 진행 바 (1~5회차) */
function measureProgress(round: number, total: number, elapsedMs: number): void {
  const filled = round;
  const empty = total - round;
  const bar = chalk.green('■'.repeat(filled)) + chalk.gray('□'.repeat(empty));
  const elapsed = formatElapsed(elapsedMs);
  // 커서를 줄 앞으로 이동하여 같은 줄에 덮어쓰기
  if (process.stdout.isTTY) {
    process.stdout.write(`\r       ${bar}  ${round}/${total}회 완료  ${chalk.dim(elapsed)}  `);
  } else {
    console.log(`       ${bar}  ${round}/${total}회 완료  ${elapsed}`);
  }
}

export interface SpeedTestResult {
  download_mbps: number;
  upload_mbps: number;
  ping_ms: number;
  sla_result: 'pass' | 'fail' | 'unknown';
  complaint_filed: boolean;
  complaint_result: 'success' | 'failed' | 'skipped' | 'not_applicable';
  raw_data: Record<string, unknown>;
  error: string;
}

/**
 * run() 실행 시 옵션.
 * debug=true면 headless를 강제로 off, slowMo/devtools 켜고
 * 에러 발생 시 브라우저를 사용자가 Enter 칠 때까지 닫지 않는다.
 */
export interface RunOptions {
  dryRun?: boolean;
  debug?: boolean;
}

function defaultResult(): SpeedTestResult {
  return {
    download_mbps: 0,
    upload_mbps: 0,
    ping_ms: 0,
    sla_result: 'unknown',
    complaint_filed: false,
    complaint_result: 'skipped',
    raw_data: {},
    error: '',
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


export class SKProvider {
  private config: Config;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;

  constructor(config: Config) {
    this.config = config;
  }

  async run(dryRunOrOptions: boolean | RunOptions = false): Promise<SpeedTestResult> {
    const options: RunOptions =
      typeof dryRunOrOptions === 'boolean' ? { dryRun: dryRunOrOptions } : dryRunOrOptions;
    const dryRun = options.dryRun === true;
    const debug = options.debug === true;
    const result = defaultResult();

    const headless = debug ? false : this.config.headless;
    const launchOptions = {
      headless,
      slowMo: debug ? 250 : 0,
      devtools: debug,
      args: [
        '--no-sandbox',
        '--disable-blink-features=AutomationControlled',
        '--use-fake-ui-for-media-stream',
        '--disable-web-security',
      ],
    };

    try {
      this.browser = await chromium.launch(launchOptions);
    } catch (e: unknown) {
      const err = e instanceof Error ? e : new Error(String(e));
      if (err.message.includes("Executable doesn't exist")) {
        console.log('📦 Chromium 브라우저 설치 중... (최초 1회)');
        execSync('npx playwright install chromium', { stdio: 'inherit' });
        this.browser = await chromium.launch(launchOptions);
      } else {
        throw e;
      }
    }

    this.context = await this.browser.newContext({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
        'AppleWebKit/537.36 (KHTML, like Gecko) ' +
        'Chrome/123.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 900 },
    });

    try {
      this.page = await this.context.newPage();

      stepHeader(STEPS.login);
      info('SK브로드밴드 SLA 속도측정 페이지 접속 중...');
      await this.page.goto(SK_SLA_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(1500);
      await this.handleLoginIfNeeded();
      info('로그인 단계 완료');

      stepHeader(STEPS.layer);
      info('SLA 속도측정 시작 준비...');
      await this.ensureSlaPage();
      await this.selectLineIfNeeded();
      info('준비 완료');

      stepHeader(STEPS.measure);
      info('SLA 측정 시작 (사이트 정책에 따라 약 25~30분 소요 가능)');
      await this.startMeasurement();
      await this.waitForCompletion();

      stepHeader(STEPS.parse);
      info('측정 데이터 파싱 중...');
      const parsed = await this.parseResults();
      Object.assign(result, parsed);

      stepHeader(STEPS.action);
      if (result.sla_result === 'fail' && !dryRun) {
        info('SLA 미달 → 보상/품질점검 신청 버튼 탐색...');
        const ok = await this.fileComplaint();
        result.complaint_filed = ok;
        result.complaint_result = ok ? 'success' : 'failed';
        info(ok ? '신청 완료' : '자동 신청 실패 또는 버튼 미확인');
      } else if (result.sla_result === 'fail' && dryRun) {
        info('SLA 미달 (dry-run → 신청 생략)');
        result.complaint_result = 'skipped';
      } else if (result.sla_result === 'pass') {
        info('SLA 통과 → 신청 불필요');
        result.complaint_result = 'not_applicable';
      }
    } catch (e: unknown) {
      const err = e instanceof Error ? e : new Error(String(e));
      info(chalk.red(`오류: ${err.message}`));
      result.error = err.message;
      result.sla_result = 'unknown';
      try {
        await this.page?.screenshot({ path: 'sk-error.png' });
        info('스크린샷 저장: sk-error.png');
      } catch {
        // ignore
      }
      if (debug && process.stdin.isTTY && process.stdout.isTTY) {
        await this.waitForEnter(
          chalk.yellow('\n🔍 디버그 모드: 브라우저에서 현재 상태를 확인하세요.\n') +
            chalk.dim('   확인 후 Enter를 누르면 브라우저를 닫습니다... '),
        );
      }
    } finally {
      await this.context?.close();
      await this.browser?.close();
      this.browser = null;
      this.context = null;
      this.page = null;
    }

    return result;
  }

  private waitForEnter(prompt: string): Promise<void> {
    return new Promise((resolve) => {
      if (!process.stdin.isTTY) {
        resolve();
        return;
      }
      process.stdout.write(prompt);
      const onData = () => {
        process.stdin.removeListener('data', onData);
        process.stdin.pause();
        resolve();
      };
      process.stdin.resume();
      process.stdin.once('data', onData);
    });
  }

  private async handleLoginIfNeeded(): Promise<void> {
    const page = this.page!;
    const { id, password } = this.config.credentials;
    if (!id || !password) {
      throw new Error('SK브로드밴드/T아이디 계정 정보가 설정되지 않았습니다. 설정 파일을 확인하세요.');
    }

    // SLA 시작 버튼 클릭 시 B world/T ID 로그인으로 넘어가는 구조다.
    const loginTriggers = ['text=로그인', 'a:has-text("로그인")', 'button:has-text("로그인")'];
    if (!this.isLoginPage(page.url())) {
      await this.clickFirstVisible(loginTriggers, 3000).catch(() => undefined);
      await sleep(1500);
    }

    const startButtons = [
      'text=SLA 속도측정 시작하기',
      'a:has-text("SLA 속도측정 시작하기")',
      'button:has-text("SLA 속도측정 시작하기")',
      'text=속도측정 시작하기',
      'a:has-text("속도측정 시작하기")',
      'button:has-text("속도측정 시작하기")',
    ];
    if (!this.isLoginPage(page.url())) {
      await this.clickFirstVisible(startButtons, 5000).catch(() => undefined);
      await sleep(2000);
    }

    if (!this.isLoginPage(page.url())) return;

    info('B world/T아이디 로그인 페이지 감지...');
    await this.fillLoginForm(id, password);
    try {
      await page.waitForURL((url) => !this.isLoginPage(url.toString()), { timeout: 20000 });
    } catch {
      // PASS/QR/추가 인증/캡차 등으로 같은 페이지에 남을 수 있다.
    }
    await sleep(3000);
  }

  private isLoginPage(url: string): boolean {
    return url.includes('login') || url.includes('auth') || url.includes('tid') || url.includes('skt-id');
  }

  private async ensureSlaPage(): Promise<void> {
    const page = this.page!;
    if (!page.url().includes('myspeed.skbroadband.com')) {
      await page.goto(SK_SLA_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(1500);
    }
    const text = await this.pageText();
    if (!text.includes('SLA') && !text.includes('속도측정')) {
      await page.goto(SK_SLA_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(1500);
    }
  }

  private async fillLoginForm(id: string, password: string): Promise<void> {
    const page = this.page!;
    const idSelectors = [
      'input[placeholder*="아이디"]',
      'input[name="id"]',
      'input[name="userId"]',
      'input[name="username"]',
      'input[type="text"]',
    ];
    const pwSelectors = [
      'input[placeholder*="비밀번호"]',
      'input[name="password"]',
      'input[name="passwd"]',
      'input[type="password"]',
    ];

    let idFilled = false;
    for (const sel of idSelectors) {
      try {
        await page.waitForSelector(sel, { timeout: 5000 });
        await page.fill(sel, id);
        info(`계정: ${id}`);
        idFilled = true;
        break;
      } catch {
        continue;
      }
    }
    if (!idFilled) {
      throw new Error('T아이디 입력칸을 찾지 못했습니다. --debug 모드로 로그인 화면을 확인하세요.');
    }

    let pwFilled = false;
    for (const sel of pwSelectors) {
      try {
        await page.waitForSelector(sel, { timeout: 3000 });
        await page.fill(sel, password);
        pwFilled = true;
        break;
      } catch {
        continue;
      }
    }
    if (!pwFilled) {
      throw new Error('비밀번호 입력칸을 찾지 못했습니다. --debug 모드로 로그인 화면을 확인하세요.');
    }

    await this.clickFirstVisible([
      'button:has-text("로그인")',
      'input[type="submit"]',
      '[role="button"]:has-text("로그인")',
    ], 5000);
  }

  private async selectLineIfNeeded(): Promise<void> {
    const page = this.page!;
    const selected = await page.evaluate(() => {
      const radio = document.querySelector('input[type="radio"]') as HTMLInputElement | null;
      if (!radio) return 'no-radio';
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
      const label = radio.closest('label');
      if (label) (label as HTMLElement).click();
      return label?.textContent?.replace(/\s+/g, ' ').trim() || radio.value || 'selected';
    });
    if (selected !== 'no-radio') info(`회선: ${selected}`);
    await sleep(500);
  }

  private async startMeasurement(): Promise<void> {
    await this.clickFirstVisible([
      'text=SLA 속도측정 시작하기',
      'a:has-text("SLA 속도측정 시작하기")',
      'button:has-text("SLA 속도측정 시작하기")',
      'text=측정 시작',
      'a:has-text("측정 시작")',
      'button:has-text("측정 시작")',
      'text=시작하기',
      'a:has-text("시작하기")',
      'button:has-text("시작하기")',
    ], 10000);
    await sleep(5000);
    info('측정 시작 클릭 완료');
    await this.saveHtmlSnapshot('measurement-start');
  }

  private async waitForCompletion(): Promise<void> {
    const maxWaitMs = SLA_TEST_TIMEOUT_MS;
    let elapsed = 0;
    let lastReportedRound = 0;

    while (elapsed < maxWaitMs) {
      await sleep(POLL_INTERVAL_MS);
      elapsed += POLL_INTERVAL_MS;
      const status = await this.extractStatus();

      if (process.env.DEBUG_POLL) {
        console.log(`\n[DEBUG POLL ${formatElapsed(elapsed)}] rounds=${status.completedRounds} done=${status.done}`);
        console.log(`  text: ${status.textSnippet}`);
      }

      if (status.completedRounds > lastReportedRound) {
        for (let i = lastReportedRound; i < status.rounds.length; i++) {
          const r = status.rounds[i];
          const icon = r.result.includes('미달') ? '❌' : '✅';
          if (process.stdout.isTTY) console.log('');
          info(`${icon} ${i + 1}회차: ${r.speed || '-'} → ${r.result || '-'}`);
        }
        lastReportedRound = status.completedRounds;
        await this.saveHtmlSnapshot(`round-${status.completedRounds}`);
      }

      if (status.done || status.completedRounds >= 5) {
        measureProgress(Math.min(status.completedRounds || 5, 5), 5, elapsed);
        if (process.stdout.isTTY) console.log('');
        info('측정 완료로 판단');
        await this.saveHtmlSnapshot('complete');
        break;
      } else if (status.completedRounds > 0) {
        measureProgress(Math.min(status.completedRounds, 5), 5, elapsed);
      }
    }

    if (elapsed >= maxWaitMs) {
      if (process.stdout.isTTY) console.log('');
      info(chalk.yellow(`⏰ ${Math.round(maxWaitMs / 60000)}분 타임아웃 - 현재 결과로 진행`));
      await this.saveHtmlSnapshot('timeout');
    }
  }

  private async parseResults(): Promise<Partial<SpeedTestResult>> {
    const result: Partial<SpeedTestResult> = {
      download_mbps: 0,
      upload_mbps: 0,
      ping_ms: 0,
      sla_result: 'unknown',
      raw_data: {},
      error: '',
    };

    try {
      const parsed = await this.extractStatus();
      const speeds = parsed.rounds
        .map((r) => this.parseMbps(r.speed))
        .filter((v): v is number => typeof v === 'number' && !isNaN(v));
      if (speeds.length > 0) {
        result.download_mbps = speeds.reduce((a, b) => a + b, 0) / speeds.length;
      }

      const failCount = parsed.failCount || parsed.rounds.filter((r) => r.result.includes('미달')).length;
      const passCount = parsed.passCount || parsed.rounds.filter((r) => r.result.includes('만족') || r.result.includes('정상')).length;
      const totalCount = parsed.totalCount || parsed.rounds.length;
      result.raw_data = { total: totalCount, satisfy: passCount, fail: failCount, rounds: parsed.rounds, text: parsed.textSnippet };

      if (totalCount > 0) {
        info(`전체 ${totalCount}회: 만족 ${passCount}회, 미달 ${failCount}회`);
        result.sla_result = failCount >= 3 ? 'fail' : 'pass';
      } else if (parsed.textSnippet.includes('미달')) {
        result.sla_result = 'fail';
      }

      for (const round of parsed.rounds) {
        const icon = round.result.includes('미달') ? '❌' : '✅';
        info(`  ${icon} ${round.speed || '-'} → ${round.result || '-'}`);
      }
    } catch (e: unknown) {
      const err = e instanceof Error ? e : new Error(String(e));
      info(chalk.red(`결과 파싱 실패: ${err.message}`));
      result.error = err.message;
    }
    return result;
  }

  private async fileComplaint(): Promise<boolean> {
    await this.saveHtmlSnapshot('complaint-before');
    const clicked = await this.clickFirstVisible([
      'text=보상',
      'text=이의신청',
      'text=품질점검',
      'text=A/S',
      'a:has-text("보상")',
      'button:has-text("보상")',
      'a:has-text("이의신청")',
      'button:has-text("이의신청")',
      'a:has-text("품질점검")',
      'button:has-text("품질점검")',
      'a:has-text("A/S")',
      'button:has-text("A/S")',
    ], 5000).then(() => true).catch(() => false);

    if (!clicked) {
      info(chalk.yellow('보상/이의신청 버튼을 자동으로 찾지 못했습니다. --debug로 화면 확인이 필요합니다.'));
      return false;
    }

    await sleep(2000);
    await this.saveHtmlSnapshot('complaint-clicked');
    return true;
  }

  private async extractStatus(): Promise<{
    rounds: Array<{ speed: string; result: string; date: string }>;
    completedRounds: number;
    failCount: number;
    passCount: number;
    totalCount: number;
    done: boolean;
    textSnippet: string;
  }> {
    const page = this.page!;
    return page.evaluate(() => {
      const root = document.body;
      const text = root.textContent?.replace(/\s+/g, ' ').trim() || '';
      const rounds: Array<{ speed: string; result: string; date: string }> = [];
      const rows = Array.from(document.querySelectorAll('tr'));
      for (const row of rows) {
        const cells = Array.from(row.querySelectorAll('th,td')).map((c) => c.textContent?.replace(/\s+/g, ' ').trim() || '');
        const joined = cells.join(' ');
        if (!/(\d+(?:\.\d+)?)\s*(?:Mbps|Mb\/s|M)/i.test(joined)) continue;
        if (!/(만족|미달|정상|fail|pass|SLA)/i.test(joined)) continue;
        rounds.push({
          speed: (joined.match(/(\d+(?:\.\d+)?)\s*(?:Mbps|Mb\/s|M)/i)?.[0] || '').trim(),
          result: (joined.match(/(만족|미달|정상|fail|pass)/i)?.[0] || '').trim(),
          date: (joined.match(/\d{4}[.\/-]\d{1,2}[.\/-]\d{1,2}[^ ]*/) || [''])[0],
        });
      }

      const failMatch = text.match(/미달\s*(?:횟수|회)?\s*(\d+)\s*(?:번|회)/);
      const passMatch = text.match(/(?:만족|정상)\s*(?:횟수|회)?\s*(\d+)\s*(?:번|회)/);
      const totalMatch = text.match(/(?:테스트|측정)\s*(?:횟수|회)?\s*(\d+)\s*(?:번|회)/);
      const failCount = failMatch ? parseInt(failMatch[1]) : rounds.filter((r) => r.result.includes('미달')).length;
      const passCount = passMatch ? parseInt(passMatch[1]) : rounds.filter((r) => r.result.includes('만족') || r.result.includes('정상')).length;
      const totalCount = totalMatch ? parseInt(totalMatch[1]) : rounds.length;
      const done = /완료|결과|보상|이의신청|품질점검/.test(text) && (rounds.length >= 5 || totalCount >= 5 || failCount + passCount >= 5);
      return { rounds, completedRounds: rounds.length, failCount, passCount, totalCount, done, textSnippet: text.slice(0, 500) };
    });
  }

  private parseMbps(value: string): number | null {
    const match = value.match(/(\d+(?:\.\d+)?)/);
    return match ? parseFloat(match[1]) : null;
  }

  private async pageText(): Promise<string> {
    return this.page!.evaluate(() => document.body.textContent?.replace(/\s+/g, ' ').trim() || '');
  }

  private async clickFirstVisible(selectors: string[], timeoutMs: number): Promise<void> {
    const page = this.page!;
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown = null;
    for (const sel of selectors) {
      const remaining = Math.max(500, deadline - Date.now());
      try {
        const loc = page.locator(sel).first();
        await loc.waitFor({ state: 'visible', timeout: remaining });
        await loc.click();
        return;
      } catch (e: unknown) {
        lastError = e;
        continue;
      }
    }
    const message = lastError instanceof Error ? lastError.message : String(lastError || 'unknown');
    throw new Error(`클릭 가능한 요소를 찾지 못했습니다: ${selectors.join(', ')} (${message})`);
  }

  async takeScreenshot(filePath = 'screenshot.png'): Promise<void> {
    if (this.page) {
      await this.page.screenshot({ path: filePath });
      console.log(`스크린샷 저장: ${filePath}`);
    }
  }

  private async saveHtmlSnapshot(label: string): Promise<void> {
    try {
      const snapshotDir = path.join(DATA_DIR, 'snapshots');
      fs.mkdirSync(snapshotDir, { recursive: true });
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filePath = path.join(snapshotDir, `${timestamp}_${label}.html`);
      const html = await this.page!.content();
      fs.writeFileSync(filePath, html, 'utf8');
    } catch {
      // 스냅샷 저장 실패는 무시 — 측정 플로우에 영향 없음
    }
  }
}
