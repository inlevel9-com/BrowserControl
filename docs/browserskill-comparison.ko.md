# BrowserControl과 Tencent BrowserSkill 비교

2026년 12월 15일에 BrowserControl [`7a86288`](https://github.com/inlevel9-com/BrowserControl/commit/7a86288f99541f183fc3d4fe81e42cb321d01db1)과
Tencent BrowserSkill [`60e628b`](https://github.com/Tencent/BrowserSkill/tree/60e628bb8c35be1193ec8b815086dde277485434)를 비교했다.
두 도구 모두 사용자가 로그인한 브라우저에서 별도 창을 열고 CLI와 MCP로 작업한다.
이번 변경은 기존 Chromium 확장과 `bctl` 명령을 유지하면서 반복 조회, 입력, 대기, 탭 반환을 개선했다.

| 상황 | BrowserSkill에서 참고한 동작 | BrowserControl 변경 전 → 변경 후 |
| --- | --- | --- |
| 같은 페이지 재조회 | [0.7.0의 compact 동기화](https://github.com/Tencent/BrowserSkill/blob/60e628bb8c35be1193ec8b815086dde277485434/CHANGELOG.md) | 매번 개요 전체 전송 → `snapshot --since <id>`로 변경 없음 또는 교체할 줄을 반환한다. 기준이 맞지 않으면 전체 개요를 보낸다. |
| 동적 폼 입력 | [요소 식별과 포커스 확인](https://github.com/Tencent/BrowserSkill/blob/60e628bb8c35be1193ec8b815086dde277485434/docs/dynamic-reading.md) | 탭마다 참조 번호 재사용 → 세션 안에서 탭과 문서를 넘어 새 번호를 할당한다. 클릭 지점이 가려졌거나 지정한 대상에 포커스를 줄 수 없으면 입력을 막는다. |
| 검색 결과 대기 | [요소 대기와 마지막 확인 결과](https://github.com/Tencent/BrowserSkill/blob/60e628bb8c35be1193ec8b815086dde277485434/docs/wait-for-element.md) | 잘못된 선택자도 숨김으로 판정 → CSS 문법 오류, 알 수 없는 참조, 실제 요소 제거를 구분한다. 마지막 확인 결과는 `attached`와 `visible`에 담는다. |
| 이미지가 느린 페이지 | [이동 대기 조건과 시간 초과 처리](https://github.com/Tencent/BrowserSkill/blob/60e628bb8c35be1193ec8b815086dde277485434/CHANGELOG.md) | 모든 자원이 로드될 때까지 대기 → `--wait domcontentloaded`로 DOM 준비 시점에 진행할 수 있다. 시간 초과 시 CLI는 종료 코드 1, MCP는 오류를 반환한다. |
| 중단과 탭 반환 | [사용자 제어와 탭 보존](https://github.com/Tencent/BrowserSkill/blob/60e628bb8c35be1193ec8b815086dde277485434/CHANGELOG.md) | 전송 대기 중이던 조작이 재개 뒤 실행될 수 있었고 탭 이동 실패 시 창이 닫힐 수 있었다. 이제 Stop 이전에 대기하던 조작을 버리고 반환을 확인하지 못한 창은 열어 둔다. |

## 검증 방법

`pnpm build && pnpm typecheck && pnpm test`로 타입과 단위 테스트를 확인한다.
`pnpm e2e`는 임시 프로필에서 실제 브라우저, 확장, 데몬, CLI와 MCP를 연결한다.
`BCTL_TEST_FORCE_FALLBACKS=1 pnpm e2e`는 기본 파일 선택과 녹화 기능을 사용할 수 없는 상황도 검사한다.

통합 테스트는 예제 페이지에서 상태 문구 한 줄을 바꾸고, 변경분을 적용한 결과와 새로 읽은 전체 개요가
같은지 확인한다. 로그의 `snapshot JSON bytes`는 공백 없이 직렬화한 BrowserControl 응답 크기다.
macOS에서 Node.js 22.23.5와 Chrome for Testing 159로 실행한 결과는 다음과 같다.

| 테스트 조건 | 전체 개요 | 변경 없음 | 한 줄 변경 |
| --- | ---: | ---: | ---: |
| 기본 모드 | 782바이트 | 214바이트 | 264바이트 |
| 파일 선택과 녹화 대체 경로 강제 | 783바이트 | 215바이트 | 265바이트 |

두 모드 모두 통합 테스트 35개를 통과했다. 페이지 내용과 탭 번호, 테스트 서버의 주소 길이에 따라
응답 크기가 달라진다. 브라우저는 매번 페이지를 읽으며 두 제품의 실행 속도는 비교하지 않았다.

[BrowserSkill의 Firefox 지원](https://github.com/Tencent/BrowserSkill/blob/60e628bb8c35be1193ec8b815086dde277485434/docs/firefox.md),
[저장된 관찰 결과 검색과 작업 기록](https://github.com/Tencent/BrowserSkill/tree/60e628bb8c35be1193ec8b815086dde277485434#what-you-can-do)은
이번 범위에 포함하지 않았다. BrowserControl은 세션당 직전 개요 하나만 메모리에 보관한다.
