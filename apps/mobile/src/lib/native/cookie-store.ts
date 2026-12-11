import CookieManager from "@react-native-cookies/cookies";
import type { CookieStoreLike } from "../session/cookie-store";

const EXPIRED_TIMESTAMP = "1970-01-01T00:00:00.000+00:00";

async function clearUrlCookiesForEngine(
  url: string,
  useWebKit: boolean,
): Promise<void> {
  try {
    const parsed = new URL(url);
    const existing = await CookieManager.get(url, useWebKit);
    for (const [name, cookie] of Object.entries(existing)) {
      await CookieManager.set(
        url,
        {
          name,
          value: "",
          domain: cookie.domain ?? parsed.hostname,
          path: cookie.path ?? "/",
          secure: Boolean(cookie.secure),
          httpOnly: Boolean(cookie.httpOnly),
          expires: EXPIRED_TIMESTAMP,
        },
        useWebKit,
      );
    }
  } catch {
    void 0;
  }
}

export const nativeCookieStore: CookieStoreLike = {
  set: (url, cookie, useWebKit) => CookieManager.set(url, cookie, useWebKit),
  async clearForUrl(url) {
    await clearUrlCookiesForEngine(url, false);
    await clearUrlCookiesForEngine(url, true);
  },
};
