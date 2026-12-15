# 人格配置与语境表达

人格训练是显式保存与检索参考，不修改模型权重。角色基座为 `config/system-prompt.md`，资料为 `config/longtu-knowledge.md`；普通聊天、引用、OCR、搜索结果、成员画像和后台学习不能写入人格配置。

## 保存、权限与回退

人格独立保存在 `data/qq-persona.sqlite` 的 `qq_persona_profiles` 和 `qq_persona_events`。提交先生成待确认草稿，只有本人确认或 `/persona save` 才激活；待确认默认 30 分钟有效。

| 范围 | 权限 | 生效对象 |
| --- | --- | --- |
| user | 本人或管理员 | 该用户的请求 |
| group | 管理员 | 当前群 |
| global | 管理员或 `QQ_PERSONA_GLOBAL_USERS` | 全部回复 |

```text
/persona train
/persona global 追加的规则
/persona add user 追加的规则
/persona replace global|group|user 完整的新配置
/persona preview
/persona save
/persona cancel
/persona list
/persona off
/persona undo
```

自然语言“记住我的口癖：……”默认创建 user 草稿；权限仍由程序检查。`global` 表示追加，`replace` 才替换。完整角色卡保留换行，总预算 12,000 字；超限明确拒绝，不能静默截断或丢掉新规则后报告成功。每次确认创建新版本；`off` 创建空活动版本，`undo` 把历史配置复制成新活动版本，均保留历史。

## 回复边界

已确认人格只补充表达，不能覆盖角色基座、权限、工具规则或当前问题。普通回复、主动接话、纯艾特、回击和改写共用人格约束。普通记忆仍是只读背景。

`referencePhrases` 是供解释或明确引用的原句，最多 24 条、每条 240 字，参与总容量校验。它们不进入日常高优先级人格提示；规划器仅在当前用户明确询问或要求引用时选择 ID，生成器只拿选中原句。问出处仍需核实；历史复读和语气相近不能激活这些原句。`preferredPhrases` 偶尔按语境使用，不作为固定结尾；投诉、叫停或配置质疑不能强塞示范。

群语感、外部语料和管理员人格可以同时输入。规划器的 `current_task`、`topic_relation` 决定当前问题、纠正与换题，不用固定词表认定角色语气或强制认错。真实问题必须回答，资料观点不能冒认成提问者观点，部分记录不能推出全期结论。互损依赖对象与当前语境，不能凭历史辱骂自动攻击当前用户。

配置见 `.env.qq.example` 的 `QQ_PERSONA_*`；停用 `QQ_PERSONA_MEMORY_ENABLED` 不删除库。实现为 `src/qq-persona-{store,manager}.js`、`contextual-voice.js` 和回复引擎。

## 验证与历史

离线运行 `node --test test/qq-persona-*.test.js test/reply-expression.test.js`，检查长卡尾部、容量、确认、权限、范围、版本、停用、回滚、群语感与外部资料并存。`scripts/evaluate-persona-voice.mjs` 的真实评测须遵循 [成本约束](model-cost-control.md)，使用独立密钥和有界账本，不发送 QQ 消息。

日志的 `group_style=…chars` 能区分配置存在与实际注入；语料条数、固定口癖命中或少量样例不能证明表达质量。观察任务完成、证据范围、人物归属、重复率和用户反馈。

2026-10-29 修复了单条规则 180 字截断、满容量追加丢失及强制认错等问题。历史部署证据与完整设计保留在 Git 的 `27efbcd` 及其祖先提交；生产备份路径见该版本文档。本说明只维护现行契约，不保留重复的逐轮调试记录。
