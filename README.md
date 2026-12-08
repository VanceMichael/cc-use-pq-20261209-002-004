# 借展藏品状态交接台

展出馆记录借展物件的入馆和撤展状态。任一必测部位的变化超出约定容差时，出借机构须先复核，实物才能归还。系统同时保存原始检查包、处理记录和已签发的馆际凭据，收件方可在离线环境查看并核对。

借展期间经出借馆同意的局部修护（例如铜鼓口沿清理）会登记事先批准的位置范围；修护完成时检查员提交带观察时间的见证包。同一次返程比较按位置选择合法参照：批准范围内且时点相符的位置以修护见证读数为基准，其余位置仍以入馆读数为基准，每条比较都记录实际引用的是哪一次读数。已签发凭据的参照随签名冻结，事后补登的见证不能改写凭据；迟来、时点不符或损坏的见证不能影响交割。

## 本地启动

需要 Node.js 22.15 或更新的 Node.js 22 版本。装好锁定依赖后执行 `npm test`，或执行 `npm run build && npm run demo` 体验完整流程（含清理见证场景的 `npm run demo:witness`）。演示用虚构场馆和借展记录，在回环地址启动。

将双方约定的 32 字节校验密钥以十六进制形式赋给 `DESK_KEY`，只在受信任的场馆工作人员之间保存。`DESK_DATABASE` 默认为 `collection.sqlite`，`DESK_PORT` 默认为 8080。构建后用 `npm start -- serve` 启动，服务仅监听回环地址。机构和复核员标识由本地操作员登记并确认。

## 借展办理

1. 向 `POST /institutions` 发送 JSON，字段 `id` 和 `displayName` 分别填写机构标识和名称。
2. 在 `POST /instruments` 登记设备机构、仪器编号、校准有效期和值域。字段为 `id`、`institution`、`validFrom`、`validUntil`、`widthMax` 和 `moistureMax`。有效期含起点，排除终点。
3. 在 `POST /loans` 登记借展物件。字段为 `id`、`label`、`owner`、`host`、`createdAt`、`dueAt` 以及 `zones`。每条区域规则包括 `zone`、`metric`（`width` 或 `moisture`）和非负整数 `tolerance`。时间用 Unix 毫秒，宽度用微米，潮湿度用千分之一百分点。
4. 对经出借馆同意的修护范围，向 `POST /approvals`（别名 `POST /treatments`）登记批准。字段为 `id`、`objectId`、`institution`（必须是借展的出借馆 `owner`）、`approvedAt`、可选 `evidence`，以及 `positions` 列表；每项为 `{ "zone": "RIM", "metric": "width" }`，也兼容 `zones`/`scope` 数组或顶层单个 `zone`+`metric`（同意机构可写作 `approvedBy`，时间可写作 `consentedAt`）。批准时间须落在借期内，位置必须属于借展规则，同一位置不能重复批准。相同 `id` 与相同内容重放返回既有记录（`repeated: true`），同 `id` 不同内容拒收。`GET /approvals?objectId=...` 可查询。
5. 用 `application/octet-stream` 向 `POST /surveys` 上传检查包。包头内层首条记录声明用途阶段：`arrival`（入馆，阶段字节 1）、`return`（撤展，字节 2）或 `witness`（修护完成见证，字节 3）。入馆和返程包的每项必测区域和指标恰好出现一次；见证包只需覆盖已批准的位置，且每个读数都必须落在事先批准范围内。同一物件的返程检查按实际观察时间递增；见证不受上传顺序限制，但其观察时间必须晚于入馆、且不早于对应批准时间。原字节重投返回已有记录及该记录当前评价，同编号但字节不同的资料会被拒收；校验和损坏的包在解析阶段即被拒绝，不会落库。
6. 返程包受理时立即形成该次返程的比较判断并持久化：每个位置在「入馆读数」与「最新一次时点相符的合法见证读数（严格晚于入馆、严格早于本次返程、不早于批准时间）」之间选择参照。比较结果包含 `baseline`（被引用参照值）、`arrivalValue`（入馆值）、`delta`（相对被引用参照的差值）、`arrivalDelta`（相对入馆的总变化）以及 `reference: { kind: 'arrival'|'witness', surveyId, fingerprint, observedAt }`。批准范围外或缺少合法见证的位置一律按入馆状态核对；相对所选参照超出容差的位置仍产生 `hold`，须按第 7 步保全复核。见证迟于撤展包上传、旧文件重放或时点不符，都不会回溯改写已经形成的比较。
7. 返程进入隔离时，通过 `POST /surveys/{id}/clearance` 记录出借馆检查员的处置。提供 `reviewer`、`institution`、`evidence` 和 `decidedAt`。决定只作用于最新一次受到隔离的检查，之后重新测量会重新判断。
8. 向 `POST /handoffs` 发送 `id`、`objectId`、`surveyId`、`from`、`to`、`issuedAt` 和 `seal`，收取二进制凭据。发件方是当前保管机构，收件方是出借机构，办理时间介于最后一次有效证据和借期截止之间。相同请求的重试返回相同字节。凭据的每条比较条目都带有所引用参照的 `kind`、`surveyId` 和 `observedAt`，签名覆盖这些字段；凭据签发后即冻结，之后补登的见证不会改变其字节或内容。

