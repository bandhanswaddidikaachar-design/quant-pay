#!/usr/bin/env node
/**
 * QuantPay Sandbox Portal entrypoint.
 *
 * Local:  node services/pay-portal/src/index.mjs
 * Env:    QUANT_PAY_PORT (default 4310), QUANT_PAY_BIND (default 127.0.0.1),
 *         QUANT_PAY_DB_PATH, REGULATED_UPI_ENABLED (default false),
 *         REGULATED_WALLET_ENABLED (default false)
 */

import { createPayPortal } from "./server.mjs";

const port = Number(process.env.QUANT_PAY_PORT || 4310);
const bind = process.env.QUANT_PAY_BIND || "127.0.0.1";

const portal = createPayPortal();
const { url } = await portal.listen(port, bind);

console.log(
  `quant-pay portal listening on ${url} [SANDBOX_ONLY | ZERO_REAL_MONEY | UPI=${portal.regulatory.regulatedUpiEnabled} | WALLET=${portal.regulatory.regulatedWalletEnabled}]`,
);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    await portal.close();
    process.exit(0);
  });
}
