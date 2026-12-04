function nativeReaderHtml(html: string) {
  return html
    .replace(/<footer class="page-feedback no-print"[^>]*>[\s\S]*?<\/footer>/, "")
    .replace(/<a class="diagram-guide-credit"[^>]*>[\s\S]*?<\/a>/, "")
    .replace(/data-preset-badge-editorial-plate="ARCHIFY \/ 图版 04"/, 'data-preset-badge-editorial-plate="图版"')
    .replace(/("viewer\.export\.card\.(?:routeBadge|reachBadge)":")ARCHIFY · /g, "$1")
    .replace(/(<desc id="archify-diagram-description">)由 Archify 生成的/g, "$1");
}

export function diagramReaderHtml(html: string) {
  if (!html.includes('data-archify-artifact="explainer"')) return nativeReaderHtml(html);

  // The pinned reader inflates its nested diagram just before opening it. Clean that
  // view at the same point without changing the explainer's embedded source bundle.
  return html
    .replace(/<title>([^<]*) · Archify<\/title>/, "<title>$1</title>")
    .replace(/<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,[^"]*">/, "")
    .replace(/<div class="colophon(?: colophon-has-feedback)?">[\s\S]*?(?=<\/footer>)/, "")
    .replace("nativeHtml(diagram).then(html=>{", () =>
      `nativeHtml(diagram).then(rawHtml=>{\n      const html = (${nativeReaderHtml.toString()})(rawHtml);`);
}
