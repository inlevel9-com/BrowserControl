# BrowserControl 배포 순서

macOS의 zsh에서 저장소 루트를 열고 같은 터미널에서 단계별로 실행합니다. 오류가 나면 해당 단계에서 멈추세요.
[CI](../.github/workflows/ci.yml)는 `main`에 푸시하면 Linux, macOS, Windows에서 검사를 실행합니다.
GitHub 소스만 업데이트하면 5단계까지 진행하세요. 확장 ZIP을 공개하려면 6단계까지, 스토어에 제출하려면 7단계까지 진행하세요.
이 저장소의 설치 방식은 소스 빌드와 `pnpm link`입니다. npm 게시 단계는 없습니다.

## 1. 변경 파일 확인

```sh
git status --short --branch --untracked-files=all
git diff HEAD
git remote get-url origin
git fetch origin --tags
git rev-list --left-right --count HEAD...origin/main
```

현재 브랜치가 `main`이고 원격이 `inlevel9-com/BrowserControl`인지 확인합니다.
마지막 출력의 오른쪽 숫자가 0보다 크면 원격 변경을 먼저 통합하고 다시 리뷰합니다.
`git diff HEAD`에서 빠지는 새 파일은 4단계에서 모두 확인할 수 있습니다.

## 2. 배포 버전 지정

아래 `1.2.0`은 예시입니다. 통신 프로토콜 1.2와 패키지 버전은 별개입니다. macOS 기본 `sed`를 사용합니다.
[GitHub 태그](https://github.com/inlevel9-com/BrowserControl/tags)와 스토어에 이미 올린 버전을 확인한 뒤 새 번호를 정하세요.
아래 명령은 세 패키지의 버전을 맞추고 README와 변경 기록의 미출시 표시를 바꿉니다.
확장 빌드가 패키지 버전을 `dist/manifest.json`에 기록하므로 원본 매니페스트는 그대로 둡니다.

```sh
VERSION=1.2.0
TAG="v$VERSION"
RELEASE_DATE=$(date +%F)
sed -E -i '' "s/^  \"version\": \"[0-9.]+\"/  \"version\": \"$VERSION\"/" packages/{cli,extension,protocol}/package.json
sed -i '' "s/^\*\*미출시\*\*/**$TAG**/" README.ko.md
sed -i '' "s/^\*\*Unreleased\*\*/**$TAG**/" README.md
sed -i '' "s/^## 미출시 .*/## $TAG · $RELEASE_DATE/" CHANGELOG.ko.md
sed -i '' "s/^## Unreleased .*/## $TAG · $RELEASE_DATE/" CHANGELOG.md
```

## 3. 빌드와 테스트

CI와 같은 Node.js 22, pnpm 10.18.3을 권장합니다. 테스트용 Chromium이 없으면 먼저
`npx -y playwright@1.64.1 install chromium`을 실행하세요.

```sh
unset BCTL_EXT_OUT BCTL_DAEMON_WS_URL BCTL_TEST_FORCE_FALLBACKS
pnpm install --frozen-lockfile &&
pnpm build &&
pnpm typecheck &&
pnpm test &&
pnpm e2e &&
BCTL_TEST_FORCE_FALLBACKS=1 pnpm e2e
```

## 4. 새 파일까지 리뷰하고 커밋

빌드 과정에서 `skill/`이 `packages/cli/skill/`로 복사됩니다. 두 경로가 같은지 확인하고
[업데이트 노트](../CHANGELOG.ko.md), 새 소스와 테스트를 포함해 스테이징한 내용을 검토하세요.

```sh
diff -ru skill packages/cli/skill
git add -- README.md README.ko.md CHANGELOG.md CHANGELOG.ko.md pnpm-lock.yaml \
  docs/{architecture,protocol,browserskill-comparison.ko,release.ko,store-listing}.md \
  packages/{cli,extension,protocol}/{package.json,src} packages/cli/skill skill tests/e2e/run.mjs
git status --short
git diff --cached --check
git diff --cached --stat
git diff --cached
```

포함할 파일과 변경 내용을 확인한 뒤 커밋합니다. 코드를 고쳤다면 3단계부터 다시 확인하세요.

```sh
git commit -m "Release BrowserControl $TAG"
git status --short
```

## 5. 소스 푸시와 CI 확인

작업 폴더가 깨끗한지 확인하세요. 다음 명령부터 원격에 변경 사항이 반영됩니다.
GitHub CLI로 CI와 릴리스를 관리하려면 `gh auth status`에서 사용할 계정을 확인하세요.

```sh
SHA=$(git rev-parse HEAD)
git push origin main
```

푸시가 성공하면 아래 명령으로 **방금 푸시한 커밋**의 결과를 확인합니다.
실행 번호가 아직 비어 있으면 잠시 뒤 이 블록만 다시 실행하세요.

```sh
RUN_ID=$(gh run list --workflow ci.yml --event push --commit "$SHA" --limit 1 --json databaseId --jq '.[0].databaseId // empty')
echo "$RUN_ID"
test -n "$RUN_ID" && gh run watch "$RUN_ID" --exit-status
```

## 6. 확장 ZIP과 GitHub Release

CI가 통과하면 같은 커밋의 3단계 빌드 결과를 사용합니다. `jq`, `zip`, `unzip`이 필요합니다.
같은 이름의 ZIP이 있으면 이전 파일을 다른 경로에 보관한 뒤 실행하세요.
검사가 성공하면 ZIP 무결성 검사 결과, 버전 일치 여부(`true`), SHA-256 해시가 표시됩니다.

```sh
ZIP="$PWD/release/BrowserControl-extension-$VERSION.zip"
mkdir -p release &&
test ! -e "$ZIP" &&
test "$(node packages/cli/bin/bctl.js --version)" = "$VERSION" &&
(cd packages/extension/dist && zip -qr "$ZIP" . -x '*.DS_Store') &&
unzip -tq "$ZIP" &&
unzip -p "$ZIP" manifest.json | jq -e --arg v "$VERSION" '.name == "BrowserControl" and .version == $v' &&
shasum -a 256 "$ZIP"
```

새 버전의 [GitHub Release 초안](https://cli.github.com/manual/gh_release_create)을 만들고 대상 커밋과 첨부 파일을 검토하세요.
같은 태그가 이미 있으면 중단하고 태그가 가리키는 커밋을 먼저 확인하세요.
아래 명령은 릴리스 본문에서 해당 버전의 한영 업데이트 노트로 연결합니다.

```sh
BASE="https://github.com/inlevel9-com/BrowserControl/blob/$TAG"
gh release create "$TAG" "$ZIP" --draft --target "$SHA" \
  --title "BrowserControl $TAG" \
  --notes "Faster DOM waits, compact snapshots and safer input. [한국어]($BASE/CHANGELOG.ko.md) · [English]($BASE/CHANGELOG.md)" &&
gh release view "$TAG" --json isDraft,targetCommitish,assets,body
```

최종 확인 후 [초안을 공개](https://cli.github.com/manual/gh_release_edit)합니다.

```sh
gh release edit "$TAG" --draft=false &&
gh release view "$TAG" --json url,isDraft,tagName
```

## 7. 스토어 제출

[Chrome 웹 스토어 업데이트 절차](https://developer.chrome.com/docs/webstore/update)에 따라 개발자 대시보드의 기존 상품에
6단계에서 검증한 ZIP을 올리고 [등록 정보](store-listing.md)와 권한을 확인한 뒤 심사를 요청하세요.
GitHub Release 공개와 스토어 심사 요청은 별도입니다.
