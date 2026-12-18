import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('QQ Bridge 先禁用默认 LLM，并在回复经过 RespondStage 后停止传播', async () => {
  const source = await readFile(
    new URL('../astrbot_plugin_longtu_bridge/main.py', import.meta.url),
    'utf8',
  );
  assert.match(source, /async for result in self\._handle_onebot_message\(event\)/);
  const handlerStart = source.indexOf('async def _handle_onebot_message');
  const handlerEnd = source.indexOf('\n    async def terminate', handlerStart);
  assert.notEqual(handlerStart, -1);
  assert.notEqual(handlerEnd, -1);

  const handler = source.slice(handlerStart, handlerEnd);
  const disableDefaultLlmIndex = handler.indexOf('event.call_llm = True');
  const yieldReplyIndex = handler.indexOf('yield result');
  const stopIndex = handler.indexOf('event.stop_event()');
  const slashBranchIndex = handler.indexOf('if self._is_slash_command(event):');
  const routingIndex = handler.indexOf('should_reply = self._should_reply(event)');

  assert.notEqual(disableDefaultLlmIndex, -1);
  assert.ok(disableDefaultLlmIndex < slashBranchIndex);
  assert.ok(disableDefaultLlmIndex < routingIndex);
  assert.notEqual(yieldReplyIndex, -1);
  assert.match(handler, /_reply_chains_from_backend/);
  assert.match(handler, /_deliver_reply_chains\(event, reply_chains, prefix\)/);
  assert.match(source, /await asyncio\.sleep\(0\.12\)/);
  assert.notEqual(stopIndex, -1);
  assert.ok(stopIndex > yieldReplyIndex);
  assert.equal(handler.match(/event\.stop_event\(\)/g)?.length, 1);
  assert.match(handler, /finally:\s+event\.stop_event\(\)/);
  assert.match(handler, /if observe_only and not response\["messages"\]:/);
  assert.match(handler, /prefix = \[\] if bool\(response\.get\("active_reply"\)\)/);
  assert.match(source, /not str\(cls\._raw_text\(event\) or ""\)\.strip\(\)/);
  assert.match(source, /not cls\._plain_component_text\(components\)/);
  assert.match(source, /getattr\(component, "text", ""\)/);
  assert.match(handler, /PURE_BOT_MENTION_TEXT\s+if pure_bot_mention/);
  assert.match(source, /ALLOWED_BRIDGE_SLASH_COMMANDS\s*=\s*\{[^}]*"\/stop"/);
  assert.match(source, /"\/usage-report"/);
  assert.match(source, /"\/learn-meme"/);
  assert.match(source, /"\/指令"/);
  assert.match(source, /if merchant_text == '\/远行商人':/);
  assert.match(source, /await handle_merchant_command\(self, event, merchant_text\)/);
  assert.match(source, /"\/persona"/);
  for (const command of ['/rel-import', '/rel-import-status', '/rel-import-end', '/rel-index-status']) {
    assert.ok(source.includes(`"${command}"`));
  }
  assert.match(handler, /self\._send_current_usage_report/);
  assert.match(handler, /self\._send_requested_usage_report/);
  assert.match(source, /_usage_report_period/);
  assert.match(source, /YYYY-MM-DD/);
  assert.match(source, /不能查询未来日期/);
  assert.match(source, /FriendMessage:\{recipient_id\}/);
  assert.match(source, /bot\.get_group_list\(no_cache=False\)/);
  assert.match(source, /report\.get\("dataAvailableFrom"\)/);
  assert.match(source, /龙玉涛 Bot 日报/);
  assert.match(source, /费用：未缓存输入/);
  assert.match(source, /搜索费见上方/);
  assert.match(source, /节流跳过复核/);
  assert.match(source, /estimatedSavedCostCny/);
  assert.match(source, /privateUsage/);
  assert.match(source, /私聊 \/ 后台学习 \/ 未归属群：主模型已计价约/);
  assert.match(source, /MAX_FORWARD_DEPTH\s*=\s*3/);
  assert.match(source, /MAX_QUOTED_REPLY_DEPTH\s*=\s*3/);
  assert.match(source, /_forwarded_content/);
  assert.match(handler, /"forward_image_base64s": forward_image_base64s/);
  assert.match(handler, /"quoted_forward_image_base64s": quoted_forward_image_base64s/);
  assert.match(source, /action="get_msg"/);
  assert.match(source, /_quoted_message_chain/);
  const codec = await readFile(new URL('../astrbot_plugin_longtu_bridge/adapters/codec.py', import.meta.url), 'utf8');
  assert.match(source, /_components_from_raw_message = staticmethod\(OneBotCodec\._components_from_raw_message\)/);
  assert.match(codec, /segment_type == "reply"/);
  assert.match(source, /depth \+ 1/);
  assert.match(handler, /quoted_text = self\._quoted_text\(quoted_chain\)/);
  assert.doesNotMatch(handler, /_quoted_text\(quoted_chain or components\)/);
  assert.match(source, /recent_image_cache/);
  assert.doesNotMatch(source, /RECENT_IMAGE_REFERENCE_PATTERN/);
  assert.match(handler, /_cache_recent_images/);
  assert.doesNotMatch(handler, /_recent_images_for_reference|_outbound_images_for_reference/);
  assert.match(handler, /_recent_image_candidates/);
  assert.match(handler, /self\._is_allowed_bridge_slash_command\(event\)/);
  assert.doesNotMatch(handler, /and not str\(text or ""\)\.strip\(\)/);
});

