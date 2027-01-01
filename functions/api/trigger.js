const REPO = 'jhjhc1483/weather';
const WORKFLOW = 'weather-update.yml';
const COOL_DOWN_MS = 30 * 60 * 1000;
const RUNNING_MS = 3 * 60 * 1000;       // 수집 제한시간. 이보다 오래 대기 중인 실행은 갱신을 막지 않는다
const CLOCK_TOLERANCE_MS = 60 * 1000;   // 버튼은 사용자 기기의 시계로 30분을 재므로 그 오차만큼 여유를 둔다

function respond(status, body, headers) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }
  });
}

function callGitHub(env, path, options) {
  return fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/${path}`, {
    ...options,
    headers: {
      'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
      'Accept': 'application/vnd.github.v3+json',
      'User-Agent': 'Cloudflare-Pages'
    }
  });
}

// 지금 갱신하면 안 되는 이유. 갱신해도 되면 null. 확인 자체가 안 되면 갱신을 막지 않는다.
async function findBlockReason(env, requestUrl) {
  try {
    const res = await (env.ASSETS || globalThis).fetch(new URL('/data/weather.json', requestUrl));
    const elapsed = Date.now() - Date.parse((await res.json()).updated_at);
    if (elapsed < COOL_DOWN_MS - CLOCK_TOLERANCE_MS) {
      const minutes = Math.max(1, Math.ceil((COOL_DOWN_MS - elapsed) / 60000));
      return `갱신한 지 30분이 지나지 않았습니다. 약 ${minutes}분 후 다시 시도해 주세요.`;
    }
  } catch (error) {
    console.log('갱신 시각 확인 실패:', error.message);
  }
  try {
    const res = await callGitHub(env, 'runs?per_page=1&branch=main');
    const run = (await res.json()).workflow_runs[0];
    if (run && run.status !== 'completed' && Date.now() - Date.parse(run.created_at) < RUNNING_MS) {
      return '이미 갱신하고 있습니다. 1~3분 뒤에 반영됩니다.';
    }
  } catch (error) {
    console.log('진행 중인 수집 확인 실패:', error.message);
  }
  return null;
}

export async function onRequest({ request, env }) {
  // 주소를 직접 열기만 해도(GET) 수집이 시작되지 않도록 갱신 버튼의 요청(POST)만 받는다
  if (request.method !== 'POST') {
    return respond(405, { success: false, error: '사이트의 [지금 갱신] 버튼으로만 갱신할 수 있습니다.' }, { 'Allow': 'POST' });
  }

  const blockReason = await findBlockReason(env, request.url);
  if (blockReason) return respond(429, { success: false, error: blockReason });

  try {
    const response = await callGitHub(env, 'dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main' }) });
    if (!response.ok) return respond(response.status, { success: false, error: await response.text() });
    return respond(200, { success: true });
  } catch (error) {
    return respond(500, { success: false, error: error.message });
  }
}
