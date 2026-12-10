import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TiebaStyleStore } from '../src/tieba-style-store.js';
import { TiebaStyleLearner, learnReplyStyles, selectReplyStyle, validateStyleCards, reviewReplyStyle } from '../src/tieba-style-learning.js';
import { generateConversationReply } from '../src/reply-engine.js';
function fixture() {
  const dir=mkdtempSync(path.join(tmpdir(),'tieba-style-'));let now=1000;
  const file=path.join(dir,'s.sqlite');const store=new TiebaStyleStore({databaseFilePath:file,now:()=>now});
  return {store,file,advance:ms=>now+=ms,close(){store.close();rmSync(dir,{recursive:true,force:true});}};
}
function add(store,id='101',reply='最期待的一集',context='赛前吹赢，输了开始怪设备',forum='抗压背锅') {
  store.enqueue(forum,[{id,title:context,replies:2}],'latest');
  const task=store.open().prepare('SELECT * FROM tieba_threads WHERE id=?').get(id);
  store.savePage(task,{forum,threadId:id,page:task.page,hasMore:false,
    comments:[{id:id+'1',parentId:id+'0',context,text:reply}]});
}
const application={stance:'假装观众期待，实际嘲讽借口',target:'重复找借口的行为',selfPosition:'看戏的人',turn:'把翻车当连载节目',landing:'等第二季这一拍就停'};
const card=(id='1011')=>({commentId:id,schemaVersion:2,relation:{contextAnchor:'输了开始怪设备',replyAnchor:'最期待的一集',...application},quote:'最期待的一集',mechanism:'把预期中的翻车说成追剧等更新',usage:'对方把可预见的失败当惊喜',
  avoid:'认真求助或不愿玩笑',example:'片头都没换就开第二季了',terms:[{term:'最期待的一集',meaning:'反讽预期成真的翻车',usage:'看见预料中的闹剧',avoid:'真实痛苦'}]});
