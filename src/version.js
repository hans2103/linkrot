// A release build defines these globals (bun build --define); plain Node runs get dev values.
export const VERSION = globalThis.LINKROT_VERSION ?? '0.0.0-dev';
export const BUILD_DATE = globalThis.LINKROT_BUILD_DATE ?? null;

// One user agent for every request linkrot makes. A bare `linkrot` is blocked by some proxies
// (Cloudflare answers 403); the browser-style "compatible" form gets through.
export const USER_AGENT = `Mozilla/5.0 (compatible; linkrot/${VERSION}; +https://github.com/hans2103/linkrot)`;
