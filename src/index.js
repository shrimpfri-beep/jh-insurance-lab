// JH파트너 보험연구소 · 상담 신청 접수 + 관리자 API (Cloudflare Worker)
// 정적 화면은 public/ 폴더(assets)가 내보내고, /api/* 요청만 이 코드가 처리합니다.

const CONSENT_VERSION = 'consent-v1-2026-12-08';
const REGIONS = ['광주', '목포·무안', '화순', '순천', '부산', '제주', '그 외 지역'];
const TOPICS = ['전체 보장분석', '암', '뇌·심장', '실손', '간병·치매', '보험료 점검'];
const CONTACTS = ['전화', '문자', '카카오톡'];
const STATUSES = ['신규', '연락중', '상담완료', '보류'];
const RETENTION_DAYS = 365;          // 상담 종료 후 1년
const SESSION_HOURS = 12;            // 관리자 로그인 유지 시간

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, env, ctx, url);
      return env.ASSETS.fetch(req);
    } catch (e) {
      console.error('unhandled', e && e.stack || e);
      return json({ ok: false, error: '서버 오류가 발생했어요. 잠시 후 다시 시도해 주세요.' }, 500);
    }
  },
  // 매일 03:00(KST) 보유기간이 지난 신청 자동 파기
  async scheduled(event, env, ctx) {
    ctx.waitUntil(purgeExpired(env));
  },
};

