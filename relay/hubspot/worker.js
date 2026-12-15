// HubSpot中継サーバー（Cloudflare Workers 用）
// 発注書作成ツール（ブラウザ）は、HubSpotのAPIを直接呼べない(CORS)ため、このWorkerが代わりに呼ぶ。
// HubSpotのトークンは、このWorkerのシークレット（環境変数）にだけ置く。コード・ブラウザ・Gitには置かない。
//
// 環境変数（シークレット）:
//   HUBSPOT_TOKEN  : HubSpotのPrivate Appのアクセストークン（pat-…）
//   RELAY_TOKEN    : ツールが送る合言葉（自分で決めた長いランダム文字列）
//   ZOOM_ACCOUNT_ID / ZOOM_CLIENT_ID / ZOOM_CLIENT_SECRET : （Zoomの要約を自動で取るときだけ）Zoom の Server-to-Server OAuth アプリの値
//   ALLOWED_ORIGIN : ツールを開くURLの元（例: https://kizunayyamamoto-afk.github.io。末尾の / なし）
//
// 使えるAPI（これ以外は404。HubSpotの任意のAPIを中継することはしない）:
//   GET  /crm/v3/objects/deals/{取引ID}                      … 取引の読み取り
//   GET  /crm/v3/pipelines/deals                              … 取引のパイプラインとステージの名前（日本語の表示名）の読み取り
//   GET  /crm/v3/owners/{担当者ID}                           … 取引の担当者（営業）の名前の読み取り
//   GET  /crm/v3/objects/companies/{会社ID}                  … 会社の読み取り
//   GET  /crm/v4/objects/deals/{取引ID}/associations/companies … 取引に紐づく会社のID
//   POST /crm/v3/objects/deals/search                        … 取引を、顧客名で探す（読み取りだけ。検索語・件数・返すプロパティを制限）
//   POST /crm/v3/objects/tickets                              … チケットの新規作成（取引・会社への紐づけつき）
//   GET  /zoom/conversations?from=YYYY-MM-DD&to=YYYY-MM-DD    … Zoom Revenue Accelerator の商談(会話)の一覧（読み取りだけ）
//   GET  /zoom/conversations/{ID}                            … 1件の詳細と、内容分析（要約）の読み取り
//   POST /crm/v3/objects/notes                                … メモ(ノート)の新規作成（チケット・取引・会社への紐づけつき）

'use strict';

const HUBSPOT_API = 'https://api.hubapi.com';
const ROUTES = [
  { method: 'GET', re: /^\/crm\/v3\/objects\/deals\/\d{1,20}$/ },
  { method: 'GET', re: /^\/crm\/v3\/objects\/companies\/\d{1,20}$/ },
  { method: 'GET', re: /^\/crm\/v3\/owners\/\d{1,20}$/ },
  { method: 'GET', re: /^\/crm\/v3\/pipelines\/deals$/ },
  { method: 'GET', re: /^\/crm\/v4\/objects\/deals\/\d{1,20}\/associations\/companies$/ },
  { method: 'POST', re: /^\/crm\/v3\/objects\/deals\/search$/ },
  { method: 'POST', re: /^\/crm\/v3\/objects\/tickets$/ },
  { method: 'POST', re: /^\/crm\/v3\/objects\/notes$/ },
];
const QUERY_RE = /^[A-Za-z0-9_,=&.%\-]*$/;           // properties=a,b&associations=companies など
const PROP_NAME_RE = /^[a-z][a-z0-9_]{0,99}$/;       // HubSpotのプロパティ内部名
const ALLOWED_ASSOC_TYPES = new Set([26, 28]);       // チケット→会社 / チケット→取引（HubSpot定義）
const NOTE_ASSOC_TYPES = new Set([228, 214, 190]);    // メモ→チケット / メモ→取引 / メモ→会社（HubSpot定義）
const SEARCH_PROPS = new Set(['dealname', 'dealstage', 'pipeline', 'closedate', 'amount', 'hs_lastmodifieddate']);   // 検索で返してよいプロパティ
const MAX_NOTE_BODY = 60000;
const MAX_BODY = 200000;

const json = (body, status, cors) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', ...cors },
});

