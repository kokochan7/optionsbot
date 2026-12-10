-- Add max_equity_spreads column for correlated US equity ETF diversification cap
ALTER TABLE bot_config ADD COLUMN max_equity_spreads INTEGER NOT NULL DEFAULT 2;
