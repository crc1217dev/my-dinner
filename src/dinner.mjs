import { randomInt } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const TEXT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
export const IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';

const schema = {
  type: 'object',
  properties: {
    menu: { type: 'string' },
    description: { type: 'string' },
    reason: { type: 'string' },
    pairing: { type: 'string' },
    imagePrompt: { type: 'string' },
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

export function parseRecommendation(result) {
  let value = result?.response;
  if (typeof value === 'string') {
    // 일부 API 응답은 JSON 객체 대신 문자열로 반환된다.
    value = JSON.parse(value.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Workers AI returned an invalid recommendation.');
  }

  const fields = {};
  for (const [key, max] of Object.entries({
    menu: 80, description: 500, reason: 500, pairing: 300, imagePrompt: 1500,
  })) {
    if (typeof value[key] !== 'string' || !value[key].trim() || value[key].trim().length > max) {
      throw new Error('Invalid recommendation field: ' + key);
    }
    fields[key] = value[key].trim().replace(/\s+/g, ' ');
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
      '### 메뉴 소개',
      markdownText(dinner.description),
      '',
      '### 오늘의 추천 이유',
      markdownText(dinner.reason),
      '',
      '### 곁들이면 좋은 메뉴',
      markdownText(dinner.pairing),
      '',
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
  const dinner = parseRecommendation(await ai(TEXT_MODEL, {
    messages: [
      {
        role: 'system',
        content: '당신은 저녁 메뉴 추천 도우미입니다. 한국에서 쉽게 먹거나 준비할 수 있는 실제 저녁 요리 한 가지를 추천합니다. 한식, 중식, 일식, 양식 등 다양하게 선택하세요. menu(요리 이름), description(음식 설명), reason(추천 이유), pairing(곁들임 메뉴)은 자연스러운 한국어로 간결하게 작성합니다. imagePrompt는 정확히 해당 요리를 묘사하는 영어 음식 사진 프롬프트입니다. 링크, 마크다운, 가격 추정, 의료 및 영양 관련 주장은 포함하지 마세요.',
      },
      { role: 'user', content: date + ' 저녁 메뉴 한 가지를 추천해 주세요. 선택용 난수: ' + randomInt(1, 1_000_000) },
    ],
    response_format: { type: 'json_schema', json_schema: schema },
    max_tokens: 800,
    temperature: 0.9,
  }));

  console.log('Generating food image...');
  const prompt = dinner.imagePrompt + '. Realistic appetizing food photography, natural lighting, plated dinner, no text, no watermark.';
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
