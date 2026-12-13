export function isDbReadsEnabled(): boolean {
  return process.env.DB_READS === "on" && Boolean(process.env.DATABASE_URL);
}
