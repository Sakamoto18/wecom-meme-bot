import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TiebaStyleStore } from '../src/tieba-style-store.js';
import { TiebaStyleLearner, learnReplyStyles, selectReplyStyle, validateStyleCards } from '../src/tieba-style-learning.js';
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
const card=(id='1011')=>({commentId:id,quote:'最期待的一集',mechanism:'把预期中的翻车说成追剧等更新',usage:'对方把可预见的失败当惊喜',
  avoid:'认真求助或不愿玩笑',example:'片头都没换就开第二季了',terms:[{term:'最期待的一集',meaning:'反讽预期成真的翻车',usage:'看见预料中的闹剧',avoid:'真实痛苦'}]});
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
    let n=0;await learnReplyStyles(f.store,{isConfigured:true,complete:async()=>JSON.stringify(n++?
      {decisions:[{commentId:'1011',contextSufficient:false,meaningSupported:true,transferable:true}]}:{cards:[card()]})});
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
    const selected=await selectReplyStyle({store:f.store,text,chatClient:{isConfigured:true,complete:async()=>JSON.stringify({id,anchor:'五月第一次进门',mapping:'计划宏大但进展极慢，用等更新的反差接话',confidence:'high'})}});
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
      return o.usageSource==='tieba-style-select'?JSON.stringify({id,anchor:'半年只洗了一次澡',mapping:'预料中的懒惰落地',confidence:'high'}):'澡堂年卡是吧。';}};
    await generateConversationReply({content:text,currentQuestion:text,modelInput:text,chatClient:client,tiebaStyleStore:f.store,webSearchEnabled:false});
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
