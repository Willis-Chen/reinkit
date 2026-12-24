# 输入、动作与回执

## 如何发出一次操作

[AndroidSession](../packages/host/src/session.ts) 连接已部署的 Runtime，负责续租、分发事件和显式恢复会话。将会话传给 [bindTools](../packages/agent/src/index.ts) 仅得到 describe、observe、act、wait、cancel 五个操作。打开流、选择目标、管理应用、传输文件和授予控制权留在可信 Host。

下面演示同一条手势中两个独立触点。调用者决定动作序列和下一次观察。坐标使用当前观察对应显示屏的像素，原点在左上，按视频操作时应先消除播放器留白，再按编码尺寸与观察尺寸换算。

```ts
import { randomUUID } from "node:crypto"
import { AndroidInput, type AndroidSession } from "@reinkit/host"

export async function pinch(session: AndroidSession) {
  await session.acquireControl()
  try {
    const view = await session.observe({ surfaceId: "main", include: [] })
    const x = Math.floor(view.width / 2)
    const y = Math.floor(view.height / 2)
    const action = AndroidInput.gesture([
      { id: 0, phase: "down", x: x - 80, y },
      { id: 1, phase: "down", x: x + 80, y },
      { id: 0, phase: "move", x: x - 30, y, delayMs: 50 },
      { id: 1, phase: "move", x: x + 30, y },
      { id: 1, phase: "up", x: x + 30, y, delayMs: 30 },
      { id: 0, phase: "up", x: x - 30, y },
    ])
    const actionId = randomUUID()
    const result = await session.act({ actionId, observationId: view.observationId, action })
    return result.status === "accepted"
      ? await session.wait({ actionId, timeoutMs: 2000 })
      : result
  } finally {
    await session.releaseControl()
  }
}
```

## 能力与边界

所有动作要求当前写权和同会话有效观察。通用动作直接传 `type` 及对应字段，扩展动作是 `{type, version: "1", params}`。[AndroidInput](../packages/host/src/input.ts) 只构造动作，执行仍通过 act。

| 操作 | 参数和语义 |
| --- | --- |
| tap、swipe、activate | tap 接收坐标或节点引用，swipe 接受起终点与 durationMs，activate 需要节点引用及 ui.observe |
| input.tap、input.longPress、input.drag | 连击次数与间隔、按住时长、拖动前的停留由调用方指定 |
| input.gesture | down、move、up 共用 steps，触点 ID 0–9。可跨动作保留触点。单批含 1–2048 步，单次相对延时最多 10 秒，总延时最多 60 秒。整批先校验后派发 |
| input.scroll | dx、dy 表示鼠标横纵滚轮量。x、y 是事件位置 |
| input.key | code 加 press、down 或 up。组合键用 codes，依次按下、倒序释放，最多六键 |
| input.back、input.home、input.recents、input.wake、input.sleep | 系统按键。没有物理显示电源模式切换或绕过安全锁屏的接口 |
| input.release | 主动释放持续触点与按键。失去写权、断线、过期及显示几何变化也会触发清理 |
| typeText、input.keys、input.paste | 需要 input.text。typeText 优先使用活动的 ReinKit 输入连接，其次通过可用无障碍后端操作编辑器。keys 使用虚拟键盘字符映射。paste 需要额外的 clipboard，可传入 text 覆盖剪贴板，或粘贴现有内容 |
| clipboard.get、clipboard.set | 经 android.invoke 读写剪贴板。set 另需当前写权。系统或 ROM 拒绝时不切换身份重试 |
| ime.edit、ime.action、ui.setText | 见[编辑和语义操作](09-ui.md)。输入法列表、启用和切换见[设备设置](08-device.md) |

## 中断、验证和恢复

- [会话仲裁](../android/shell/src/main/kotlin/dev/reinkit/shell/Sessions.kt) 按控制代次隔离输入，撤权时只标记仍在执行或排队的动作取消，旧输入和监控清理完成后再交接。规则附带注册时的控制代次。观察有效期 15 秒，保留最近 512 个观察，动作账本最多 4096 项。已留存的重复 actionId 仅返回已有回执，重用 ID 改意图会被拒绝。长会话每次调用 `AndroidSession.nextActionId()` 分配新动作，按生成次序提交，详见[回执窗口与过期处理](03-runtime-protocol.md)。
- [执行器](../android/shell/src/main/kotlin/dev/reinkit/shell/input/ActionDispatcher.kt) 在派发前复核权限、显示屏版本与节点。cancel 尝试打断未完成动作。已产生输入的动作可以返回 cancelled 和 injected=true，表示后续步骤被阻止，已触发的 UI 变化可能保留。已结束的持续按压用 input.release 收尾。AbortSignal 只停止 Host 等待。
- 终态回执带 elapsedMs。dispatched 表示后端受理，业务效果通过 action.changed、ui.changed、节点复查或新视频帧判断。可选 expect 支持 focused 加 role，前置条件已满足时拒绝并返回 ALREADY_SATISFIED。派发后仅做一次即时检查，匹配才返回 matched。没有通用的文字提交保证、自动重试或回滚。
- 控制连接丢失后，在租期内显式调用 resume。恢复时轮换凭证，重新订阅事件，保留原动作结果。旧迭代器结束后用新的 events() 读取回放。若出现 RESYNC_REQUIRED，需要重新获取当前状态和观察。重新申请写权和媒体订阅，不能重发结果不明的动作。
