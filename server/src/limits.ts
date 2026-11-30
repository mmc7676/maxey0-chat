// Per-address limits on unauthenticated work (Workers Rate Limiting). A missing binding allows everything.
export async function allow(limiter: RateLimit | undefined, req: Request, what: string): Promise<boolean> {
  if (!limiter) return true;
  const ip = req.headers.get("CF-Connecting-IP") ?? "unknown";
  const { success } = await limiter.limit({ key: `${what}:${ip}` });
  return success;
}