/* ---------------- 라우팅 ---------------- */
async function api(req, env, ctx, url) {
  const p = url.pathname, m = req.method;
  if (p === '/api/apply' && m === 'POST') return apply(req, env, ctx);
  if (p === '/api/admin/login' && m === 'POST') return login(req, env);
  if (p === '/api/admin/logout' && m === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': cookie('', 0) });

  if (p.startsWith('/api/admin/')) {
    if (!(await isAuthed(req, env))) return json({ ok: false, error: '로그인이 필요해요.' }, 401);
    if (m === 'POST' && req.headers.get('X-Requested-With') !== 'jh-admin') return json({ ok: false, error: '잘못된 요청이에요.' }, 403);
    if (p === '/api/admin/me' && m === 'GET') return json({ ok: true });
    if (p === '/api/admin/list' && m === 'GET') return list(env, url);
    if (p === '/api/admin/update' && m === 'POST') return update(req, env);
    if (p === '/api/admin/destroy' && m === 'POST') return destroy(req, env);
    if (p === '/api/admin/resend' && m === 'POST') return resend(req, env);
    if (p === '/api/admin/export' && m === 'GET') return exportCsv(env);
  }
  return json({ ok: false, error: 'Not found' }, 404);
}

/* ---------------- 신청 접수 ---------------- */
async function apply(req, env, ctx) {
  if (!sameOrigin(req)) return json({ ok: false, error: '잘못된 요청이에요.' }, 403);
  let b;
  try { b = await req.json(); } catch { return json({ ok: false, error: '잘못된 요청이에요.' }, 400); }

  // 봇 차단용 숨김 칸: 사람은 비워 두므로 값이 있으면 조용히 성공 처리
  if (b.website) return json({ ok: true });

  const ipHash = await hashIp(req, env);
  if (!(await allow(env, 'apply:' + ipHash, 5, 10 * 60 * 1000)))
    return json({ ok: false, error: '신청이 너무 많아요. 10분 뒤 다시 시도하거나 1833-3019로 전화 주세요.' }, 429);

  const name = str(b.name, 30);
  const phone = normPhone(b.phone);
  const year = parseInt(b.birthYear, 10);
  const region = REGIONS.includes(b.region) ? b.region : '';
  const topics = Array.isArray(b.topics) ? [...new Set(b.topics.filter(t => TOPICS.includes(t)))] : [];
  const contact = CONTACTS.includes(b.contact) ? b.contact : '';
  const thisYear = new Date().getUTCFullYear();

  const miss = [];
  if (!name) miss.push('성함');
  if (!phone) miss.push('연락처');
  if (!(year >= 1930 && year <= thisYear - 14)) miss.push('출생연도');
  if (!region) miss.push('거주 지역');
  if (!contact) miss.push('연락 방법');
  if (b.consentRequired !== true) miss.push('개인정보 수집·이용 동의(필수)');
  if (miss.length) return json({ ok: false, error: '다음 항목을 확인해 주세요: ' + miss.join(', ') }, 400);

  const now = new Date().toISOString();
  const r = await env.DB.prepare(
    `INSERT INTO applications (created_at,name,phone,birth_year,region,topics,contact,consent_required,consent_marketing,consent_version,consent_at,ip_hash,updated_at)
     VALUES (?,?,?,?,?,?,?,1,?,?,?,?,?)`
  ).bind(now, name, phone, year, region, JSON.stringify(topics), contact, b.consentMarketing === true ? 1 : 0, CONSENT_VERSION, now, ipHash, now).run();
  const id = r.meta.last_row_id;

  ctx.waitUntil(notify(env, id));
  return json({ ok: true, id });
}

/* ---------------- 메일 알림 ---------------- */
async function notify(env, id) {
  const a = await env.DB.prepare('SELECT * FROM applications WHERE id=?').bind(id).first();
  if (!a) return false;
  if (!env.EMAIL || !env.NOTIFY_TO || !env.MAIL_FROM) { console.warn('메일 설정 없음: NOTIFY_TO / MAIL_FROM / EMAIL 바인딩 확인'); return false; }
  const topics = JSON.parse(a.topics || '[]').join(', ') || '-';
  const kst = toKst(a.created_at);
  const rows = [
    ['신청번호', '#' + a.id], ['신청시각', kst], ['성함', a.name], ['연락처', a.phone],
    ['출생연도', a.birth_year + '년'], ['거주 지역', a.region], ['관심 분야', topics], ['연락 방법', a.contact],
    ['필수 동의', '동의 (' + a.consent_version + ')'], ['안내 수신(선택)', a.consent_marketing ? '동의' : '미동의'],
  ];
  const text = '[보험연구소] 새 보장분석 상담 신청\n\n' + rows.map(([k, v]) => `${k}: ${v}`).join('\n') +
    '\n\n관리자 페이지에서 상태를 관리하세요.\n※ 고객 개인정보가 포함된 메일입니다. 전달·공유하지 마세요.';
  const html = `<div style="font-family:-apple-system,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;max-width:520px;margin:0 auto;color:#191F28">
  <p style="font-size:14px;color:#3182F6;font-weight:700;margin:0 0 6px">JH파트너 보험연구소</p>
  <h1 style="font-size:22px;margin:0 0 20px">새 보장분석 상담 신청이 들어왔어요</h1>
  <table style="width:100%;border-collapse:collapse;font-size:15px;background:#F9FAFB;border-radius:12px">
  ${rows.map(([k, v]) => `<tr><td style="padding:10px 16px;color:#6B7684;width:120px">${esc(k)}</td><td style="padding:10px 16px;font-weight:600">${esc(String(v))}</td></tr>`).join('')}
  </table>
  <p style="font-size:13px;color:#8B95A1;margin-top:20px">※ 고객 개인정보가 포함된 메일입니다. 전달·공유하지 말고, 상담이 끝나면 메일함에서도 삭제해 주세요.</p></div>`;
  try {
    await env.EMAIL.send({
      to: env.NOTIFY_TO,
      from: { email: env.MAIL_FROM, name: 'JH파트너 보험연구소' },
      subject: `[보험연구소] 새 상담 신청 #${a.id} · ${a.name} · ${a.region}`,
      html, text,
    });
    await env.DB.prepare('UPDATE applications SET email_sent=1 WHERE id=?').bind(id).run();
    return true;
  } catch (e) {
    console.error('메일 발송 실패', e && (e.code || '') , e && e.message);
    return false;
  }
}

/* ---------------- 관리자 ---------------- */
async function login(req, env) {
  if (!env.ADMIN_PASSWORD) return json({ ok: false, error: '관리자 비밀번호(ADMIN_PASSWORD)가 설정되지 않았어요.' }, 500);
  const ipHash = await hashIp(req, env);
  const key = 'login:' + ipHash;
  const row = await env.DB.prepare('SELECT cnt,reset FROM rate_limits WHERE k=?').bind(key).first();
  if (row && row.reset > Date.now() && row.cnt >= 10) return json({ ok: false, error: '로그인 시도가 너무 많아요. 15분 뒤 다시 시도해 주세요.' }, 429);
  let b; try { b = await req.json(); } catch { b = {}; }
  const ok = await safeEqual(String(b.password || ''), env.ADMIN_PASSWORD);
  if (!ok) {
    await allow(env, key, 10, 15 * 60 * 1000);
    return json({ ok: false, error: '비밀번호가 맞지 않아요.' }, 401);
  }
  await env.DB.prepare('DELETE FROM rate_limits WHERE k=?').bind(key).run();
  const exp = Date.now() + SESSION_HOURS * 3600 * 1000;
  const token = exp + '.' + await sign(env, String(exp));
  return json({ ok: true }, 200, { 'Set-Cookie': cookie(token, SESSION_HOURS * 3600) });
}

async function isAuthed(req, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const c = (req.headers.get('Cookie') || '').split(/;\s*/).find(s => s.startsWith('jh_admin='));
  if (!c) return false;
  const [exp, sig] = c.slice(9).split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(sig, await sign(env, exp));
}

async function list(env, url) {
  await purgeExpired(env); // 열 때마다 만료 건 정리 (Cron 보조)
  const status = url.searchParams.get('status') || '';
  const q = (url.searchParams.get('q') || '').trim();
  let sql = 'SELECT * FROM applications WHERE 1=1', args = [];
  if (STATUSES.includes(status)) { sql += ' AND status=?'; args.push(status); }
  if (q) { sql += ' AND (name LIKE ? OR phone LIKE ? OR memo LIKE ?)'; const l = '%' + q + '%'; args.push(l, l, l); }
  sql += ' ORDER BY id DESC LIMIT 500';
  const { results } = await env.DB.prepare(sql).bind(...args).all();
  const counts = await env.DB.prepare(
    `SELECT status, COUNT(*) n FROM applications GROUP BY status`).all();
  const today = kstDayStartIso();
  const t = await env.DB.prepare('SELECT COUNT(*) n FROM applications WHERE created_at>=?').bind(today).first();
  const unsent = await env.DB.prepare('SELECT COUNT(*) n FROM applications WHERE email_sent=0').first();
  const destroyed = await env.DB.prepare('SELECT COUNT(*) n FROM destruction_log').first();
  const c = {}; (counts.results || []).forEach(r => c[r.status] = r.n);
  return json({ ok: true, items: results, stats: { byStatus: c, today: t.n, unsent: unsent.n, destroyed: destroyed.n } });
}

async function update(req, env) {
  const b = await req.json();
  const id = parseInt(b.id, 10);
  const a = await env.DB.prepare('SELECT status FROM applications WHERE id=?').bind(id).first();
  if (!a) return json({ ok: false, error: '없는 신청이에요.' }, 404);
  const status = STATUSES.includes(b.status) ? b.status : a.status;
  const memo = str(b.memo, 2000, true);
  const now = new Date().toISOString();
  // 상담완료로 바뀔 때 보유기간 기준 시각 기록, 다른 상태로 되돌리면 해제
  const closedSql = status === '상담완료' ? (a.status === '상담완료' ? 'closed_at' : '?') : 'NULL';
  const stmt = `UPDATE applications SET status=?, memo=?, updated_at=?, closed_at=${closedSql} WHERE id=?`;
  const args = closedSql === '?' ? [status, memo, now, now, id] : [status, memo, now, id];
  await env.DB.prepare(stmt).bind(...args).run();
  return json({ ok: true });
}

async function destroy(req, env) {
  const b = await req.json();
  const id = parseInt(b.id, 10);
  const reason = ['동의철회', '관리자삭제'].includes(b.reason) ? b.reason : '관리자삭제';
  const a = await env.DB.prepare('SELECT id, created_at FROM applications WHERE id=?').bind(id).first();
  if (!a) return json({ ok: false, error: '없는 신청이에요.' }, 404);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO destruction_log (app_id,applied_at,destroyed_at,reason) VALUES (?,?,?,?)').bind(a.id, a.created_at, new Date().toISOString(), reason),
    env.DB.prepare('DELETE FROM applications WHERE id=?').bind(id),
  ]);
  return json({ ok: true });
}

