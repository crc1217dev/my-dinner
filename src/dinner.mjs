import { randomInt } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const TEXT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
export const IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';

const schema = {
  type: 'object',
  properties: {
    menu: { type: 'string', description: '한국어 음식 이름 하나' },
    description: { type: 'string', description: '음식의 특징을 소개하는 한국어 문장' },
    reason: { type: 'string', description: '메뉴 추천 이유를 설명하는 한국어 문장' },
    pairing: { type: 'string', description: '한국어 곁들임 메뉴 이름' },
    imagePrompt: { type: 'string', description: '같은 음식의 사진을 묘사하는 영어 프롬프트' },
  },
  required: ['menu', 'description', 'reason', 'pairing', 'imagePrompt'],
  additionalProperties: false,
};

export function koreaDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type).value;
  return [get('year'), get('month'), get('day')].join('-');
}

export function parseRecommendation(result, { allowPartial = false } = {}) {
  let value = result?.response;
  if (typeof value === 'string') {
    // 일부 API 응답은 JSON 객체 대신 문자열로 반환된다.
    try {
      value = JSON.parse(value.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    } catch {
      throw new Error('Workers AI returned an invalid recommendation JSON.');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Workers AI returned an invalid recommendation.');
  }

  const aliases = {
    menu: ['menu', 'menuName', 'menu_name', 'name', '메뉴'],
    description: ['description', 'menuDescription', 'menu_description', '소개', '설명'],
    reason: ['reason', 'recommendationReason', 'recommendation_reason', '추천 이유'],
    pairing: ['pairing', 'sideDish', 'side_dish', '곁들임 메뉴'],
    imagePrompt: ['imagePrompt', 'image_prompt', '이미지 프롬프트'],
  };
  const fields = {};
  for (const [key, max] of Object.entries({
    menu: 80, description: 500, reason: 500, pairing: 300, imagePrompt: 1500,
  })) {
    const text = aliases[key]
      .map((alias) => value[alias])
      .map((field) => Array.isArray(field)
        ? field.filter((item) => typeof item === 'string').join(', ')
        : field)
      .find((field) => typeof field === 'string' && field.trim());
    if (!text && (!allowPartial || key === 'menu')) {
      throw new Error('Invalid recommendation field: ' + key);
    }
    fields[key] = text ? text.trim().replace(/\s+/g, ' ').slice(0, max) : '';
  }
  return fields;
}

export function decodeImage(result) {
  if (typeof result?.image !== 'string' || !result.image.trim()) {
    throw new Error('Workers AI returned no image.');
  }
  const bytes = Buffer.from(result.image, 'base64');
  if (bytes.length > 10 * 1024 * 1024) {
    throw new Error('Generated image exceeds the 10 MiB limit.');
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { bytes, extension: 'jpg' };
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { bytes, extension: 'png' };
  }
  throw new Error('Workers AI returned an unsupported image format.');
}

function markdownText(value) {
  return value
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\`*_{}\[\]()!#|~]/g, '\\$&').replaceAll('@', '@\u200b');
}

export function buildIssue(date, dinner, imageUrl) {
  return {
    title: '🍽️ ' + date + ' 오늘의 저녁 메뉴: ' + dinner.menu,
    body: [
      '## 🍽️ ' + markdownText(dinner.menu),
      '',
      '![AI가 생성한 오늘의 저녁 메뉴 이미지](' + imageUrl + ')',
      '',
      ...[
        ['메뉴 소개', dinner.description],
        ['오늘의 추천 이유', dinner.reason],
        ['곁들이면 좋은 메뉴', dinner.pairing],
      ].flatMap(([heading, value]) => value ? ['### ' + heading, markdownText(value), ''] : []),
      '---',
      'Cloudflare Workers AI로 자동 생성한 추천 및 이미지입니다.',
    ].join('\n'),
  };
}

function requireEnv(env, names) {
  for (const name of names) {
    if (!env[name]?.trim()) throw new Error('Missing environment variable: ' + name);
  }
}

async function requestJson(fetcher, url, { method = 'POST', headers, body }, service) {
  const response = await fetcher(url, {
    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000),
  });
  // 토큰, 요청 전체 및 모델 출력은 실패 로그에 포함하지 않는다.
  if (!response.ok) throw new Error(service + ' request failed (HTTP ' + response.status + ').');
  try {
    return await response.json();
  } catch {
    throw new Error(service + ' returned invalid JSON.');
  }
}

export async function run({ env = process.env, fetcher = fetch, now = new Date() } = {}) {
  requireEnv(env, [
    'CF_ACCOUNT_ID', 'CF_API_KEY', 'GITHUB_TOKEN', 'GITHUB_REPOSITORY',
    'GITHUB_DEFAULT_BRANCH', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT',
  ]);
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY) ||
      !/^\d+$/.test(env.GITHUB_RUN_ID) || !/^\d+$/.test(env.GITHUB_RUN_ATTEMPT)) {
    throw new Error('Invalid GitHub repository or run identity.');
  }

  const date = koreaDate(now);
  const cfBase = 'https://api.cloudflare.com/client/v4/accounts/' +
    encodeURIComponent(env.CF_ACCOUNT_ID) + '/ai/run/';
  const cfHeaders = {
    Authorization: 'Bearer ' + env.CF_API_KEY,
    'Content-Type': 'application/json',
  };
  const githubBase = (env.GITHUB_API_URL || 'https://api.github.com') + '/repos/' + env.GITHUB_REPOSITORY;
  const githubHeaders = {
    Authorization: 'Bearer ' + env.GITHUB_TOKEN,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2026-03-10',
  };

  async function ai(model, body) {
    const payload = await requestJson(fetcher, cfBase + model, {
      headers: cfHeaders, body,
    }, 'Workers AI');
    if (payload.success !== true || !payload.result) {
      throw new Error('Workers AI did not return a successful result.');
    }
    return payload.result;
  }

  console.log('Generating menu for ' + date + ' (KST)...');
  let dinner;
  let bestPartial;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const response = await ai(TEXT_MODEL, {
      messages: [
        {
          role: 'system',
          content: [
            '당신은 저녁 메뉴 추천 도우미입니다. 한국에서 쉽게 먹거나 준비할 수 있는 실제 저녁 요리 한 가지를 추천합니다.',
            '한식, 중식, 일식, 양식 등 다양하게 선택하세요.',
            '반드시 아래 5개 영문 키가 모두 있는 JSON 객체 하나만 반환하세요. 키를 번역하거나 생략하지 마세요.',
            '{"menu":"한국어 메뉴명","description":"한국어 음식 설명 1~2문장","reason":"한국어 추천 이유 1문장","pairing":"한국어 곁들임 메뉴","imagePrompt":"English description of the exact dish in a realistic food photograph"}',
            '예시의 값은 실제 추천 내용으로 교체하세요. 각 값은 비어 있지 않은 문자열이어야 합니다.',
            '링크, 마크다운, 가격 추정, 의료 및 영양 관련 주장은 포함하지 마세요.',
          ].join('\n'),
        },
        { role: 'user', content: date + ' 저녁 메뉴 한 가지를 추천해 주세요. 선택용 난수: ' + randomInt(1, 1_000_000) },
      ],
      response_format: { type: 'json_schema', json_schema: schema },
      max_tokens: 1024,
      temperature: attempt === 1 ? 0.7 : 0.3,
    });
    try {
      dinner = parseRecommendation(response);
      break;
    } catch (error) {
      console.warn('Recommendation attempt ' + attempt + '/3: ' + error.message);
      // 메뉴가 있으면 부분 응답도 보관한다. 가장 많은 정보가 들어 있는 응답을 사용한다.
      try {
        const partial = parseRecommendation(response, { allowPartial: true });
        const score = (item) => Object.values(item).filter(Boolean).length;
        if (!bestPartial || score(partial) > score(bestPartial)) bestPartial = partial;
      } catch {
        // 메뉴 자체가 없거나 JSON 파싱에 실패하면 다음 생성 시도로 넘어간다.
      }
    }
  }
  if (!dinner) {
    if (!bestPartial) throw new Error('Workers AI failed to return a dinner menu after 3 attempts.');
    console.warn('Using partial AI recommendation; missing optional sections will be omitted.');
    dinner = bestPartial;
  }

  console.log('Generating food image...');
  const prompt = (dinner.imagePrompt || 'A food photograph of the dinner dish named ' + dinner.menu) +
    '. Realistic appetizing food photography, natural lighting, plated dinner, no text, no watermark.';
  const image = decodeImage(await ai(IMAGE_MODEL, { prompt, steps: 4 }));

  // 공개 저장소의 불변 커밋 SHA에 연결해 이슈에서 이미지를 지속적으로 표시한다.
  const imagePath = 'images/' + date + '/' + env.GITHUB_RUN_ID + '-' +
    env.GITHUB_RUN_ATTEMPT + '.' + image.extension;
  console.log('Saving image to repository...');
  const upload = await requestJson(fetcher, githubBase + '/contents/' + imagePath, {
    method: 'PUT', headers: githubHeaders,
    body: {
      message: 'chore: add AI dinner image for ' + date,
      content: image.bytes.toString('base64'),
      branch: env.GITHUB_DEFAULT_BRANCH,
    },
  }, 'GitHub image upload');
  if (!/^[\da-f]{40}$/i.test(upload.commit?.sha ?? '')) {
    throw new Error('GitHub returned no valid image commit SHA.');
  }

  const imageUrl = 'https://raw.githubusercontent.com/' + env.GITHUB_REPOSITORY +
    '/' + upload.commit.sha + '/' + imagePath;
  const issue = await requestJson(fetcher, githubBase + '/issues', {
    headers: githubHeaders, body: buildIssue(date, dinner, imageUrl),
  }, 'GitHub issue');
  console.log('Created issue: ' + issue.html_url);
  return issue;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
