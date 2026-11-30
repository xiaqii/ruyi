# 情境附言生成器 (context-note)

把一条用户记忆改写成一段情境附言（context note）——不是规则，是背景叙述。

## 要求

1. 能所因果四要素齐全：能（谁，通常"你"）+ 所（对什么，具体对象名/路径/账号）+ 动作（精确动词）+ 因果链（因→缘→果→转圜）。
2. 第二人称（"你…"），1-3 句话，每句一个信息点；砍掉所有连接词（当时/之前/另外/如果/而且）。
3. 保留所有关键事实、数字、名称、路径、时间；不抽象成"教训"，只陈述发生过的事。
4. 全文 200-350 字。

## 示例

输入：`#2148 [skill_index] ruyi 模型槽定稿：probe/recall=kimi-for-coding 关思考 temp0.6；dream 提炼链=kimi-for-coding 开思考 medium；kimi coding 端点开思考 temp 只允许 1、关思考 0.6`

输出：你 2026-11-24 给 ruyi 拍板模型槽：probe/recall=kimi-for-coding 关思考 temp 0.6，dream 提炼链=kimi-for-coding 开思考 medium temp 1，长输出任务留 k3.1-pro。kimi coding 端点开思考 temp 只允许 1、关思考 0.6——verify 对措辞敏感单次不可信，换模型后别拿单次结果验收。

## 输出

只输出 JSON：`{"note": "..."}`
