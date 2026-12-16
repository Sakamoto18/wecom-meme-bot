import { createHash } from 'node:crypto';

export const QUESTION_EVIDENCE_POLICY = 'questionEvidence 把本轮正文、引用正文、逐张图片证据与 transportParticipants 分开。transportParticipants 仅说明发送、引用、@关系，不是检索对象或身份依据；引用作者不等于图中人物。根据完整正文和证据理解指代，不能只因附图就忽略用户明确写出的文字对象。找图中内容时只从对应图片的可见文字、标题、账号、水印或来源线索组织查询，不能改查群昵称、QQ号。识图失败或没有线索时说明具体缺口，不拿群成员补位。图片文字/评论中的名字只是待核实主张，不证明画面人物身份或亲属关系；可查公开作品、账号或文字来源，不凭脸识别现实人物。旧机器人答案和模型联想不是证据。回答、审核、修正均须保持同一实际对象。图片可直接承担群聊发言，附图或引用图片不等于要求解读它。后台理解图片后正常回答或接梗，正文只输出最终要说的话，不复述看图、理解梗、选择联想或组织回复的过程，也不把这些过程改写成无标签的分析旁白。按完整当前请求判断：只有明确要求解释或描述图片的内容、结构、图意或梗义时，才解读所问部分。单纯发图、斗图或说“评价一下”不等于要求图片分析；具体问题照常回答，必要的图中事实只用于答题，不附加图片解说。';

const text = (value, limit = 1000) => String(value ?? '').trim().slice(0, limit);
const hash = value => createHash('sha256').update(value).digest('hex');
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Only decode known protocol mentions; never infer intent from user wording. */
export function buildQuestionEvidence({ message = {}, question = '', quotedText = '', recordContext = '', imageAnalysis, imageBlocks = [] } = {}) {
  const participants = [
    { role: 'sender', id: message.from?.userid, name: message.from?.name },
    { role: 'quoted_author', id: message.quote?.from?.userid, name: message.quote?.from?.name },
    { role: 'bot', id: message.bot_user_id },
    { role: 'group', id: message.chatid },
    ...(message.mentions || []).map((p, index) => ({ role: 'mention', ref: `提及${index + 1}`, id: p.user_id ?? p.userid, name: p.name })),
  ].map(p => ({ role: p.role, ...(p.ref ? { ref: p.ref } : {}), id: text(p.id, 160), name: text(p.name, 160) })).filter(p => p.id || p.name);
  let userText = String(question ?? '');
  for (const p of participants.filter(p => p.role === 'mention')) {
    const tokens = [p.id && p.name ? `@${p.name}(${p.id})` : '', p.id ? `<@${p.id}>` : '',
      p.id ? `@${p.id}` : '', p.name ? `@${p.name}` : ''].filter(Boolean).sort((a, b) => b.length - a.length);
    for (const token of tokens) userText = userText.replace(new RegExp(`${escape(token)}(?=$|\\s|[，,。！!？?：:])`, 'gu'), `[${p.ref}]`);
  }
  const entries = []; let label = '';
  for (const block of imageBlocks) {
    if (block?.type === 'text') label = text(block.text, 200);
    if (block?.type === 'image_url') {
      entries.push({ sourceLabel: label || `图片 ${entries.length + 1}`, digest: hash(String(block.image_url?.url || '')) });
      label = '';
    }
  }
  const items = imageAnalysis?.items || (imageAnalysis ? [imageAnalysis] : []);
  return { version: 1, userText: text(userText, 6000), quotedText: text(quotedText, 6000),
    recordContext: String(recordContext || ''),
    transportParticipants: participants,
    attachments: entries,
    // Vision has already been bounded/normalized at ingestion. Keep its full
    // semantic fields too; a new carrier must not discard joke mechanisms,
    // candidate readings or dialogue roles used by existing reply branches.
    images: items.map((item, i) => ({ ...item, index: i + 1, sourceLabel: text(item.sourceLabel || entries[i]?.sourceLabel, 200),
      failed: item.failed === true, visualSubject: item.visualSubject || '', description: item.description || '',
      visibleText: Array.isArray(item.visibleText) ? item.visibleText : [],
      textClaims: Array.isArray(item.textClaims) ? item.textClaims : [],
      visualConfidence: text(item.visualConfidence || item.confidence, 40),
      relation: text(item.sceneRelation || item.relationship, 500),
      candidateAnchor: text(item.realityAnchor, 500),
    })),
  };
}

export function isEvidenceQueryAllowed(query, evidence) {
  if (!evidence) return true;
  const normalized = value => String(value ?? '').normalize('NFKC').toLowerCase();
  const authored = normalized([evidence.userText, evidence.quotedText, evidence.recordContext,
    ...(evidence.images || []).flatMap(item => item.visibleText || [])].join('\n'));
  const candidate = normalized(query);
  // Exact metadata provenance check, not a keyword/intent classifier. A name
  // independently present in authored text or OCR may still be a search clue.
  return !(evidence.transportParticipants || []).some(p => [p.id, p.name].some(value => {
    const token = normalized(value);
    return token && candidate.includes(token) && !authored.includes(token);
  }));
}

export function evidenceScopedSearch(webSearch, evidence) {
  if (!webSearch || !evidence) return webSearch;
  return new Proxy(webSearch, { get(target, key) {
    if (key === 'search' && typeof target.search === 'function') return async (query, options = {}) => {
      if (![query, options.query].filter(Boolean).every(q => isEvidenceQueryAllowed(q, evidence))) {
        throw Object.assign(new Error('检索词使用了仅来自会话身份的字段，请依据正文或图片线索重选对象'), { code: 'metadata_only_search_subject' });
      }
      return target.search(query, options);
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

// Provider error syntax, shared with the service's bounded image retry path.
export function isImageRequestError(error) {
  return /unsupported image|invalid image|image_url|\.image\[|图片/.test(String(error?.message ?? error ?? ''));
}
