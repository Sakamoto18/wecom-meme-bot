import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeReplyLength } from '../src/reply-length.js';
import { generateConversationReply } from '../src/reply-engine.js';
import { normalizeTurnPlan } from '../src/reply-turn-planner.js';

const draft='这只是机构对2027年盈利低点、2028年恢复增长的推演，不能当确定结论。'.repeat(12);
test('长事实答复只精简一次，保留预测性质、数字和条件，不调用检索',async()=>{
  let calls=0;
  const answer='按这份推演，要等到2027年出清、2028年看修复。但这只是预测，得看产能是否真退出，不能当保证。';
  const result=await finalizeReplyLength({answer:draft,mode:'web-knowledge'}, {content:'这种要等几年',
    turnPlan:{responseDetail:'brief'},chatClient:{async complete(h,input,o){
      calls++;assert.equal(o.thinking.type,'disabled');assert.equal(o.tools,undefined);
      assert.equal(JSON.parse(input).draft,draft);return JSON.stringify({keepFull:false,answer});
    }}});
  assert.equal(result.answer,answer);assert.equal(result.lengthEdit,'shortened');assert.equal(calls,1);
});
test('短答、明确详细配置、逐字原文和记录总结不增加精简调用',async()=>{
  const noCall={async complete(){throw Error('unexpected call');}};
  for(const options of [{recordSummary:true},{turnPlan:{responseDetail:'complete'}},{turnPlan:{referenceUse:{kind:'quote'}}}]){
    const result=await finalizeReplyLength({answer:draft}, {...options,chatClient:noCall});assert.equal(result.answer,draft);assert.equal(result.lengthEdit,undefined);
  }
  assert.equal((await finalizeReplyLength({answer:'五口即可。'},{chatClient:noCall})).lengthEdit,undefined);
});
test('精简不可用或返回超长文本时不切掉后半句，不循环花钱',async()=>{
  for(const response of [null,JSON.stringify({keepFull:false,answer:draft})]){
    let calls=0;const result=await finalizeReplyLength({answer:draft},{chatClient:{async complete(){calls++;if(response===null)throw Error('unavailable');return response;}}});
    assert.equal(result.answer,draft);assert.equal(result.lengthEdit,'unavailable');assert.equal(calls,1);
  }
});
test('知识问答早返回也受最终篇幅控制，完整技能礼装任务仍完整交付',async()=>{
  for(const detail of ['brief','complete']){
    const sources=[];
    const result=await generateConversationReply({content:detail==='brief'?'这是什么意思':'请给完整技能和礼装搭配',webSearchEnabled:false,
      turnPlan:normalizeTurnPlan({knowledge_kind:'persona',response_detail:detail}),
      chatClient:{isConfigured:true,async complete(_h,_input,o){sources.push(o.usageSource);
        if(o.usageSource==='knowledge-answer')return JSON.stringify({answer:draft,sourceIds:[]});
        if(o.usageSource==='knowledge-review')return '{"supported":true}';
        if(o.usageSource==='reply-length-edit')return '{"keepFull":false,"answer":"这是预测，不能当成确定结论。"}';
        throw Error('unexpected stage');
      }}});
    assert.equal(result.answer,detail==='brief'?'这是预测，不能当成确定结论。':draft);
    assert.equal(sources.includes('reply-length-edit'),detail==='brief');
  }
});
