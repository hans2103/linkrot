/**
 * Explains a failed API response. A JSON body is the service's own answer: its `message` is used.
 * Anything else (an HTML or empty 403/5xx page) came from something in front of the service,
 * so the error says that instead of reading like a token problem.
 */
export async function failureMessage(res, service) {
  const type = res.headers.get('content-type') || '';
  if (type.includes('json')) {
    try {
      return (await res.json()).message || res.statusText;
    } catch {}
    return res.statusText;
  }
  return `${res.statusText} (not a ${service} response; a proxy or Cloudflare rule may be blocking the request)`;
}