async function resend(req, env) {
  const b = await req.json();
  const ok = await notify(env, parseInt(b.id, 10));
  return ok ? json({ ok: true }) : json({ ok: false, error: '메일을 보내지 못했어요. 메일 설정(NOTIFY_TO, MAIL_FROM, 발신 도메인)을 확인해 주세요.' }, 500);
}

async function exportCsv(env) {
  const { results } = await env.DB.prepare('SELECT * FROM applications ORDER BY id DESC').all();
  const head = ['신청번호', '신청시각(KST)', '성함', '연락처', '출생연도', '거주지역', '관심분야', '연락방법', '선택동의', '상태', '메모', '상담완료시각(KST)'];
  const lines = [head, ...results.map(a => [a.id, toKst(a.created_at), a.name, a.phone, a.birth_year, a.region,
    JSON.parse(a.topics || '[]').join(' / '), a.contact, a.consent_marketing ? '동의' : '미동의', a.status, a.memo, a.closed_at ? toKst(a.closed_at) : ''])];
  const csv = '﻿' + lines.map(r => r.map(v => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;           // 엑셀 수식 주입 방지
    return '"' + s.replace(/"/g, '""') + '"';
  }).join(',')).join('\r\n');
  const d = toKst(new Date().toISOString()).slice(0, 10);
  return new Response(csv, { headers: {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="jh-applications-${d}.csv"`,
    'Cache-Control': 'no-store',
  } });
}

/* ---------------- 보유기간 만료 파기 ---------------- */
async function purgeExpired(env) {
  const cut = new Date(Date.now() - RETENTION_DAYS * 864e5).toISOString();
  // 상담완료는 완료 후 1년, 그 외 상태는 신청 후 1년이 지나면 파기
  const { results } = await env.DB.prepare(
    'SELECT id, created_at FROM applications WHERE COALESCE(closed_at, created_at) < ?').bind(cut).all();
  if (results.length) {
    const now = new Date().toISOString();
    const stmts = [];
    for (const a of results) {
      stmts.push(env.DB.prepare('INSERT INTO destruction_log (app_id,applied_at,destroyed_at,reason) VALUES (?,?,?,?)').bind(a.id, a.created_at, now, '보유기간만료'));
      stmts.push(env.DB.prepare('DELETE FROM applications WHERE id=?').bind(a.id));
    }
    await env.DB.batch(stmts);
  }
  await env.DB.prepare('DELETE FROM rate_limits WHERE reset < ?').bind(Date.now()).run();
  return results.length;
}

/* ---------------- 도구 ---------------- */
function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
}
function cookie(v, maxAge) {
  return `jh_admin=${v}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}
function str(v, max, allowEmpty) {
  const s = String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, allowEmpty ? (c => c === '\n' ? '\n' : '') : '').trim();
  return s.slice(0, max);
}
function normPhone(v) {
  const d = String(v || '').replace(/\D/g, '');
  if (!/^0\d{9,10}$/.test(d)) return '';
  if (d.startsWith('02')) return d.length === 9 ? `02-${d.slice(2, 5)}-${d.slice(5)}` : `02-${d.slice(2, 6)}-${d.slice(6)}`;
  return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`;
}
function esc(s) { return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function toKst(iso) {
  const d = new Date(new Date(iso).getTime() + 9 * 3600 * 1000);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}
function kstDayStartIso() {
  const k = new Date(Date.now() + 9 * 3600 * 1000);
  k.setUTCHours(0, 0, 0, 0);
  return new Date(k.getTime() - 9 * 3600 * 1000).toISOString();
}
function sameOrigin(req) {
  const o = req.headers.get('Origin');
  return !o || o === new URL(req.url).origin;
}
async function allow(env, key, max, windowMs) {
  const now = Date.now();
  const row = await env.DB.prepare('SELECT cnt, reset FROM rate_limits WHERE k=?').bind(key).first();
  if (!row || row.reset < now) {
    await env.DB.prepare('INSERT OR REPLACE INTO rate_limits (k,cnt,reset) VALUES (?,1,?)').bind(key, now + windowMs).run();
    return true;
  }
  if (row.cnt >= max) return false;
  await env.DB.prepare('UPDATE rate_limits SET cnt=cnt+1 WHERE k=?').bind(key).run();
  return true;
}
const enc = new TextEncoder();
async function hmac(keyStr, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  return [...new Uint8Array(sig)].map(x => x.toString(16).padStart(2, '0')).join('');
}
function sign(env, msg) { return hmac('session:' + env.ADMIN_PASSWORD, msg); }
async function hashIp(req, env) {
  const ip = req.headers.get('CF-Connecting-IP') || 'local';
  return (await hmac('ip:' + (env.IP_SALT || env.ADMIN_PASSWORD || 'jh'), ip)).slice(0, 32);
}
async function safeEqual(a, b) {
  // 길이·내용 차이로 시간이 달라지지 않도록 해시끼리 비교
  const [x, y] = await Promise.all([hmac('cmp', a), hmac('cmp', b)]);
  let r = 0; for (let i = 0; i < x.length; i++) r |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return r === 0;
}
