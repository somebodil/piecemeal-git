---
type: meta
---

## 규칙

- 플러그인이 달라지는 수정은 마칠 때마다 릴리스까지.
- 시간 재기: `node tests/bench.ts [노트 수]`, `node --expose-gc tests/diffbench.ts`.
- 파일을 읽고 쓰고 지우고 올리는 데를 고쳤으면 `npm run check` 말고도: `node tests/soak.ts [초] [씨앗]`을 씨앗 여럿으로, 진짜 Obsidian에서 `e2e/desktop.ts`(git 방식과 플러그인 방식)와 `e2e/android.ts`(에뮬레이터). 시험용 vault로만, 하는 법은 각 파일의 머리말.
- `src/git`에 Obsidian API를 넣지 않음: 파일·네트워크·다른 플러그인 끄고 켜기는 `src/platform`.

## 목록

- `src/`: 플러그인 코드 (`git/`: 두 방식의 동기화(git 프로그램, 자체 프로토콜), `platform/`: Obsidian·컴퓨터와 닿는 곳, `ui/`: 설정·대화상자·패널, `main.ts`).
- `tests/`: Node.js에서만 도는 것 (git 서버, 터미널에서 동기화하는 스크립트, 휴대폰과 Obsidian을 흉내 내는 파일 시스템, 무작위 시험, 시간 재기).
- `e2e/`: 진짜 Obsidian 안에서 도는 시험 (데스크톱, Android 에뮬레이터).
- `README.md`, `LICENSE`.
- `manifest.json`, `versions.json`: Obsidian 플러그인의 정보와 버전별 최소 Obsidian 버전.
- `styles.css`: 플러그인의 모양.
- `package.json`, `package-lock.json`, `tsconfig.json`, `esbuild.config.mjs`, `eslint.config.mjs`: 빌드·검사 설정.
