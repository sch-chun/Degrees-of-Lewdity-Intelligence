# Changelog

## 0.2.4

- 场景叙事与战斗叙事拆分为共享引擎的两种模式；战斗模式保留回合制战斗意图/事件提取，场景模式支持通用 passage 场景描述。
- 战斗叙事状态补全：玩家生理周期、射精/高潮状态提示、战前 N 步上下文、调试窗口、状态信息分类开关、多轮对话仅发送变化字段。
- 约束 AI 插入状态判断：新增权威 `Insertion status` 每回合摘要；仅为 `*penetrated*` / 实际插入活动状态标记 INSIDE，入口/即将进入/外部接触标记 OUTSIDE（depth 0），不再触发 `penetration.start`。
- 插入状态提示词改为 OUTSIDE / INSIDE 硬约束；移除易被误解为深入的 `penetration.approach` 事件，改为明确的外部接触事件 `outer_contact.at_entrance` / `outer_contact.ended`。
