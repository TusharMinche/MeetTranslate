/** Server config, read lazily so `next build` works without secrets. */
function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

export const env = {
  geminiKey: () => need('GEMINI_API_KEY'),
  databaseUrl: () => need('DATABASE_URL'),
  googleClientId: () => need('GOOGLE_CLIENT_ID'),
  dailyMinutes: () => Number(process.env.DAILY_MINUTES ?? 60),
  /** Only honoured outside production. */
  devAuthSecret: () => (process.env.NODE_ENV === 'production' ? undefined : process.env.DEV_AUTH_SECRET || undefined),
};
