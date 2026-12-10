-- JH파트너 보험연구소 · 상담 신청 DB 스키마
CREATE TABLE IF NOT EXISTS applications (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at        TEXT    NOT NULL,              -- 신청 시각 (ISO, UTC)
  name              TEXT    NOT NULL,
  phone             TEXT    NOT NULL,              -- 010-1234-5678 형식으로 정규화
  birth_year        INTEGER NOT NULL,
  region            TEXT    NOT NULL,
  topics            TEXT    NOT NULL DEFAULT '[]', -- JSON 배열
  contact           TEXT    NOT NULL,              -- 전화/문자/카카오톡
  consent_required  INTEGER NOT NULL,              -- 개인정보 수집·이용(필수) 동의 1
  consent_marketing INTEGER NOT NULL DEFAULT 0,    -- 안내 수신(선택) 동의 0/1
  consent_version   TEXT    NOT NULL,              -- 동의 문구 버전
  consent_at        TEXT    NOT NULL,              -- 동의 시각
  status            TEXT    NOT NULL DEFAULT '신규', -- 신규/연락중/상담완료/보류
  memo              TEXT    NOT NULL DEFAULT '',
  closed_at         TEXT,                          -- 상담완료 처리 시각 (보유기간 1년 기준점)
  email_sent        INTEGER NOT NULL DEFAULT 0,
  ip_hash           TEXT,                          -- IP 원문 대신 해시만 보관 (중복·남용 방지)
  updated_at        TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_created ON applications(created_at);
CREATE INDEX IF NOT EXISTS idx_app_status  ON applications(status);

-- 파기 기록: 개인정보 없이 '언제, 왜 파기했는지'만 남김
CREATE TABLE IF NOT EXISTS destruction_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id        INTEGER NOT NULL,
  applied_at    TEXT    NOT NULL,
  destroyed_at  TEXT    NOT NULL,
  reason        TEXT    NOT NULL                   -- 동의철회 / 보유기간만료 / 관리자삭제
);

-- 남용 방지 (신청·로그인 시도 횟수)
CREATE TABLE IF NOT EXISTS rate_limits (
  k      TEXT PRIMARY KEY,                         -- 'apply:<iphash>' / 'login:<iphash>'
  cnt    INTEGER NOT NULL,
  reset  INTEGER NOT NULL                          -- epoch ms
);
