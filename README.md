# 🍽️ My Dinner

Cloudflare Workers AI와 GitHub Actions로 오늘의 저녁 메뉴를 추천하고, 해당 음식의 AI 생성 이미지를 GitHub Issue에 등록하는 프로젝트입니다.

## 기술 스택

| 구분 | 구성 |
| --- | --- |
| 실행 환경 | Node.js 26 LTS |
| 자동화 | GitHub Actions (checkout v7, setup-node v7) |
| 메뉴 추천 | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` |
| 이미지 생성 | `@cf/black-forest-labs/flux-1-schnell` |
| API 통신 | Node.js 내장 fetch (별도 npm 패키지 없음) |

## 실행 방법

1. Cloudflare 대시보드의 Workers AI → Use REST API에서 Account ID 및 Workers AI API Token을 발급합니다.
   - 토큰 권한: Workers AI Read / Edit (계정 범위 제한 권장)
   - `CF_API_KEY`의 값은 Global API Key가 아닌 발급된 Bearer API Token입니다.
2. 저장소 **Settings → Secrets and variables → Actions → New repository secret**에서 다음 두 항목을 등록합니다.

   | Secret | 값 |
   | --- | --- |
   | `CF_ACCOUNT_ID` | Cloudflare Account ID |
   | `CF_API_KEY` | Cloudflare Workers AI API Token |

3. 저장소의 Issues 기능이 활성화되어 있는지, Actions의 실행이 허용되어 있는지 확인합니다.
4. **Actions → Today's Dinner → Run workflow**를 선택합니다.
5. **Issues** 탭에서 오늘의 저녁 추천을 확인합니다.

`GITHUB_TOKEN`은 GitHub Actions가 자동으로 제공하며, 워크플로에 이미지 저장용 `contents: write`와 이슈 등록용 `issues: write` 권한을 명시했습니다. 기본 브랜치에 직접 이미지를 커밋할 수 있어야 합니다.

## 동작 방식

1. 한국 시간(Asia/Seoul) 기준 날짜로 Llama 모델에 메뉴 추천을 요청합니다. 응답이 불완전하면 최대 3회까지 생성하고, 메뉴명이 있는 부분 응답을 사용할 때는 누락된 설명 항목만 생략합니다.
2. 생성된 음식 설명을 바탕으로 FLUX.1 schnell에 이미지 1장을 요청합니다(4 steps).
3. Base64 이미지 응답을 검사하고 `images/YYYY-MM-DD/<run-id>-<attempt>.jpg` (또는 .png)에 저장합니다.
4. 저장된 커밋의 고정 이미지 URL을 이슈 본문에 삽입합니다.
5. 메뉴명, 소개, 추천 이유, 곁들임 메뉴가 포함된 새 이슈를 생성합니다.

현재 공개 저장소이므로 이미지가 이슈에서 바로 표시됩니다. 저장소를 비공개로 전환하면 이미지 접근 방식 변경이 필요할 수 있습니다. 이미지는 실행마다 저장소에 쌓입니다. 이슈 등록에 실패하면 업로드된 이미지가 남을 수 있으며, 수동 재실행하면 새 추천 및 이미지가 생성됩니다.

## 자동 실행 설정 (선택)

기본값은 수동 실행입니다. 매일 17:00 KST에 자동 추천을 받으려면 `.github/workflows/dinner.yml`의 schedule 주석을 해제하세요. GitHub cron은 UTC 기준으로 작성합니다.

## 무료 사용량

Workers AI는 하루 10,000 Neurons의 무료 할당량을 제공합니다. 다른 Workers AI 사용량과 합산되며 매일 00:00 UTC(09:00 KST)에 초기화됩니다. 무료 할당량을 초과하면 Free 플랜에서 요청이 실패할 수 있습니다. 유료 플랜에서는 초과 사용 시 요금이 발생할 수 있습니다.

## 테스트

```bash
node --test
```

실제 토큰 없이 날짜 계산, JSON 검증, 이미지 검증 및 전체 API 흐름을 모의 응답으로 테스트합니다.

## 참고

- [Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/)
- [REST API](https://developers.cloudflare.com/workers-ai/get-started/rest-api/)
- [무료 할당량 및 요금](https://developers.cloudflare.com/workers-ai/platform/pricing/)
- [GitHub Actions GITHUB_TOKEN](https://docs.github.com/en/actions/tutorials/authenticate-with-github_token)
