import test from 'node:test';
import assert from 'node:assert/strict';
import { koreaDate, parseRecommendation, decodeImage, buildIssue, run, TEXT_MODEL, IMAGE_MODEL } from '../src/dinner.mjs';

const dinner = {
  menu: '김치찌개', description: '얼큰한 국물 요리', reason: '쌀쌀한 저녁에 어울려요.',
  pairing: '밥과 계란말이', imagePrompt: 'Korean kimchi stew in a black pot',
};
const jpeg = Buffer.from([255, 216, 255, 217]).toString('base64');
const sha = 'a'.repeat(40);
const env = {
  CF_ACCOUNT_ID: 'account', CF_API_KEY: 'fake-cf-token', GITHUB_TOKEN: 'fake-gh-token',
  GITHUB_REPOSITORY: 'owner/repo', GITHUB_DEFAULT_BRANCH: 'main',
  GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1',
};
const now = new Date('2026-12-21T15:30:00Z');
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

test('Korea date crossing UTC midnight', () => {
  assert.equal(koreaDate(now), '2026-12-22');
});

test('validates object and string recommendation responses', () => {
  assert.deepEqual(parseRecommendation({ response: dinner }), dinner);
  assert.deepEqual(parseRecommendation({ response: JSON.stringify(dinner) }), dinner);
  assert.throws(() => parseRecommendation({ response: { menu: '김치찌개' } }), /Invalid recommendation field/);
});

test('checks image type and rejects invalid responses', () => {
  assert.equal(decodeImage({ image: jpeg }).extension, 'jpg');
  assert.equal(decodeImage({ image: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64') }).extension, 'png');
  assert.throws(() => decodeImage({ image: 'aGVsbG8=' }), /unsupported image/);
});

test('builds issue with image and neutralizes Markdown and mentions', () => {
  const issue = buildIssue('2026-12-22', { ...dinner, description: '<tag> @user [link]' }, 'https://example.com/dinner.jpg');
  assert.match(issue.title, /김치찌개/);
  assert.match(issue.body, /!\[.*\]\(https:\/\/example\.com\/dinner\.jpg\)/);
  assert.ok(issue.body.includes('&lt;tag&gt;'));
  assert.ok(!issue.body.includes('@user'));
});

test('mock end-to-end: AI text, AI image, image commit, and issue creation', async () => {
  const calls = [];
  const responses = [
    json({ success: true, result: { response: dinner } }),
    json({ success: true, result: { image: jpeg } }),
    json({ commit: { sha } }, 201),
    json({ html_url: 'https://github.com/owner/repo/issues/1' }, 201),
  ];
  const fetcher = async (url, options) => {
    calls.push({ url, ...options, body: JSON.parse(options.body) });
    return responses.shift();
  };
  const issue = await run({ env, fetcher, now });
  assert.equal(calls.length, 4);
  assert.ok(calls[0].url.endsWith(TEXT_MODEL));
  assert.equal(calls[0].body.response_format.type, 'json_schema');
  assert.ok(calls[1].url.endsWith(IMAGE_MODEL));
  assert.ok(calls[1].body.prompt.includes(dinner.imagePrompt));
  assert.equal(calls[1].body.steps, 4);
  assert.equal(calls[2].method, 'PUT');
  assert.ok(calls[2].url.endsWith('/images/2026-12-22/123-1.jpg'));
  assert.equal(calls[2].body.content, jpeg);
  assert.equal(calls[2].body.branch, 'main');
  assert.ok(calls[3].body.body.includes('https://raw.githubusercontent.com/owner/repo/' + sha + '/images/2026-12-22/123-1.jpg'));
  assert.equal(issue.html_url, 'https://github.com/owner/repo/issues/1');
});

test('missing secret fails before any network request', async () => {
  await assert.rejects(run({ env: { ...env, CF_API_KEY: '' }, fetcher: () => assert.fail('Unexpected request'), now }), /CF_API_KEY/);
});

test('AI image failure prevents commits and issues', async () => {
  let count = 0;
  await assert.rejects(run({
    env, now,
    fetcher: async () => ++count === 1
      ? json({ success: true, result: { response: dinner } })
      : json({ success: false }, 429),
  }), /HTTP 429/);
  assert.equal(count, 2);
});
