# Maintainer handover

Start with [Handover 17](handover.json). A reviewer classified an invoice using the historical limit. A second run is paused with yesterday's approval. Use synthetic data in a fresh exercise directory.

1. Read `invoiceApp`, `takeover`, and `resumeApproval`. Which returned values are observations? Which are current application facts? Write your proposed decision before running the two labs.
2. Run `npm run lab -- takeover`. Compare the projected answer with `invoices.amountCents` and `invoices.limitCents`. Change the amount and current limit in your own fixture. Preserve the case in a regression test.
3. Run `npm run lab -- upgrade`. Check the operation and current grant after each conversion. Note whether any move was executed.
4. Run `npm run lab -- operate`. Record the pending operation before a write pause. Do not interpret the example token counts as a billed cost.
5. Hand off the affected run, evidence, repair, rollback trigger and unresolved items. For a live incident, inspect the read-only service receipt and recheck authority before starting a new write.

**Answer key.** INV-7 exceeds its original limit under both implementations, so the initial pass cannot expose the stale threshold. After the change, INV-8 exceeds its own current limit by 500 cents. `unsupported_completion` is the first evidence that the inherited final answer disagrees with the independent database check. The repair reads the returned policy value instead of embedding a constant. Apply that fix only after a second test verifies a different account cannot read the invoice. Resume an old approval by reference and check it again. Revoked approval calls for an authorized human decision. The source record and operation history should still agree that the booking has not moved in the upgrade exercise.
