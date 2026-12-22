import { DuplicateCookie, parseCookies } from "./cookie.js";

/** What the host knows of the connection a document arrived on. */
export class HttpContext {
  readonly #cookies: Map<string, string>;
  #set: string[] = [];

  constructor(
    readonly clientIp: string,
    readonly userAgent: string | null,
    readonly origin: string | null,
    readonly host: string | null,
    cookieHeaders: readonly string[] = [],
  ) {
    this.#cookies = parseCookies(cookieHeaders);
  }

  /** Throws {@link DuplicateCookie} when two cookies share a name. */
  static fromHeaders(
    clientIp: string,
    headers: { userAgent?: string | null; origin?: string | null; host?: string | null; cookie?: readonly string[] },
  ): HttpContext {
    return new HttpContext(clientIp, headers.userAgent ?? null, headers.origin ?? null, headers.host ?? null, headers.cookie ?? []);
  }

  /** A cookie the browser sent. */
  cookie(name: string): string | undefined {
    return this.#cookies.get(name);
  }

  /** Queue `Set-Cookie` values for the response. */
  setCookies(values: readonly string[]): void {
    this.#set.push(...values);
  }

  /** The `Set-Cookie` values queued so far, and forget them. */
  takeCookies(): string[] {
    const out = this.#set;
    this.#set = [];
    return out;
  }
}

export { DuplicateCookie };
