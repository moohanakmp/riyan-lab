-- ATLAS weekly learning. Every Saturday (IST) ATLAS reviews the week's paper trades and the setups
-- the engine blocked, and writes suggested rule changes with their evidence. A suggestion changes
-- nothing until an admin approves it in the Agents tab; approved lessons tighten (or, for the
-- no-chase and trend gates only, loosen within fixed bounds) the Auto engine for that one asset.
CREATE TABLE IF NOT EXISTS agent_weekly_reviews (
 week date PRIMARY KEY,
 window_from timestamptz NOT NULL,
 window_to timestamptz NOT NULL,
 review jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS agent_lessons (
 id bigserial PRIMARY KEY,
 week date NOT NULL,
 symbol varchar(12) NOT NULL CHECK (symbol IN ('XAUUSD','XAGUSD','BTCUSD')),
 rule varchar(24) NOT NULL CHECK (rule IN ('skipSession','requireAligned','maxExt','adxMin','maxVolx','minScore','newsBuffer')),
 value varchar(40) NOT NULL,
 kind varchar(10) NOT NULL DEFAULT 'tighten' CHECK (kind IN ('tighten','loosen')),
 title varchar(200) NOT NULL,
 evidence varchar(600) NOT NULL,
 stats jsonb NOT NULL DEFAULT '{}'::jsonb,
 status varchar(12) NOT NULL DEFAULT 'SUGGESTED' CHECK (status IN ('SUGGESTED','APPROVED','REJECTED','RETIRED','EXPIRED')),
 created_at timestamptz NOT NULL DEFAULT now(),
 decided_at timestamptz,
 decided_by varchar(64),
 UNIQUE(week,symbol,rule,value)
);
CREATE INDEX IF NOT EXISTS agent_lessons_status ON agent_lessons(status,symbol);
