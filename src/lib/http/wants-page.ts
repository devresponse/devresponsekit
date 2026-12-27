/**
 * F-85: true when the caller is a browser navigation, which names `text/html`
 * in `Accept`: a redirect chain landing on a GET, or a page's form POST. Every
 * other caller keeps the JSON body and its status: `fetch` with
 * `Accept: application/json`, and a client that names no type at all (curl, and
 * Node's fetch as the drk-deploy consumer probe uses it, send a wildcard),
 * whose status is what an operator's check reads.
 */
export function wantsPage(request: { headers: Headers }): boolean {
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  return accept.includes("text/html") && !accept.includes("application/json");
}
