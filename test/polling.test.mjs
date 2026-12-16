import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Evaluate individual functions with stubs, never the application entry point.
function isolatedFunction(source, name, nextName, context) {
  const start = source.indexOf(`  async function ${name}(`);
  const end = source.indexOf(`\n  ${nextName}`, start);
  assert.ok(start >= 0 && end > start, `Function boundaries: ${name}`);
  return new vm.Script(`${source.slice(start, end)}\n${name};`).runInNewContext(context);
}

for (const filename of ["payment-check.js", "crocopay-payment.js"]) {
  const source = readFileSync(new URL(`../public/${filename}`, import.meta.url), "utf8");

  test(`${filename}: one status request also delivers the support message`, async () => {
    const invoice = { id: "invoice-1", status: "Pending", supportMessage: { text: "hello", at: 123 } };
    const fetched = [];
    const consumed = [];
    const query = isolatedFunction(source, "queryCurrentInvoiceStatus", "async function checkPaymentStatus(", {
      currentInvoiceId: "invoice-1",
      fetchJson: async url => { fetched.push(url); return invoice; },
      window: { __manualWidget: {
        consumeState: value => consumed.push(value),
        pollManualState: () => assert.fail("duplicate status request")
      } },
      sameInvoiceId: (a, b) => a === b,
      completeInvoicePayment: () => assert.fail("unexpected completion"),
      markInvoiceExpired: () => assert.fail("unexpected expiration")
    });
    assert.equal(await query(), "pending");
    assert.deepEqual(fetched, ["/api/check-invoice/invoice-1?includeSupport=1"]);
    assert.equal(consumed[0], invoice);
  });

  test(`${filename}: ignored status reaches the expiration handler without a second request`, async () => {
    let expired = 0;
    let reads = 0;
    const query = isolatedFunction(source, "queryCurrentInvoiceStatus", "async function checkPaymentStatus(", {
      currentInvoiceId: "invoice-1",
      fetchJson: async () => { reads++; return { id: "invoice-1", status: "Ignored" }; },
      window: {},
      sameInvoiceId: (a, b) => a === b,
      markInvoiceExpired: () => { expired++; }
    });
    assert.equal(await query(), "expired");
    assert.equal(expired, 1);
    assert.equal(reads, 1);
  });

  test(`${filename}: hidden tabs do not run automatic status checks`, async () => {
    const check = isolatedFunction(source, "checkPaymentStatus", "function startStatusPolling(", {
      currentInvoiceId: "invoice-1",
      document: { hidden: true },
      queryCurrentInvoiceStatus: () => assert.fail("hidden tab issued a request")
    });
    await check();
  });

  test(`${filename}: hidden tabs do not check late invoices`, async () => {
    const check = isolatedFunction(source, "checkLateInvoiceStatuses", "function requestId(", {
      document: { hidden: true },
      fetchJson: () => assert.fail("hidden tab issued a late status request")
    });
    await check();
  });
}