test('提炼JSON格式错误重试一次，双重失败仍保留整个批次',async()=>{
  const f=fixture();try {
    add(f.store);let calls=0;
    const result=await learnReplyStyles(f.store,{isConfigured:true,async complete(){
      return calls++===0?'{"cards":[],}':'{"cards":[]}';
    }});
    assert.equal(calls,2);assert.equal(result.comments,1);assert.equal(f.store.learningBatch().length,0);
    add(f.store,'202');calls=0;
    await assert.rejects(learnReplyStyles(f.store,{isConfigured:true,async complete(){calls++;return 'bad';}}));
    assert.equal(calls,2);assert.equal(f.store.learningBatch()[0].id,'2021');
  }finally{f.close();}
});
test('采集幂等、关系保留、编辑撤回旧卡，重启接着分页',()=>{
  const f=fixture();try {
    add(f.store);add(f.store);assert.equal(f.store.learningBatch().length,1);
    const rows=f.store.learningBatch();f.store.saveLearning(rows,[card()]);
    assert.equal(f.store.candidates().length,1);assert.equal(f.store.learningBatch().length,0);
    add(f.store,'101','原回复已修改');assert.equal(f.store.candidates().length,0);
    assert.equal(f.store.learningBatch()[0].text,'原回复已修改');
    f.store.enqueue('孙笑川',[{id:'202',title:'test',replies:50}],'history');
    f.store.savePage(f.store.nextThread('孙笑川','history'),{forum:'孙笑川',threadId:'202',page:1,hasMore:true,comments:[]});
    f.store.close();const reopened=new TiebaStyleStore({databaseFilePath:f.file,now:()=>1000});
    assert.equal(reopened.nextThread('孙笑川','history').page,2);reopened.close();
  }finally{f.close();}
});
test('跨帖频率去掉单帖复读与同文刷屏，词频不等于事实认证',()=>{
  const f=fixture();try {
    for(let i=1;i<=3;i++)add(f.store,String(i),'最期待的一集'+i);
    const batch=f.store.learningBatch();f.store.saveLearning(batch,[card('11')]);
    const term=f.store.vocabulary()[0];assert.equal(term.threads,3);assert.equal(term.distinctReplies,3);assert.equal(term.recurrent,true);
    add(f.store,'4','最期待的一集1');assert.equal(f.store.vocabulary()[0].distinctReplies,3);
  }finally{f.close();}
});
test('新帖持续到达时，已经排队的下一页仍有机会被读取',()=>{
  const f=fixture();try {
    f.store.enqueue('抗压背锅',[{id:'1',title:'旧帖'}],'latest');
    f.store.savePage(f.store.nextThread('抗压背锅','latest'),{forum:'抗压背锅',threadId:'1',page:1,hasMore:true,comments:[]});
    f.advance(1);f.store.enqueue('抗压背锅',[{id:'2',title:'新帖'}],'latest');
    const next=f.store.nextThread('抗压背锅','latest');assert.equal(next.id,'1');assert.equal(next.page,2);
  }finally{f.close();}
});
test('两吧分开交替提炼，缺失被回复原文不进提炼；跨页缺失保持可见',()=>{
  const f=fixture();try {
    add(f.store);add(f.store,'202','有一说一','举个例子','孙笑川');
    const first=f.store.learningBatch();assert.equal(first[0].forum,'抗压背锅');f.store.saveLearning(first,[]);
    assert.equal(f.store.learningBatch()[0].forum,'孙笑川');
    f.store.enqueue('抗压背锅',[{id:'3',title:'标题'}],'history');
    let t=f.store.nextThread('抗压背锅','history');
    f.store.savePage(t,{forum:t.forum,threadId:t.id,page:1,hasMore:true,incomplete:true,
      comments:[{id:'31',context:'[被回复原文缺失]',text:'回复 :有一说一',contextKnown:false}]});
    t=f.store.nextThread('抗压背锅','history');
    f.store.savePage(t,{forum:t.forum,threadId:t.id,page:2,hasMore:false,comments:[]});
    assert.equal(f.store.status().forums[0].incomplete,1);assert.equal(f.store.status().forums[0].unresolved,1);
    assert.ok(f.store.learningBatch().every(c=>c.id!=='31'));
  }finally{f.close();}
});
test('错误吧、错误分页不前进；受限页不当作完整，失败退避不丢游标',()=>{
  const f=fixture();try {
    f.store.enqueue('抗压背锅',[{id:'1',title:'x'}],'history');let t=f.store.nextThread('抗压背锅','history');
    assert.throws(()=>f.store.savePage(t,{forum:'steam',threadId:'1',page:1,comments:[]}));
    f.store.failThread(t,'verification');assert.equal(f.store.nextThread('抗压背锅','history'),undefined);
    f.advance(24*3600_000);t=f.store.nextThread('抗压背锅','history');assert.equal(t.page,1);
    f.store.savePage(t,{forum:t.forum,threadId:'1',page:1,comments:[],hasMore:true,restricted:true});
    assert.equal(f.store.status().forums[0].incomplete,1);
  }finally{f.close();}
});
test('引用不实、伪造词语、审查失败不能写卡片；失败批次仍待处理',async()=>{
  const f=fixture();try {
    add(f.store);const batch=f.store.learningBatch();
    assert.equal(validateStyleCards({cards:[{...card(),quote:'编的'}]},batch).length,0);
    assert.equal(validateStyleCards({cards:[{...card(),terms:[{...card().terms[0],term:'不存在'}]}]},batch).length,0);
    await assert.rejects(learnReplyStyles(f.store,{isConfigured:true,complete:async()=>'{broken'}));
    assert.equal(f.store.learningBatch().length,1);
    await learnReplyStyles(f.store,{isConfigured:true,complete:async(_h,_c,o)=>JSON.stringify(o.usageSource==='tieba-style-extract'?
      {cards:[card()]}:{decisions:[{commentId:'1011',contextSufficient:false,distinctive:false,literalReading:'含义不明',evidence:'缺少上下文'}]})});
    assert.equal(f.store.candidates().length,0);assert.equal(f.store.learningBatch().length,0);
  }finally{f.close();}
});
test('不按话题关键词选接法；模型空选/错误/虚假锚点都不强塞',async()=>{
  const f=fixture();try {
    add(f.store);f.store.saveLearning(f.store.learningBatch(),[card()]);
    const id=f.store.candidates()[0].id;const text='新年办的健身卡，五月第一次进门';
    for (const answer of ['{}','bad',JSON.stringify({id,anchor:'不存在',mapping:'x',confidence:'high'})]) {
      assert.equal(await selectReplyStyle({store:f.store,text,chatClient:{isConfigured:true,complete:async()=>answer}}),null);
    }
    const selected=await selectReplyStyle({store:f.store,text,chatClient:{isConfigured:true,complete:async()=>JSON.stringify({id,anchor:'五月第一次进门',mapping:'计划宏大但进展极慢，用等更新的反差接话',application,confidence:'high'})}});
    assert.equal(selected.card.id,id);
  }finally{f.close();}
});
test('采集页失败不前进历史游标，已有评论仍能提炼；重复启动不会并发跑',async()=>{
  const f=fixture();try {
    add(f.store);let calls=0;
    const learner=new TiebaStyleLearner({store:f.store,requestGapMs:0,
      fetchImpl:async()=>{calls++;return {ok:false,status:503};},
      chatClient:{isConfigured:true,complete:async()=>JSON.stringify({cards:[]})}});
    await Promise.all([learner.run(),learner.run()]);assert.equal(calls,2);
    assert.equal(f.store.state('crawl:抗压背锅').historyPage,1);
    assert.ok(f.store.state('crawl:抗压背锅').retryAt>Date.now());
    assert.equal(f.store.learningBatch().length,0);await learner.stop();
  }finally{f.close();}
});
test('真实回复生成边界收到风格资料，未配置风格时不额外调用',async()=>{
  const f=fixture();try {
    add(f.store);f.store.saveLearning(f.store.learningBatch(),[card()]);const id=f.store.candidates()[0].id;
    const seen=[];const text='买了健身卡，半年只洗了一次澡';
    const client={isConfigured:true,async complete(_h,_c,o){seen.push(o);
      if(o.usageSource==='tieba-style-output-review')return JSON.stringify({action:'rewrite',grounded:true,sameTarget:true,preservesTask:true,preservesHook:true,answer:'澡堂还有年卡，讲究。'});
      return o.usageSource==='tieba-style-select'?JSON.stringify({id,anchor:'半年只洗了一次澡',mapping:'预料中的懒惰落地',application,confidence:'high'}):'澡堂年卡是吧。';}};
    const reply=await generateConversationReply({content:text,currentQuestion:text,modelInput:text,chatClient:client,tiebaStyleStore:f.store,webSearchEnabled:false});
    assert.equal(reply.answer,'澡堂还有年卡，讲究。');assert.equal(reply.tiebaStyleReview,'rewritten');
    assert.ok(seen.some(o=>o.usageSource==='conversation-reply'&&o.additionalSystemPrompt.includes('评论区接话参考')));
    seen.length=0;await generateConversationReply({content:text,currentQuestion:text,chatClient:client,webSearchEnabled:false});
    assert.ok(seen.every(o=>o.usageSource!=='tieba-style-select'));
  }finally{f.close();}
});
test('单个不可读帖子退避，不阻塞同吧后续可读帖子',async()=>{
  const f=fixture();try {
    const learner=new TiebaStyleLearner({store:f.store,requestGapMs:0,pagesPerForum:2,
      fetchImpl:async(_url,options)=>{
        const b=JSON.parse(options.body);const first=b.forum==='抗压背锅'?'1':'3';const second=b.forum==='抗压背锅'?'2':'4';
        if(b.kind==='list')return {ok:true,json:async()=>({ok:true,forum:b.forum,page:b.page,hasMore:false,
          threads:[{id:first,title:'不可读'},{id:second,title:'可读'}]})};
        if(b.threadId===first)return {ok:false,status:503};
        return {ok:true,json:async()=>({ok:true,forum:b.forum,threadId:second,page:1,hasMore:false,comments:[]})};
      }});
    await learner.run();for(const forum of f.store.status().forums){assert.equal(forum.failed,1);assert.equal(forum.fetched,1);}
  }finally{f.close();}
});
test('旧卡保留审计但不参与回复；复审拒绝后不再重复占队列',()=>{
  const f=fixture();try {
    add(f.store);const batch=f.store.learningBatch();f.store.saveLearning(batch,[card()]);
    const db=f.store.open();
    db.exec("UPDATE tieba_cards SET body=json_remove(body,'$.schemaVersion','$.relation'); UPDATE tieba_comments SET learning_version=1");
    add(f.store,'202');
    assert.equal(f.store.catalogue().length,0);assert.equal(f.store.candidates().length,0);
    assert.equal(f.store.status().forums[0].legacyPending,1);
    const revisit=f.store.learningBatch(1);assert.equal(revisit[0].id,'1011');
    f.store.saveLearning(revisit,[]);assert.equal(f.store.status().forums[0].legacyPending,0);
    assert.equal(f.store.learningBatch(1)[0].id,'2021');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tieba_cards').get().n,1);
  }finally{f.close();}
});
test('提炼期间来源被编辑，不能重新写入过时卡或标记新正文已处理',()=>{
  const f=fixture();try {
    add(f.store);const batch=f.store.learningBatch();add(f.store,'101','编辑后的回复');
    f.store.saveLearning(batch,[card()]);assert.equal(f.store.catalogue().length,0);
    assert.equal(f.store.learningBatch()[0].text,'编辑后的回复');
  }finally{f.close();}
});
test('旧版已处理但未选为卡片的评论也会重新学习',()=>{
  const f=fixture();try {
    add(f.store);f.store.saveLearning(f.store.learningBatch(),[]);
    f.store.open().exec('UPDATE tieba_comments SET learning_version=1');
    assert.equal(f.store.status().forums[0].relearningPending,1);
    assert.equal(f.store.status().forums[0].pending,1);
    assert.equal(f.store.learningBatch()[0].id,'1011');
    f.store.saveLearning(f.store.learningBatch(),[]);assert.equal(f.store.learningBatch().length,0);
  }finally{f.close();}
});
test('逐字上下文锚点与独立的立场/特色审核缺一不可',async()=>{
  const f=fixture();try {
    add(f.store);const batch=f.store.learningBatch();
    assert.equal(validateStyleCards({cards:[{...card(),relation:{...card().relation,contextAnchor:'不存在'}}]},batch).length,0);
    const result=await learnReplyStyles(f.store,{isConfigured:true,complete:async(_h,_c,o)=>JSON.stringify(
      o.usageSource==='tieba-style-extract'?{cards:[card()]}:
        o.usageSource==='tieba-style-blind-review'?{decisions:[{commentId:'1011',contextSufficient:true,distinctive:true,literalReading:'追剧式期待',evidence:'用节目接失败'}]}:
          {decisions:[{commentId:'1011',contextSufficient:true,meaningSupported:true,transferable:true,rolesCorrect:false,distinctive:true,reason:'方向不成立'}]})});
    assert.equal(result.cards,0);assert.equal(f.store.catalogue().length,0);
  }finally{f.close();}
});
test('语义目录涵盖旧卡和每个分片，失效或空召回不退回最近卡',async()=>{
  const catalogue=Array.from({length:400},(_,i)=>({...card(),id:String(i),forum:'孙笑川',context:'输了开始怪设备',reply:'最期待的一集'}));
  const seen=[];const text='又开始了';
  const client={isConfigured:true,async complete(_h,c,o){const payload=JSON.parse(c);
    if(o.usageSource==='tieba-style-recall') {seen.push(...payload.candidates.map(c=>c.id));
      return JSON.stringify({ids:payload.candidates.some(c=>c.id==='0')?['0']:[]});}
    return JSON.stringify({id:'0',anchor:text,mapping:'再次翻车的连载',application,confidence:'high'});
  }};
  const store={catalogue:()=>catalogue};
  assert.equal((await selectReplyStyle({store,chatClient:client,text})).card.id,'0');
  assert.equal(new Set(seen).size,400);
  for(const result of [{ids:[]},{ids:['fake']},{ids:['0','0']}]) {
    assert.equal(await selectReplyStyle({store,text,chatClient:{isConfigured:true,complete:async()=>JSON.stringify(result)}}),null);
  }
});
test('输出复核失败或改写未保留事实与任务时保留原回复',async()=>{
  const selection={card:card(),application};const answer='原回复';
  for(const raw of ['bad',JSON.stringify({action:'rewrite',answer:'新回复',grounded:false,sameTarget:true,preservesTask:true}),
    JSON.stringify({action:'rewrite',answer:'新回复',grounded:true,sameTarget:false,preservesTask:true}),
    JSON.stringify({action:'rewrite',answer:'跑题的比喻',grounded:true,sameTarget:true,preservesTask:true,preservesHook:false})]) {
    assert.equal((await reviewReplyStyle({selection,text:'本轮',answer,chatClient:{complete:async()=>raw}})).answer,answer);
  }
});
test('求助与纠错不因新增复核进入风格调用',async()=>{
  const f=fixture();try {
    add(f.store);f.store.saveLearning(f.store.learningBatch(),[card()]);
    const client={isConfigured:true,complete:async()=>{throw new Error('must not call');}};
    for(const turnPlan of [{mode:'support'},{topicRelation:'correction'}]) {
      assert.equal(await selectReplyStyle({store:f.store,chatClient:client,text:'当前发言',turnPlan}),null);
    }
  }finally{f.close();}
});
test('个别锚点错误保留待学，不拖住同批合格卡片，修复不放松逐字校验',async()=>{
  const f=fixture();try {
    add(f.store);add(f.store,'202');
    const bad={...card('2021'),relation:{...card().relation,contextAnchor:'概括的上文'}};
    const result=await learnReplyStyles(f.store,{isConfigured:true,async complete(_h,_c,o){
      if(o.usageSource==='tieba-style-extract')return JSON.stringify({cards:[card(),bad]});
      if(o.usageSource==='tieba-style-evidence-repair')return JSON.stringify({cards:[bad]});
      if(o.usageSource==='tieba-style-blind-review')return JSON.stringify({decisions:[{commentId:'1011',contextSufficient:true,
        distinctive:true,literalReading:'把翻车当成节目',evidence:'借追剧期待反转失败'}]});
      return JSON.stringify({decisions:[{commentId:'1011',contextSufficient:true,meaningSupported:true,
        transferable:true,rolesCorrect:true,distinctive:true,reason:'结构有依据'}]});
    }});
    assert.equal(result.deferred,1);assert.equal(result.cards,1);assert.equal(f.store.learningBatch()[0].id,'2021');
    assert.equal(f.store.catalogue()[0].commentId,'1011');
  }finally{f.close();}
});
test('审核缺字段或只返回卡片不能当成否决并标记已处理',async()=>{
  const f=fixture();try {
    add(f.store);let tries=0;
    await assert.rejects(learnReplyStyles(f.store,{isConfigured:true,async complete(_h,_c,o){
      if(o.usageSource==='tieba-style-extract')return JSON.stringify({cards:[card()]});
      tries++;return JSON.stringify({decisions:[{commentId:'1011',distinctive:true}]});
    }}),/invalid style review/);
    assert.equal(tries,2);assert.equal(f.store.learningBatch().length,1);
  }finally{f.close();}
});
test('提炼达到八张上限时，未选中的评论保持待学',async()=>{
  const f=fixture();try {
    for(let i=1;i<=9;i++) add(f.store,String(i));
    const draft=f.store.learningBatch().slice(0,8).map(row=>card(row.id));
    const result=await learnReplyStyles(f.store,{isConfigured:true,async complete(_h,c,o){
      if(o.usageSource==='tieba-style-extract')return JSON.stringify({cards:draft});
      return JSON.stringify({decisions:JSON.parse(c).map(row=>({commentId:row.id,contextSufficient:true,
        distinctive:false,literalReading:'普通期待',evidence:'无独立反差'}))});
    }});
    assert.equal(result.comments,8);assert.equal(result.deferred,1);assert.equal(f.store.learningBatch().length,1);
  }finally{f.close();}
});
test('盲审看不到提炼解释，拒绝普通直答后不再用草稿说服审核',async()=>{
  const f=fixture();try {
    add(f.store);let reviewed=false;
    const result=await learnReplyStyles(f.store,{isConfigured:true,async complete(_h,c,o){
      if(o.usageSource==='tieba-style-extract')return JSON.stringify({cards:[card()]});
      if(o.usageSource==='tieba-style-blind-review') {
        const input=JSON.parse(c);assert.ok(Array.isArray(input));assert.ok(input.every(s=>!s.mechanism&&!s.draft));
        return JSON.stringify({decisions:[{commentId:'1011',contextSufficient:true,distinctive:false,literalReading:'普通期待',evidence:'不足以认定反讽'}]});
      }
      reviewed=true;throw new Error('blind rejection must stop review');
    }});
    assert.equal(result.cards,0);assert.equal(reviewed,false);
  }finally{f.close();}
});

