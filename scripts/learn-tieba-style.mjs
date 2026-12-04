// Maintenance only: no QQ deliveries. Use the same environment as the backend.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { TiebaStyleStore } from '../src/tieba-style-store.js';
import { TiebaStyleLearner, learnReplyStyles } from '../src/tieba-style-learning.js';
import { OpenAICompatibleChatClient } from '../src/chat-client.js';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
for(const name of ['.env.qq',...(process.platform==='win32'?['.env.windows']:[])]) {
  const file=path.join(root,name);
  if(fs.existsSync(file)) dotenv.config({path:file,override:true,quiet:true});
}
const store=new TiebaStyleStore({databaseFilePath:path.resolve(root,process.env.QQ_TIEBA_STYLE_DATABASE_FILE||'data/qq-tieba-style.sqlite')});
try {
  const command=process.argv[2]||'status';
  if(command==='status') console.log(JSON.stringify({status:store.status(),vocabulary:store.vocabulary(),examples:store.candidates(20)},null,2));
  else if(['once','learn'].includes(command)) {
    const chatClient=new OpenAICompatibleChatClient({apiKey:process.env.LLM_API_KEY,
      baseUrl:process.env.LLM_BASE_URL||'https://api.deepseek.com',model:process.env.LLM_MODEL||'deepseek-chat'});
    if(!chatClient.isConfigured) throw new Error('LLM is not configured');
    if(command==='learn') console.log(JSON.stringify(await learnReplyStyles(store,chatClient)));
    else console.log(JSON.stringify(await new TiebaStyleLearner({store,chatClient,
      providerUrl:process.env.QQ_TIEBA_PROVIDER_URL||'http://127.0.0.1:9001'}).run()));
  } else throw new Error('usage: node scripts/learn-tieba-style.mjs status|once|learn');
} finally {store.close();}