test('QQ Bridge 在默认 LLM 启动前兜底接管漏过 Adapter handler 的纯 At', async () => {
  const source = await readFile(
    new URL('../astrbot_plugin_longtu_bridge/main.py', import.meta.url),
    'utf8',
  );
  const hookStart = source.indexOf('async def rescue_pure_mention_before_default_llm');
  const handlerStart = source.indexOf('async def on_qq_message');
  assert.notEqual(hookStart, -1);
  assert.notEqual(handlerStart, -1);

  const hook = source.slice(hookStart, handlerStart);
  assert.match(
    source.slice(0, hookStart),
    /@filter\.on_waiting_llm_request\(priority=1000\)/,
  );
  assert.match(hook, /self\._is_pure_bot_mention\(event\)/);
  assert.match(hook, /self\._request_backend/);
  assert.match(hook, /await event\.send\(MessageChain\(chain=reply_chain\)\)/);
  assert.match(hook, /event\.call_llm = True/);
  assert.match(hook, /event\.stop_event\(\)/);
  assert.ok(hook.indexOf('await event.send') < hook.lastIndexOf('event.stop_event()'));
});

test('QQ Bridge 继承按群媒体平台白名单，排除群仍可放行指定抖音', async () => {
  const compose = await readFile(
    new URL('../docker-compose.qq.yml', import.meta.url),
    'utf8',
  );
  assert.match(compose, /QQ_MEDIA_EXCLUDED_GROUPS:\s*\$\{QQ_MEDIA_EXCLUDED_GROUPS:-\}/u);
  assert.match(compose, /QQ_MEDIA_GROUP_ALLOWED_PROVIDERS:\s*\$\{QQ_MEDIA_GROUP_ALLOWED_PROVIDERS:-\}/u);
});

test('疯狂星期四调度固定为四个时点并覆盖当前全部群', async () => {
  const source = await readFile(
    new URL('../astrbot_plugin_longtu_bridge/main.py', import.meta.url),
    'utf8',
  );
  assert.match(source, /CRAZY_THURSDAY_SLOTS\s*=\s*\(\s*\(9, 0\),\s*\(11, 30\),\s*\(15, 0\),\s*\(18, 0\),/su);
  assert.match(source, /groups = set\(\(await self\._group_catalog\(\)\)\.keys\(\)\)/u);
  assert.match(source, /for slot in self\._crazy_thursday_times\(\)/u);
});
