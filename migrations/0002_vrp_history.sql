-- Add historical VRP scanner snapshots for real IV Rank calculation & CSV export

CREATE TABLE IF NOT EXISTS vrp_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  broker_mode TEXT NOT NULL,
  symbol TEXT NOT NULL,
  spot REAL NOT NULL,
  iv REAL NOT NULL,
  rv20 REAL NOT NULL,
  vrp_edge REAL NOT NULL,
  iv_rank REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_vrp_history_lookup
  ON vrp_history(broker_mode, symbol, id DESC);
