CREATE TABLE health_probe (
  id integer PRIMARY KEY,
  nonce text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