// 比較にかかる時間を一定にする（合言葉の当てずっぽう対策）
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// チケット作成の本文を検証する（properties と associations だけ。紐づけ先は、取引・会社だけ）
function validateTicketBody(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return '本文の形式が正しくありません。';
  for (const k of Object.keys(b)) if (k !== 'properties' && k !== 'associations') return `許可していない項目です: ${k}`;
  const props = b.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return 'properties がありません。';
  for (const [k, v] of Object.entries(props)) {
    if (!PROP_NAME_RE.test(k)) return `プロパティ名が正しくありません: ${k}`;
    if (typeof v !== 'string') return `プロパティの値は文字列にしてください: ${k}`;
  }
  const assoc = b.associations === undefined ? [] : b.associations;
  if (!Array.isArray(assoc) || assoc.length > 4) return 'associations の形式が正しくありません。';
  for (const a of assoc) {
    if (!a || !a.to || !/^\d{1,20}$/.test(String(a.to.id)) || !Array.isArray(a.types) || a.types.length > 2) return 'associations の形式が正しくありません。';
    for (const t of a.types) {
      if (t.associationCategory !== 'HUBSPOT_DEFINED' || !ALLOWED_ASSOC_TYPES.has(Number(t.associationTypeId))) return '許可していない紐づけの種類です。';
    }
  }
  return '';
}

// メモ作成の本文を検証する（properties は hs_timestamp と hs_note_body だけ。本文は、<br> 以外のタグを許さない）
function validateNoteBody(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return '本文の形式が正しくありません。';
  for (const k of Object.keys(b)) if (k !== 'properties' && k !== 'associations') return `許可していない項目です: ${k}`;
  const props = b.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return 'properties がありません。';
  for (const k of Object.keys(props)) if (k !== 'hs_timestamp' && k !== 'hs_note_body') return `許可していないプロパティです: ${k}`;
  if (typeof props.hs_note_body !== 'string' || !props.hs_note_body || props.hs_note_body.length > MAX_NOTE_BODY) return 'メモの本文が正しくありません。';
  if (/<(?!br\s*\/?>)/i.test(props.hs_note_body)) return 'メモの本文に、使えないタグが含まれています。';
  if (props.hs_timestamp !== undefined && typeof props.hs_timestamp !== 'string' && typeof props.hs_timestamp !== 'number') return 'hs_timestamp の形式が正しくありません。';
  const assoc = b.associations === undefined ? [] : b.associations;
  if (!Array.isArray(assoc) || assoc.length > 3) return 'associations の形式が正しくありません。';
  for (const a of assoc) {
    if (!a || !a.to || !/^\d{1,20}$/.test(String(a.to.id)) || !Array.isArray(a.types) || a.types.length > 1) return 'associations の形式が正しくありません。';
    for (const t of a.types) {
      if (t.associationCategory !== 'HUBSPOT_DEFINED' || !NOTE_ASSOC_TYPES.has(Number(t.associationTypeId))) return '許可していない紐づけの種類です。';
    }
  }
  return '';
}

// 取引の検索の本文を検証する（query・limit・properties だけ。検索語は短い文字列、件数は10件まで）
function validateSearchBody(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return '本文の形式が正しくありません。';
  for (const k of Object.keys(b)) if (k !== 'query' && k !== 'limit' && k !== 'properties') return `許可していない項目です: ${k}`;
  if (typeof b.query !== 'string' || !b.query.trim() || b.query.length > 100 || /[\u0000-\u001f]/.test(b.query)) return '検索語が正しくありません。';
  if (b.limit !== undefined && (!Number.isInteger(b.limit) || b.limit < 1 || b.limit > 10)) return 'limit は1〜10の整数にしてください。';
  if (b.properties !== undefined) {
    if (!Array.isArray(b.properties) || b.properties.length > 10 || !b.properties.every(x => SEARCH_PROPS.has(x))) return '許可していないプロパティです。';
  }
  return '';
}

/* ---------- Zoom Revenue Accelerator（要約の自動取得。読み取りだけ） ---------- */
const ZOOM_API = 'https://api.zoom.us/v2';
const ZOOM_TOKEN_URL = 'https://zoom.us/oauth/token';
// 商談のID。Zoomのものは、/ . : などや、長いものを含む場合がある。空白・制御文字・「..」は通さない(パスは、必ず encodeURIComponent で送る)
const ZOOM_ID_RE = /^[^\s\u0000-\u001F\u007F]{1,500}$/u;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
let cachedZoomToken = null;   // { value, expiresAt }

