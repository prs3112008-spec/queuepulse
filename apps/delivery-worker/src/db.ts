import pg from "pg";

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
});

export async function checkDb(): Promise<boolean> {
  if (!process.env.DATABASE_URL) return false;
  const res = await pool.query("SELECT 1 AS ok");
  return res.rows[0]?.ok === 1;
}
