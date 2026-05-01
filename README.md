# 🐌 damn-my-slow-sk

SK브로드밴드 인터넷 SLA 속도측정을 자동화하기 위한 CLI 도구입니다.

> 원본 프로젝트 [`kargnas/damn-my-slow-kt`](https://github.com/kargnas/damn-my-slow-kt)를 기반으로 SK브로드밴드 `myspeed.skbroadband.com` 플로우에 맞춘 초기 MVP입니다.

## 현재 상태

- ✅ SK브로드밴드 SLA 속도측정 페이지 접속
- ✅ B world / T아이디 로그인 폼 자동 입력 시도
- ✅ SLA 측정 시작 버튼 자동 탐색
- ✅ 측정 결과 테이블/본문 기반 파싱 시도
- ✅ 미달 3회 이상이면 SLA 실패로 판정
- ⚠️ 실제 보상/이의신청 버튼은 계정별 화면 확인이 필요합니다. 먼저 `--debug --dry-run`으로 검증하세요.

## 설치/실행

```bash
npm install
npx playwright install chromium
npm run build
npm run dev -- init
npm run dev -- run --debug --dry-run
```

배포 후에는:

```bash
npx -y damn-my-slow-sk@latest init
npx -y damn-my-slow-sk@latest run --debug --dry-run
```

## 설정 파일

기본 경로:

```text
~/.damn-my-slow-isp/config-sk.yaml
```

예시:

```yaml
credentials:
  id: "T아이디"
  password: "비밀번호"
phone: "01012345678"
plan:
  speed_mbps: 1000
headless: true
```

## 주의

- SLA 측정은 유선 연결 기준으로 진행해야 합니다.
- SK브로드밴드 속도측정 프로그램 설치가 필요할 수 있습니다.
- 로그인 후 추가 인증/캡차/명의 확인 화면이 뜨면 자동화가 멈출 수 있습니다. 이 경우 `--debug`로 화면을 확인해야 합니다.
- 실제 보상 신청은 계정/상품/화면에 따라 다를 수 있어 최초 실행은 반드시 `--dry-run` 권장입니다.

## 개발 검증

```bash
npm run typecheck
npm run lint
npm run build
npm test
```

## 라이선스

MIT