test('后台费用额度耗尽仍保留采集和待学评论，不标记学会', async () => {
  const f=fixture();try {
    add(f.store);
    let calls=0;
    const learner=new TiebaStyleLearner({store:f.store,chatClient:{isConfigured:true,async complete(){calls++;}},requestGapMs:0,
      costControl:{async run(){return {ran:false,reason:'background-budget',retryAt:12345};}},
      fetchImpl:async()=>{throw Error('provider offline');}});
    const report=await learner.pass();
    assert.equal(calls,0);
    assert.equal(report.budgetWait.reason,'background-budget');
    assert.equal(f.store.learningBatch().length,1);
    assert.equal(f.store.catalogue().length,0);
  }finally{f.close();}
});

for (const kind of ['image', 'quote', 'fact']) test(`完整${kind}语境可采用贴吧卡片，注入与复核分开记录`, async () => {
  const f = fixture();
  try {
    add(f.store); f.store.saveLearning(f.store.learningBatch(), [card()]);
    const id = f.store.catalogue()[0].id;
    const calls = [];
    const reply = await generateConversationReply({
      content: '这个怎么说', currentQuestion: '这个怎么说', modelInput: '引用：赛前吹赢，输了开始怪设备',
      hasImageContext: kind === 'image', hasQuotedContent: kind === 'quote',
      imageBlocks: kind === 'image' ? [{ type: 'image_url', image_url: { url: 'data:image/png;base64,fixture' } }] : [],
      imageSemanticFrame: '画面显示输了开始怪设备',
      questionEvidence: { userText: '这个怎么说', quotedText: '赛前吹赢，输了开始怪设备', images: [{ description: '赛后评论截图' }] },
      knowledgeContext: '已知测试事实：设备日志没有故障。',
      turnPlan: { mode: kind === 'fact' ? 'verification' : 'banter', knowledgeKind: kind === 'fact' ? 'fact' : 'banter',
        styleUse: true, search: { factNeeded: false, cultureNeeded: false }, attack: { decision: 'none' } },
      webSearchEnabled: false, tiebaStyleStore: f.store,
      chatClient: { isConfigured: true, async complete(h, input, options) {
        calls.push(options.usageSource);
        const sent = JSON.stringify([h, input, options]);
        if (kind === 'image') assert.match(sent, /data:image\/png;base64,fixture/);
        if (options.usageSource === 'tieba-style-select') return JSON.stringify({ id, anchor: '输了开始怪设备',
          mapping: '引用里的借口与卡片对应', application, confidence: 'high' });
        assert.match(sent, /评论区接话参考/);
        assert.match(sent, /设备日志没有故障/);
        if (options.usageSource === 'knowledge-coverage') return '{"sufficient":true}';
        if (options.usageSource === 'knowledge-review') return '{"supported":true}';
        if (options.usageSource === 'knowledge-answer') return '{"answer":"日志没故障，设备又来客串背锅位了。","sourceIds":[]}';
        if (options.usageSource === 'tieba-style-output-review') return '{"action":"keep","used":true}';
        return '片头都没换就开第二季了。';
      } },
    });
    assert.equal(reply.tiebaStyle.status, 'selected');
    assert.ok(reply.tiebaStyle.injectedSources.includes(kind === 'fact' ? 'knowledge-answer' : 'conversation-reply'));
    assert.equal(reply.tiebaStyle.review, 'kept');
    const audit = f.store.status().application;
    assert.equal(audit.selected, 1); assert.equal(audit.injected, 1);
    assert.ok(calls.includes('tieba-style-output-review'));
  } finally { f.close(); }
});

test('语义判断不宜玩笑时无需扫描风格库，不阻断正常事实回答', async () => {
  const result = await generateConversationReply({ content: '认真说下这个配置',
    turnPlan: { mode: 'explanation', knowledgeKind: 'fact', styleUse: false, search: {}, attack: { decision: 'none' } },
    webSearchEnabled: false, tiebaStyleStore: { catalogue() { assert.fail('must not scan'); } },
    chatClient: { isConfigured: true, async complete(h, i, o) {
      return o.usageSource === 'knowledge-review' ? '{"supported":true}' : '{"answer":"这里需要 8 GB 内存。","sourceIds":[]}';
    } },
  });
  assert.equal(result.tiebaStyle.status, 'not-applicable');
  assert.equal(result.answer, '这里需要 8 GB 内存。');
});
