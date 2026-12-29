'use strict';
function xeroInboundOff() {
  return String(process.env.XERO_INBOUND_ENABLED || '').toLowerCase() !== 'true';
}
const OFF_REASON = 'Xero inbound is switched off (2026-10-05): Barclays open banking is the bank feed and Wren raises the invoices. Set XERO_INBOUND_ENABLED=true to allow.';
module.exports = { xeroInboundOff, OFF_REASON };
