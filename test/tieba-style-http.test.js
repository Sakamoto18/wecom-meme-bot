import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createQqApiServer } from '../src/qq-api.js';
test('贴吧风格报告要求认证，健康检查保持可用',async()=>{
  const token='synthetic-test-token-32-characters';
  const server=createQqApiServer({apiToken:token,health:async()=>({ok:true}),
    tiebaStyleStore:{status:()=>({forums:[]}),vocabulary:()=>[],candidates:()=>[]}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base=`http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(base+'/v1/qq/tieba-style')).status,401);
    const r=await fetch(base+'/v1/qq/tieba-style',{headers:{Authorization:`Bearer ${token}`}});
    assert.equal(r.status,200);assert.equal((await r.json()).enabled,true);
    assert.equal((await fetch(base+'/healthz')).status,200);
  }finally{server.closeIdleConnections();await new Promise(resolve=>server.close(resolve));}
});
