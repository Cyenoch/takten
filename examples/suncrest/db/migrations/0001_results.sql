CREATE TABLE relay_results (
  match_id TEXT NOT NULL,
  player_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  PRIMARY KEY (match_id, player_id)
);
