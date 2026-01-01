import pg from "pg";
import { plantCanary } from "./canary.js";

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/postgres",
  connectionTimeoutMillis: 3000,
  max: 5,
});

pool.on("error", (error) => console.error("idle postgres client error", error.message));

plantCanary(pool);
