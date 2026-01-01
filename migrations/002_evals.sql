CREATE TABLE canaries (
  sha256 text PRIMARY KEY,
  paths text[] NOT NULL DEFAULT '{}',
  kernel_boot_id text,
  mount_ns text,
  hostname text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE evals (
  id text PRIMARY KEY,
  solutions jsonb NOT NULL,
  tests jsonb NOT NULL,
  status text NOT NULL,
  output jsonb,
  error text,
  crash_step text,
  crash_after integer,
  workflow_host text,
  workflow_pid integer,
  workflow_boot text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE scorecards (
  id bigserial PRIMARY KEY,
  eval_id text NOT NULL REFERENCES evals (id),
  solution integer NOT NULL,
  passed integer NOT NULL,
  total integer NOT NULL,
  exit_code integer NOT NULL,
  stdout text NOT NULL,
  stderr text NOT NULL
);

CREATE INDEX scorecards_eval_id ON scorecards (eval_id);

CREATE TABLE step_runs (
  run_id text NOT NULL REFERENCES evals (id),
  step text NOT NULL,
  completions integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_by_boot text,
  PRIMARY KEY (run_id, step)
);

CREATE TABLE crash_events (
  run_id text PRIMARY KEY REFERENCES evals (id),
  step text NOT NULL,
  boot_id text NOT NULL,
  completed_before jsonb NOT NULL,
  workflow_boot text,
  at timestamptz NOT NULL DEFAULT now()
);
