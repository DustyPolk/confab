/** The workerd module, which unit tests replace with `vi.mock`. Only the part `transport.ts` uses. */
declare module "cloudflare:sockets" {
  export function connect(
    address: { hostname: string; port: number },
    options?: { secureTransport?: "on" | "off" | "starttls"; allowHalfOpen?: boolean },
  ): never;
}
