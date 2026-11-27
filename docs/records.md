# 来源资料

每个资料类型对应 `fixtures/` 下同名的 UTF-8 JSON 文件。顶层是记录数组，`id` 是这份来源资料内的行号。
文件中的时间字符串如果含 `Z` 则使用 UTC，其他完整时刻含本地偏移。资料保留各来源分别报告的事实，某个来源版本可能先于另一个来源取得。
不同来源的业务字段按下表对应。空值表示该记录未提供该字段。

| 文件 | 字段说明 |
| --- | --- |
| `venue.json` | zone 与 sector 分别表示赛区及水面覆盖扇区，backupWindow 指候补活动窗 |
| `roster.json` | class 区分公开和较高经验组，brief 属于参加者阅读的当次水域说明版本。personKeys 是名单已登记的人员代号。 |
| `responder.json` | seats 为每船最大责任人数，sectors 列出可服务扇区，releaseStatus 为先前任务值守解除状态 |
| `signal.json` | kind 表示封航、返岸、恢复，effectiveAt 为发出方记载的实际时间。返岸时 group 与 personKeys 对应点到的活动组和人员。值守接手由接手场地报告。 |
