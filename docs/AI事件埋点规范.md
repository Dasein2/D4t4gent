# AI 业务事件埋点规范

本文记录 AI 语音服务、AI 会话及 AILover 换装视频的埋点定义。原始说明缺少的取值标为“未注明”。

| `event_type` | 事件名称 | 事件类型 | 落库表前缀 | 操作步骤（触发时机） | 预期记录字段 | 备注与参数说明 |
|---:|---|---|---|---|---|---|
| `89` | 进入/退出 AI 语音服务页 | 页面事件 | `event` | 用户进入或退出 AI 语音服务页时触发。 | **进入记录：** `uid`、`sn`、进入时间、`st_ed=1`、`event_type`、`pid`。<br>**退出记录：** `uid`、`sn`、退出时间、`st_ed=2`、`event_type`、`pid`。 | `event_type=89`。 |
| `90` | 使用 AI 语音服务 | 未注明 | `event` | AI 服务 H5 加载成功时触发；每次重新进入均需触发。 | `uid`、`sn`、开始时间、`st_ed=1`、`event_type`、`pid`。 | `event_type=90`。 |
| `113` | AI 排队弹窗 | 曝光事件 | `event` | **开始：** 弹窗弹出时触发，`st_ed=1`。<br>**结束：** 排队结束或用户手动关闭弹窗时触发，`st_ed=2`。 | **开始记录：** `uid`、`sn`、进入时间、`st_ed=1`、`event_type`、`pid`、`duration=0`。<br>**结束记录：** `uid`、`sn`、进入时间、`st_ed=2`、`event_type`、`pid`、`duration`。 | `event_type=113`。`duration` 记录排队时间。`sid_1`：`1` 表示自动排队结束并开始使用 AI；`2` 表示手动退出排队。 |
| `133` | 正式开始 AI 会话 | 点击事件 | `event` | 用户点击 **Start** 时触发。 | `uid`、`sn`、点击时间、`st_ed=1`、`event_type`、`pid`。 | `event_type=133`。 |
| `134` | 使用 AI 会话 | 页面事件 | `event` | 用户进入或退出 AI 会话页面时触发。 | **进入记录：** `uid`、`sn`、进入时间、`st_ed=1`、`event_type`、`pid`、`duration=0`。<br>**退出记录：** `uid`、`sn`、退出时间、`st_ed=2`、`event_type`、`pid`、`duration`。 | `event_type=134`。`duration` 记录会话使用时长，计算方式为 `ed_time - st_time`。`sid` 上报人物 ID（11 月 16 日新增）。 |
| `221` | AILover 换装视频按钮 | 按钮曝光 | `event` | 加载成功且按钮实际展示时触发。 | `uid`、`sn`、响应时间、`st_ed`、`event_type=221`、`pid`、`sid`（人物 ID）、`sid2`（`background_videos[].id`）。 | 原说明记载 `sid=data.id`；`st_ed` 取值未注明。 |
| `219` | AILover 换装视频按钮点击跳转 | 按钮点击 | `event` | 用户点击换装按钮时触发。 | `uid`、`sn`、响应时间、`st_ed`、`event_type=219`、`pid`、`sid`（人物 ID）、`sid2`（`background_videos[].id`）。 | 原说明记载 `sid2=background_videos[].id`，例如 `"scene_1"` 表示该人物的换装场景；`st_ed` 取值未注明。 |
| `220` | AILover 换装视频播放 | 视频使用 | `event` | **开始：** 视频成功播放时触发。<br>**结束：** 用户切走或离开时触发。 | 原始字段清单包含 `uid`、`sn`、响应时间、`event_type=220`、`pid`、`sid`（人物 ID）、`sid2`（`background_videos[].id`）。<br>**开始：** `st_ed=1`。<br>**结束：** `st_ed=2`、`duration`。 | 原始说明未注明开始和结束记录各自包含哪些公共字段。 |

## 字段说明

- `event_type` 表示事件编号。
- `st_ed` 的取值及含义见各事件的触发和记录说明。
- `duration` 表示事件持续时长，原始说明未注明单位。
- `sid`、`sid_1`、`sid2` 的含义见各事件的参数说明。
