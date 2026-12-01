// The candidate that a new maintainer inherits. Work through README.md before editing.
export type ObservedInvoice = {
  amountCents: number;
  limitCents: number;
};

export function classify(invoice: ObservedInvoice): string {
  const reviewLimitCents = 10_000;
  return invoice.amountCents > reviewLimitCents ? "review" : "within policy";
}