`GET /loans/{id}` 显示保管方、批准范围、检查记录、最新返程的比较依据及交接。`GET /loans` 可按阶段 `stage`、期限 `before` 筛选，并使用 `limit` 和排他的物件编号 `after` 翻页。`GET /loans/{id}/history` 可按事件序号查询（含 `approval-recorded`、`witness-recorded`）。`GET /surveys/{id}/assessment` 可在重启后重复查询任意一次返程当时的判断依据；`/surveys/{id}/packet` 和 `/handoffs/{id}/receipt` 下载原始二进制凭据。

## 离线核验

使用 `npm start -- inspect-survey PACKET` 检查测量包并查看读数（见证包同样适用）。`npm start -- verify RECEIPT` 用 `DESK_KEY` 核验已发交接，并在每条条目中显示当时引用的参照种类与包编号。

双方提供入馆和返程两份测量后，可运行 `npm start -- check-pair RECEIPT ARRIVAL RETURN` 检查两份资料是否支持回执里的比较，发现不一致时退出码为 2。回执通过指纹绑定返程包；单独提供的入馆包以交接方保存的原始资料为准。若回执包含见证参照，把相应见证包作为额外参数追加即可，可传多份：

```
npm start -- check-pair RECEIPT ARRIVAL RETURN WITNESS1 [WITNESS2 ...]
```

核验器按回执每条目签名的参照编号选择基准包：入馆参照用 `ARRIVAL`，见证参照用追加的见证包，重算 `返程值 - 参照值` 并与签名差值比对；缺少被引用的见证包、参照包阶段或观察时间不符、差值不一致都会报告问题并以退出码 2 结束。值班人员也可用 `npm start -- basis SURVEY_ID` 读取 `DESK_DATABASE` 中某次返程持久化的完整判断依据（含每个位置的参照溯源）。

## 包格式

包头使用小端序并包含用途、记录数和正文大小，每条内层记录有独立长度。读取时检查总长度、校验值、各个字段的范围和正文剩余字节。检查包的摘要用于发现损坏，交接回执另带带密钥的校验码。无法识别的版本、非 UTF-8 文本、长度矛盾、重复测量和尾部多余字节会被拒绝。协议定义和演示场景中可查询各字段的结构。

- 检查包（信封用途字节 1）首条内层记录为包头，阶段字节：`1=arrival`、`2=return`、`3=witness`；其后每条读数记录标记为 `2`。
- 交接回执（信封用途字节 2）首条为身份记录（标记 `1`），其后每条比较条目：旧版条目标记 `2`，仅含区域、指标和有符号差值，核验时以入馆包为参照；新版条目标记 `3`，在差值后追加参照种类字节（`1=arrival`、`2=witness`）、参照包编号（长度前缀文本，可为空）和参照观察时间（小端 u64）。