async function zoomToken(env) {
  if (cachedZoomToken && cachedZoomToken.expiresAt > Date.now() + 60000) return cachedZoomToken.value;
  // 貼り付けたときに混ざる前後の空白・改行を除く
  const accountId = String(env.ZOOM_ACCOUNT_ID).trim();
  const basic = btoa(`${String(env.ZOOM_CLIENT_ID).trim()}:${String(env.ZOOM_CLIENT_SECRET).trim()}`);
  const res = await fetch(`${ZOOM_TOKEN_URL}?grant_type=account_credentials&account_id=${encodeURIComponent(accountId)}`, {
    method: 'POST',
    headers: { authorization: `Basic ${basic}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    // Zoomが返した理由(error / reason)を添える。鍵の値は含まれない
    const why = [data && data.error, data && data.reason].filter(x => typeof x === 'string' && x).join(' / ').slice(0, 200);
    const err = new Error('Zoomの認証に失敗しました。アカウントID・クライアントID・シークレットを確認してください。' + (why ? ` [Zoomの応答 HTTP ${res.status}: ${why}]` : ` [Zoomの応答 HTTP ${res.status}]`));
    err.status = 502;
    throw err;
  }
  cachedZoomToken = { value: data.access_token, expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
  return cachedZoomToken.value;
}

async function zoomGet(env, path) {
  // 権限(scope)を足した直後は、保存してあるトークンに、新しい権限が入っていない。権限エラー(4700)・無効なトークン(401)のときは、トークンを取り直して、1回だけやり直す
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await zoomToken(env);
    const res = await fetch(`${ZOOM_API}${path}`, { headers: { authorization: `Bearer ${token}` } });
    // JSONでない応答(空・文章)も、原因が分かるように、先頭だけ残す
    const raw = await res.text().catch(() => '');
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
    if (data === null && !res.ok) data = { message: raw ? raw.slice(0, 200) : '(空の応答)' };
    const stale = res.status === 401 || (data && data.code === 4700);
    if (stale && attempt === 0) { cachedZoomToken = null; continue; }
    return { ok: res.ok, status: res.status, data };
  }
}

// /zoom/... の処理。GETだけ。Zoomの任意のAPIは中継しない
async function handleZoom(request, env, url, cors) {
  if (request.method !== 'GET') return json({ error: '許可していない操作です。' }, 404, cors);
  if (!env.ZOOM_ACCOUNT_ID || !env.ZOOM_CLIENT_ID || !env.ZOOM_CLIENT_SECRET) {
    return json({ error: '中継サーバーにZoomの設定がありません。' }, 500, cors);
  }
  try {
    if (url.pathname === '/zoom/conversations') {
      const from = url.searchParams.get('from') || '';
      const to = url.searchParams.get('to') || '';
      if (!DATE_RE.test(from) || !DATE_RE.test(to)) return json({ error: 'from / to は YYYY-MM-DD で指定してください。' }, 400, cors);
      // 続きのページ(next_page_token)。形式を検証した値だけ通す
      const npt = url.searchParams.get('next_page_token') || '';
      if (npt && !/^[^\s\u0000-\u001F\u007F]{1,500}$/u.test(npt)) return json({ error: 'next_page_token の形式が正しくありません。' }, 400, cors);
      const r = await zoomGet(env, `/zra/conversations?from=${from}&to=${to}&page_size=50${npt ? '&next_page_token=' + encodeURIComponent(npt) : ''}`);
      return json(r.ok ? r.data : { error: 'Zoomから一覧を取得できませんでした。', zoomStatus: r.status, zoom: r.data }, r.ok ? 200 : 502, cors);
    }
    const m = url.pathname.match(/^\/zoom\/conversations\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (!ZOOM_ID_RE.test(id) || id.includes('..')) {
        // 何が悪いかが分かるように、長さと、使えない文字(コード)を添える。IDの中身は返さない
        const bad = [...id].filter(c => /[\s\u0000-\u001F\u007F]/u.test(c)).slice(0, 5).map(c => 'U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'));
        return json({ error: `IDの形式が正しくありません(長さ ${id.length}${bad.length ? '、使えない文字 ' + bad.join(' ') : ''}${id.includes('..') ? '、「..」を含む' : ''})。` }, 400, cors);
      }
      // Zoomの仕様: IDが「/」で始まる、または「//」を含むときは、二重にエンコードする
      let enc = encodeURIComponent(id);
      if (id.startsWith('/') || id.includes('//')) enc = encodeURIComponent(enc);
      let detail = await zoomGet(env, `/zra/conversations/${enc}`);
      // 記号を含むIDは、エンコードの仕方で通らないことがある。400・404のときは、もう一方のエンコード(二重)で、1回だけやり直す
      const enc2 = encodeURIComponent(encodeURIComponent(id));
      if (!detail.ok && (detail.status === 400 || detail.status === 404) && enc2 !== enc) {
        const retry = await zoomGet(env, `/zra/conversations/${enc2}`);
        if (retry.ok) { detail = retry; enc = enc2; }
      }
      if (!detail.ok) {
        // IDの中身は返さず、形の特徴だけ添える(原因の切り分け用)
        const idInfo = `長さ${id.length}${id.includes('/') ? '・/あり' : ''}${id.includes('+') ? '・+あり' : ''}${id.includes('=') ? '・=あり' : ''}${/[^\x21-\x7E]/.test(id) ? '・非ASCIIあり' : ''}`;
        return json({ error: 'Zoomから商談の詳細を取得できませんでした。', zoomStatus: detail.status, zoom: detail.data, idInfo }, 502, cors);
      }
      // 要約は内容分析（smartChapters）に入る。取れなくても、詳細だけ返す
      const analysis = await zoomGet(env, `/zra/conversations/${enc}/content_analysis?analysis_type=smartChapters`);
      return json({
        detail: detail.data,
        analysis: analysis.ok ? analysis.data : null,
        analysisError: analysis.ok ? null : { zoomStatus: analysis.status, zoom: analysis.data },
      }, 200, cors);
    }
    return json({ error: '許可していない操作です。' }, 404, cors);
  } catch (e) {
    return json({ error: e && e.message ? e.message : '中継サーバーでエラーが起きました。' }, (e && e.status) || 500, cors);
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('origin') || '';
    const allowed = env.ALLOWED_ORIGIN || '';
    const cors = {
      'access-control-allow-origin': allowed && origin === allowed ? allowed : 'null',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      vary: 'origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const auth = request.headers.get('authorization') || '';
    if (!env.RELAY_TOKEN || !safeEqual(auth, `Bearer ${env.RELAY_TOKEN}`)) {
      return json({ error: '合言葉（アクセストークン）が違います。' }, 401, cors);
    }
    const url = new URL(request.url);
    if (url.pathname.startsWith('/zoom/')) return handleZoom(request, env, url, cors);
    if (!env.HUBSPOT_TOKEN) return json({ error: '中継サーバーにHubSpotのトークンが設定されていません。' }, 500, cors);
    const route = ROUTES.find(r => r.method === request.method && r.re.test(url.pathname));
    if (!route) return json({ error: '許可していない操作です。' }, 404, cors);
    if (request.method === 'GET' && !QUERY_RE.test(url.search.replace(/^\?/, ''))) return json({ error: 'クエリの形式が正しくありません。' }, 400, cors);

    let body;
    if (request.method === 'POST') {
      const text = await request.text();
      if (text.length > MAX_BODY) return json({ error: '本文が大きすぎます。' }, 413, cors);
      let parsed;
      try { parsed = JSON.parse(text); } catch { return json({ error: '本文がJSONではありません。' }, 400, cors); }
      const bad = url.pathname === '/crm/v3/objects/notes' ? validateNoteBody(parsed)
        : url.pathname === '/crm/v3/objects/deals/search' ? validateSearchBody(parsed)
        : validateTicketBody(parsed);
      if (bad) return json({ error: bad }, 400, cors);
      body = JSON.stringify(parsed);
    }

    try {
      const res = await fetch(HUBSPOT_API + url.pathname + (request.method === 'GET' ? url.search : ''), {
        method: request.method,
        headers: { authorization: `Bearer ${env.HUBSPOT_TOKEN}`, 'content-type': 'application/json' },
        body,
      });
      const text = await res.text();   // HubSpotの応答(状態コード・本文)を、そのまま返す
      return new Response(text, { status: res.status, headers: { 'content-type': res.headers.get('content-type') || 'application/json', ...cors } });
    } catch {
      return json({ error: 'HubSpotに接続できませんでした。' }, 502, cors);
    }
  },
};
