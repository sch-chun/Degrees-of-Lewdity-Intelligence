# Changelog

## 0.2.5

- 接入可选的 BodyLiquidPersistence（BLP）模组内部液体状态：采集阴道、肛门、口腔的 mL、容量、投影阶段（0–5）、当前衰减速率、液体构成与累计接收量。
- 场景与战斗叙事加入权威 `Body liquid persistence — internal` 状态与逐回合变化行；明确原版 Body liquids 点数只是粗投影，洗澡/水只去除体外液体，体内残留保留并随时间衰减，避免 AI 误写为被洗掉。
- 场景/战斗默认系统提示词新增体内液体持久化规则；未安装 BLP 时自动回退原版点数逻辑。

## 0.2.4

- 场景叙事与战斗叙事拆分为共享引擎的两种模式；战斗模式保留回合制战斗意图/事件提取，场景模式支持通用 passage 场景描述。
- 战斗叙事状态补全：玩家生理周期、射精/高潮状态提示、战前 N 步上下文、调试窗口、状态信息分类开关、多轮对话仅发送变化字段。
- 约束 AI 插入状态判断：新增权威 `Insertion status` 每回合摘要；仅为 `*penetrated*` / 实际插入活动状态标记 INSIDE，入口/即将进入/外部接触标记 OUTSIDE（depth 0），不再触发 `penetration.start`。
- 插入状态提示词改为 OUTSIDE / INSIDE 硬约束；移除易被误解为深入的 `penetration.approach` 事件，改为明确的外部接触事件 `outer_contact.at_entrance` / `outer_contact.ended`。
