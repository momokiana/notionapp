import type { RpcErrorCode } from "@xiaoaixiaoai/protocol";
export class RuntimeError extends Error {
  readonly code: RpcErrorCode;
  constructor(code: RpcErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
export const UNKNOWN = () => new RuntimeError("outcome_unknown", "没收到明确回执。请在原会话核对，不要重发。 ");
export const OFFLINE = () => new RuntimeError("offline", "本机连接器不可用，请检查电脑端配置。");
export const INVALID = () => new RuntimeError("bad_request", "会话或请求参数无效。");
