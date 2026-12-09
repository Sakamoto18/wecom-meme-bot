// Maintenance only: no QQ deliveries. Use the same environment as the backend.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { TiebaStyleStore } from '../src/tieba-style-store.js';
import { TiebaStyleLearner, learnReplyStyles } from '../src/tieba-style-learning.js';
import { createSwitchableChatClient } from '../src/chat-provider-switch.js';
import { QqUsageTracker } from '../src/qq-usage-tracker.js';
import { nativeEnvironment } from './windows/environment.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const readEnv=name=>fs.existsSync(path.join(root,name))?dotenv.parse(fs.readFileSync(path.join(root,name))):{};
const env=process.platform==='win32'
  ?nativeEnvironment(root,readEnv('.env.qq'),readEnv('.env.windows'),process.env)
  :{...process.env,...readEnv('.env.qq')};
const store=new TiebaStyleStore({databaseFilePath:path.resolve(root,env.QQ_TIEBA_STYLE_DATABASE_FILE||'data/qq-tieba-style.sqlite')});
let tracker;
try {
  const command=process.argv[2]||'status';
  if(command==='status') console.log(JSON.stringify({status:store.status(),vocabulary:store.vocabulary(),examples:store.candidates(20)},null,2));
  else if(['once','learn'].includes(command)) {
    tracker=new QqUsageTracker({databaseFilePath:path.resolve(root,env.QQ_USAGE_DATABASE_FILE||'data/qq-usage.sqlite'),
      costControl:{monthlyTargetCny:Number(env.QQ_MONTHLY_COST_TARGET_CNY)||0}});
    const chatClient=createSwitchableChatClient({env,tracker});
    if(!chatClient.isConfigured) throw new Error('LLM is not configured');
    if(command==='learn') console.log(JSON.stringify(await tracker.costControl.run('tieba',()=>learnReplyStyles(store,chatClient))));
    else console.log(JSON.stringify(await new TiebaStyleLearner({store,chatClient,
      costControl:tracker.costControl,providerUrl:env.QQ_TIEBA_PROVIDER_URL||'http://127.0.0.1:9001'}).run()));
  } else throw new Error('usage: node scripts/learn-tieba-style.mjs status|once|learn');
} finally {store.close();tracker?.close();}
