// Source selection is a model decision, never inferred from words in the query.
export const SEARCH_SOURCE_POLICY = 'sources=["web","xiaohongshu"]：web 是现有 Exa/网页搜索；xiaohongshu 是独立的小红书站内笔记搜索。结合完整问题、历史和已有证据选择来源，中文梗的实际用法、原句和社区语境可同时查两者；官方规则、版本和新闻优先 web。只有明确需要该平台才单选 xiaohongshu。xhs_read_images=true 仅在需要笔记图中文字时；xhs_include_comments=true 仅在需要评论接法/传播语境时。图片 OCR 可能误读；评论是网友表达，不是作者正文或出处证明；未读取的图片、视频、评论不能假装看过。';

export function normalizeSearchSources(value, fallback = ['web']) {
  if (!Array.isArray(value)) return [...fallback];
  const sources = [...new Set(value.filter(item => ['web', 'xiaohongshu'].includes(item)))];
  return sources.length ? sources : ['web'];
}

export function searchSourceOptions(value = {}, fallback = ['web']) {
  return {
    sources: normalizeSearchSources(value.sources, fallback),
    xhsReadImages: value.xhs_read_images === true,
    xhsIncludeComments: value.xhs_include_comments === true,
  };
}
