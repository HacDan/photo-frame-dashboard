// Add the live-service marker to the <html> tag.
// The live page uses it to wait for a snapshot; the static demo must not get it.
// The regex accepts attribute order and quote style changes in the built index.html.
export function markServiceHtml(html) {
  if (/data-homehq-service\b/i.test(html)) return html;
  return html.replace(/<html\b([^>]*)>/i, '<html$1 data-homehq-service="1">');
}
