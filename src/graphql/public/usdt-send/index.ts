import { usdtSendFor } from "@services/usdt-send"

import { usdtSendFields } from "./fields"

export const usdtSend = usdtSendFields((accountId) => usdtSendFor(accountId))
