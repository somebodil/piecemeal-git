---
type: meta
---

## 규칙

- 플러그인이 달라지는 수정은 마칠 때마다 릴리스까지.
- 시간 재기: `node tests/bench.ts [노트 수]`, `node --expose-gc tests/diffbench.ts`.
- `src/git`에 Obsidian API를 넣지 않음: 파일·네트워크·다른 플러그인 끄고 켜기는 `src/platform`.

## 목록

- `src/`: 플러그인 코드 (`git/`: git 프로토콜과 동기화, `platform/`: Obsidian과 닿는 곳, `ui/`: 설정·대화상자·패널, `main.ts`).
- `tests/`: Node.js에서만 도는 것 (git 서버, 터미널에서 동기화하는 스크립트, 휴대폰을 흉내 내는 파일 시스템, 시간 재기).
- `README.md`, `LICENSE`.
- `manifest.json`, `versions.json`: Obsidian 플러그인의 정보와 버전별 최소 Obsidian 버전.
- `styles.css`: 플러그인의 모양.
- `package.json`, `package-lock.json`, `tsconfig.json`, `esbuild.config.mjs`, `eslint.config.mjs`: 빌드·검사 설정.
