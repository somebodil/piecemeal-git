---
type: meta
---

piecemeal-git에서 AI가 지킬 것과 목록. 사람이 읽는 설명: `README.md`.

- 고친 뒤 확인: `npm run check` (타입, lint, 테스트. git이 있어야 함: 테스트가 같은 컴퓨터의 git 서버와 동기화하고 `git fsck`로 봄). 릴리스 빌드: `npm run build`.
    - 시간 재기: `node tests/bench.ts [노트 수]`, `node --expose-gc tests/diffbench.ts`.
- `src/git`(프로토콜, 객체, 동기화)은 Obsidian을 모름: Obsidian API를 넣지 않음. 파일·네트워크·다른 플러그인 끄고 켜기는 `src/platform`.
- 동작을 바꾸면 README의 「How it syncs」, 「State」(무엇을 어디서 확인했는지), 「Not done yet」(아직 확인하지 않은 것)을 맞춤.
- 릴리스: `manifest.json`의 버전을 이름으로 한 태그를 push → GitHub Actions(「Check and release」)가 확인·빌드·attest. 끝나 릴리스(`main.js`·`manifest.json`·`styles.css`)가 생겼는지 확인.
    - 버전: `manifest.json`·`package.json`·`package-lock.json`(맨 위 두 곳). 동작이 바뀌면 minor, 고침·최적화만이면 patch. `versions.json`은 `minAppVersion`이 바뀔 때만.

목록:

- `src/`: 플러그인 코드 (`git/`: git 프로토콜과 동기화, `platform/`: Obsidian과 닿는 곳, `ui/`: 설정·대화상자·패널, `main.ts`).
- `tests/`: Node.js에서만 도는 것 (git 서버, 터미널에서 동기화하는 스크립트, 휴대폰을 흉내 내는 파일 시스템, 시간 재기).
- `README.md`, `LICENSE`.
- `manifest.json`, `versions.json`: Obsidian 플러그인의 정보와 버전별 최소 Obsidian 버전.
- `styles.css`: 플러그인의 모양.
- `package.json`, `package-lock.json`, `tsconfig.json`, `esbuild.config.mjs`, `eslint.config.mjs`: 빌드·검사 설정.
