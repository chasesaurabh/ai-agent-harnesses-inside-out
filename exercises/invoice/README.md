# The on-call handover

This candidate is deliberately incomplete. It runs in your extracted release. There are no external services.

1. Run `npm run capstone`. Read the demonstrated invoice and the function in `decision.ts`. Record one condition the passing test cannot distinguish. Write a prediction before opening the next file.
2. Open `on-call-update.json`. Add a test in `handover.test.ts` using the policy owner's new facts. Run it against the inherited code. Keep the failed assertion as your first piece of evidence.
3. Repair `decision.ts`. Keep the new test. Add a third case with a different limit chosen by you, then an equality case. Predict which would fail if a reviewer accidentally changed the comparison operator.
4. Run `npm run lab -- takeover` to compare with the integrated service. Run `npm run lab -- upgrade` to investigate the separate paused booking. A successful invoice fix gives the worker no new authority. Record the field you can recover and the authorization decision you must make again.
5. Hand over the first failing observation, your change, the regression case, your release or rollback decision, and the unresolved booking. The chapter includes a worked explanation.
