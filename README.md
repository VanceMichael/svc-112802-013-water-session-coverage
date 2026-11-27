# 跨赛区水上活动的救援值守和改航

水上活动运营方的演练资料由参加名单、可拆时段、值守单位和水面活动回执组成，地点与单位均为虚构。

## 本地运行

运行环境使用 Node.js 22.23.4。程序只使用 Node.js 标准库。

```shell
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run records -- signal SIG-8
```

检索命令读取对应来源的合成资料，返回原始 JSON 记录。省略最后一个参数可查看该资料类型的全部记录。

[来源资料字段](docs/records.md)
