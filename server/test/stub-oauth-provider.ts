// Test stand-in for @cloudflare/workers-oauth-provider, used only by test/build-worker.mjs, so test/worker.test.mjs
// can load src/worker.ts without the library. It skips token checks: a request with an x-test-props header reaches
// the API handler as if signed in with those props; everything else goes to the default handler.
export type OAuthHelpers = unknown;
export type OAuthResourceAuth = { scope: string[] };
export type ConsentDescription = unknown;
export class OAuthError extends Error { constructor(public code: string, _o?: unknown) { super(code); } }
export class AuthorizationError extends Error {}
export class CimdFetchError extends Error {}
export function insufficientScope(_auth: unknown, _scopes: string[]): Response { return new Response("insufficient scope", { status: 403 }); }
export class OAuthProvider<E> {
  constructor(private o: { apiRoute: string; apiHandler: { fetch: Function }; defaultHandler: { fetch: Function } }) {}
  async fetch(req: Request, env: E, ctx: any): Promise<Response> {
    const props = req.headers.get("x-test-props");
    if (new URL(req.url).pathname.startsWith(this.o.apiRoute) && props) {
      const p = JSON.parse(props);
      return this.o.apiHandler.fetch(req, env, { ...ctx, props: p.props, auth: { scope: p.scope } });
    }
    if (new URL(req.url).pathname.startsWith(this.o.apiRoute)) return new Response("unauthorized", { status: 401 });
    return this.o.defaultHandler.fetch(req, env, ctx);
  }
}
