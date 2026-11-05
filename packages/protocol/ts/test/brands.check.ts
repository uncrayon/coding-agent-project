import type { DeviceId, Epoch, EventId, HarnessId, NodeId, NodeSeq, RequestId, Seq, SessionId, ToolCallId } from "../src/index.ts";
import { ids } from "../src/index.ts";

const session = ids.session("session:01JC2G7Q8M3X9K4T5V6W7Y8Z9A");
const node = ids.node("node:01JC2G7Q8M3X9K4T5V6W7Y8Z9B");
const seq = 1 as Seq;

// @ts-expect-error a plain string is not a SessionId
export const a: SessionId = "session:01JC2G7Q8M3X9K4T5V6W7Y8Z9A";
// @ts-expect-error a NodeId is not a SessionId
export const b: SessionId = node;
// @ts-expect-error a SessionId is not a NodeId
export const c: NodeId = session;
// @ts-expect-error a SessionId is not a DeviceId
export const d: DeviceId = session;
// @ts-expect-error a plain string is not an EventId
export const e: EventId = "cp/x";
// @ts-expect-error a plain string is not a ToolCallId
export const f: ToolCallId = "toolu_01";
// @ts-expect-error a plain string is not a RequestId
export const g: RequestId = "apr_x";
// @ts-expect-error a plain string is not a HarnessId
export const h: HarnessId = "claude-code";
// @ts-expect-error a plain number is not a Seq
export const i: Seq = 1;
// @ts-expect-error a Seq is not an Epoch
export const j: Epoch = seq;
// @ts-expect-error a Seq is not a NodeSeq
export const k: NodeSeq = seq;
export const ok: string = session;
export const okNumber: number = seq;
