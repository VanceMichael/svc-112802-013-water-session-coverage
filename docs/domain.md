# 调度域规则与接口

本文件说明 `lib/domain/` 如何把“封航、改航、值守、返岸”的业务规则落成代码。
所有判定都基于当前事实重算，不缓存放行结论，因此后补信号会立即改变前台视图。

## 核心对象

| 对象 | 说明 |
| --- | --- |
| `Schedule` | 调度聚合，持有水域、活动组、场次、值守船、信号、改航候选与个人名额 |
| 场次 `session` | 一次具体放行：名册、签到集合、返岸回执、状态（待放行 `pending` / 已放行 `released` / 已结束） |
| 改航候选 `candidate` | 换扇区的中间安排：确认集合、当地说明、领队接手后锁定 |
| 值守船 `boat` | 座位数、可服务扇区、跨区归属、转处置事件 `divertedTo` |
| 信号 `signal` | 封航、恢复、返岸（按组+人员代号）、值守接手，按编号幂等 |

## 不变量（违反即抛 `DomainError`）

1. **封航只阻断进入**：封航后已放行未结束的场次继续计入原扇区响应人数，`onWaterView` 仍列出在场人员。
2. **全员返岸才解除**：返岸信号按“实际人 + 场次”入账；名册全员有回执后场次才 `endedAt`，原值守要求才解除。
3. **重复清点**：同一人在同一场次只记一次，重复的进 `duplicate`，不增加返岸数、不释放其他小组名额；同编号信号拒绝重复入账。
4. **每人每时段一个名额**：`reservations[person][slot]` 唯一；不同时段互不影响。
5. **改航四关**：目标水域开放、经验组/活动允许、当地说明（`brief` 以 `水域编号:版本` 登记）、确认当时的值守覆盖；水上人员不能进候选，未确认人留在原名册。
6. **重新签到**：改航确认即按确认当时事实重新签到生成新场次；放行后可用 `rerouteRecheckIn` 到场复核。
7. **接手锁定**：候选一旦 `released` 即被领队接手，场地恢复信号不能取消，只允许取消尚未放行的候选。
8. **值守共享**：同船可服务多场，但同一时段累计责任人数不得超过 `seats`；跨区（`handoffArea` 与场次 `zone` 不同）必须有接手地负责人的“值守接手”信号。
9. **转处置排他**：`divertedTo` 非空的船不进入任何值守候选，因此不可能同时替换原组和新组。
10. **旧回执隔离**：返岸信号必须匹配该组当前已放行场次的水域，否则记为 `orphan`；旧场次回执不会让新场次提前结束。

## 放行门 `evaluateGate` / `releaseGapsView`

按顺序产出结构化缺口，前台可直接展示：

`VENUE_CLOSED` → `CLASS_NOT_ALLOWED` / `ACTIVITY_NOT_ALLOWED` → `BRIEF_MISSING_LOCAL`
→ `CHECKIN_INCOMPLETE` → `CAPACITY_EXCEEDED` → 值守缺口
（`BOAT_SECTOR_MISMATCH` / `BOAT_HANDOFF_MISSING` / `BOAT_CAPACITY` / `BOAT_DIVERTED`）。

值守判定见 `coverage.mjs`：DFS 搜索可行分配，失败时贪心复跑定位缺座位的场次与短缺人数。

## HTTP 接口（`lib/server.mjs`）

| 方法与路径 | 用途 |
| --- | --- |
| `POST /admin/venues` / `POST /admin/responders` | 主办方发布水域、登记值守船 |
| `POST /groups` | 领队提交分组名册 |
| `POST /groups/:id/check-in`、`POST /groups/:id/release` | 签到、放行 |
| `POST /groups/:id/reroutes` | 生成改航候选 |
| `PUT /reroutes/:id/brief` | 补目标水域当地说明 |
| `POST /reroutes/:id/confirmations` | 参加者确认 |
| `GET /reroutes/:id/gate` | 按确认当时事实试算放行缺口 |
| `POST /reroutes/:id/release`、`/recheck-in`、`/cancel` | 放行、到场复核、重新协商 |
| `POST /signals` | 接收封航/恢复/返岸/值守接手信号 |
| `POST /responders/:id/divert`、`/restore` | 待命船转处置与归建 |
| `GET /views/on-water`、`/views/duty-boats`、`/views/release-gaps` | 前台三大查询 |
| `GET /groups/:id`、`GET /venues/:id/status`、`GET /people/:key/trace` | 名册/水域/个人追溯 |

规则错误统一返回 `422` 与稳定 `code`，资源不存在返回 `404`。
