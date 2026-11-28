# 跨赛区水上活动的救援值守和改航

水上活动运营方的演练资料由参加名单、可拆时段、值守单位和水面活动回执组成，地点与单位均为虚构。

本仓库在来源检索工具之上提供一个 Node.js 调度后端，把活动前的签到、放行、改航、封航清点和收队串成一个可信的“可出发状态”。

## 本地运行

运行环境使用 Node.js 22.23.4。程序只使用 Node.js 标准库。

```shell
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run demo
npm start            # 默认 http://localhost:8080，可用 PORT 覆盖
npm run records -- signal SIG-8
```

- `npm test`：18 个测试，覆盖值守覆盖算法、调度规则与 HTTP 适配层。
- `npm run demo`：按时间分阶段喂入 fixture 信号，演示封航后在水、重复清点、跨区接手、改航放行、船转处置和回岸追溯。
- `npm start`：装载 fixture 后启动 HTTP 后端，接口清单见 [调度域规则与接口](docs/domain.md)。
- `npm run records`：读取来源资料的原始 JSON 记录，省略编号可查看该类型全部记录。

## 目录

```
lib/domain/errors.mjs     领域错误与稳定 code
lib/domain/time.mjs       来源时刻解析（UTC/本地偏移）
lib/domain/coverage.mjs   值守覆盖判定（扇区、跨区接手、座位、同时值守）
lib/domain/schedule.mjs   调度聚合：登记、签到、放行、改航、信号、转处置
lib/domain/views.mjs      前台查询：名册、在水人员、值守船、放行缺口、个人追溯
lib/domain/bootstrap.mjs fixture 装载
lib/server.mjs            node:http 路由适配层
lib/main.mjs              服务入口
test/                     node:test 测试
```

[来源资料字段](docs/records.md) · [调度域规则与接口](docs/domain.md)
