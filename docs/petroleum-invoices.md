# Petroleum invoices

## Enable access

In **Admin → Users**, add or edit an employee, check **Allow petroleum invoices**,
and save. The default is disabled, including for existing employees. Admins always
have access. The assigned seller and user must also be active.

The employee's **Petroleum invoices** navigation appears on the next focus or
within 30 seconds while the page is visible. Revocation is enforced on every API
request by loading the current user from MongoDB; it does not wait for JWT expiry.
The profile API cannot grant this permission.

## Workflow

Use **Petroleum invoices → New / upload invoice**. Select a saved buyer and petroleum
items from the assigned seller's catalogue. Buyer selection fills business name,
NTN/CNIC, province, address and registration type. Item selection fills description,
HS code, unit, selling price, rate and SRO details. Quantity, price, discounts and
extra/further tax recalculate line amounts and totals. The backend checks ownership,
loads the canonical buyer/item details, and calculates linked line amounts again.
Buyer and item IDs, unit prices, and the creating user are retained outside the
production DI JSON so selections restore when a draft is reopened.

Alternatively, enter imported details,
upload one JSON file (under 90 KB), or paste the invoice JSON. Importing does not
publish. Select the seller as an administrator; employees use their assigned
seller. An imported seller NTN must match that seller. The backend takes the
seller's registered identity and encrypted FBR token from its seller record.

1. Save a draft.
2. Validate with FBR and review any invoice/item errors.
3. Choose **Publish to FBR** and confirm the live submission. The backend validates
   the saved payload again before making one production POST.
4. View the returned FBR invoice number and receipt. Download the saved invoice JSON.

Draft rows in the petroleum list also provide **Edit**, **Delete**, and **Publish**
actions. Delete and Publish require confirmation. The list refreshes the current
status after either action, including failed publish attempts. Published,
submitting, and unconfirmed invoices provide **View invoice** instead of draft actions.

The main form follows the existing sale-invoice layout with a compact item table,
active-line product description and levy fields, and a totals / Save Invoice area.
After saving, the draft exposes separate Validate and Publish actions. Saving
never contacts FBR. Item selectors contain only that seller's Petroleum Products.
Changing the seller on a new invoice clears the previous buyer and item selections.

Additional details retain the DI fields, including tax withheld at source,
fixed notified value, FED, extra/further tax, discounts and SRO details. Monetary
amounts and non-percentage rate descriptions are preserved; the software does
not assume that a demonstration tax rate, HS code or SRO applies to the seller.
FBR reference data and the seller's applicable treatment determine those values.
This module handles JSON invoices, not extraction from PDF/image scans.

## Separation from the existing workflow

Petroleum invoices use `/api/petroleum-invoices` and the `petroleuminvoices`
collection. Existing invoice routes, their collection, forms, sandbox scenarios,
and dashboard totals are unchanged. No existing records are moved or classified.
This permission controls the new section; it does not remove capabilities from
the existing invoice workflow. Deploy both applications to use the new section.

## FBR contract and sources

Implementation reference: [FBR/PRAL DI API specification v1.12](https://download1.fbr.gov.pk/Docs/20257301172130815TechnicalDocumentationforDIAPIV1.12.pdf),
sections 4, 5 and 9 (accessed 2026-11-16).

- Petroleum is sandbox scenario `SN012`; `scenarioId` is sandbox-only. This module
  retains `SN012` as local metadata and omits it from production payloads.
- Production endpoints are `validateinvoicedata` and `postinvoicedata` under
  `https://gw.fbr.gov.pk/di_data/v1/di`, or backend `FBR_API_BASE_URL` when configured.
  Sandbox testing remains in the existing admin FBR Sandbox section.
- `saleType` is `Petroleum Products`. The field structure follows the DI model;
  the rate is the applicable FBR reference description rather than a universal
  `1.43%`. Registered buyers require NTN/CNIC. It is optional for unregistered buyers.
- The production request sends blank Extra Tax as numeric zero and uses the
  original FBR invoice reference for debit notes. Sale invoices send an empty
  reference. Text cleanup for FBR applies to names, addresses and descriptions.
- A successful validation must explicitly contain `validationResponse.statusCode`
  `00` and no failing item statuses. Publication also requires an FBR invoice number.
- Choose the Petroleum Levy Rate shown in IRIS for each line. The portal sends the
  label in `petroleumLevyOn` (`No Levy`, `Direct Sale`, `Retail Sale`, or
  `Differential`). Re-select the category on drafts using the older choices.
- Enter `fixedNotifiedValueOrRetailPrice` as a number on each line before sending to
  FBR. Use the applicable notified value or retail price, and enter zero when the
  field does not apply. FBR error `0090` identifies a value the portal should review.
  If there is no applicable amount, verify the product's HS code and sale type in
  IRIS. Drafts can be saved while these fields are being completed.

The user's example is supported as an input shape; its particular HS code, rate,
SRO and totals are not certification that FBR will accept it for a real seller.

## Submission recovery

Only drafts can be edited or deleted. An atomic state change from `draft` to
`submitting` prevents concurrent submission and freezes the exact saved payload.
There are no automatic POST retries. Stale browser revisions cannot publish a
different revision silently.

A validation connection failure leaves a draft. A POST timeout, malformed response,
partial receipt, or receipt-storage failure leaves `uncertain` (or `submitting` if
the database/process failed before the recovery update). Such records cannot be
edited, deleted or submitted again through the UI/API.

An operator must check FBR/IRIS against the seller, date, buyer and recorded payload
before reconciling an uncertain record. Retain any confirmed FBR receipt and invoice
number. Do not reset it to draft merely because a request timed out. Automatic FBR
reconciliation is not implemented: the documented DI endpoints do not provide a
safe idempotency key or a receipt lookup for an unconfirmed POST.

## Verification

`npm test` runs existing regressions plus petroleum tests with mocked FBR and
database operations. It covers default permissions and live revocation, seller
isolation, payload preservation, strict receipt checking, atomic submission,
timeouts, explicit rejections, stale versions and post-acceptance storage failure.
Tests do not publish real invoices or modify live users or seller credentials.

From the frontend directory, `node --test tests/petroleumForm.test.js` checks
catalogue auto-fill, line calculations, fractional unit prices on reload and
the preservation of imported amounts.
