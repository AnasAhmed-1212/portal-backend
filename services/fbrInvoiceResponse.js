const text = (value) => typeof value === "string" ? value.trim() : "";
const hasError = (entry) => Boolean(text(entry?.error) || text(entry?.errorCode) || text(entry?.errorDescription));

const isInvalid = (entry) =>
  String(entry?.statusCode ?? "") === "01" || text(entry?.status).toLowerCase() === "invalid";

const isValid = (entry) =>
  String(entry?.statusCode ?? "") === "00" &&
  (!text(entry?.status) || text(entry.status).toLowerCase() === "valid") &&
  !hasError(entry);

export function inspectFbrInvoiceResponse(httpOk, body, publishing = false) {
  const validation = body?.validationResponse;
  const statuses = validation?.invoiceStatuses ?? body?.invoiceStatuses;
  const items = Array.isArray(statuses) ? statuses : [];
  const invoiceNumber = text(body?.invoiceNumber);
  const hasReceipt = Boolean(invoiceNumber || items.some((item) => item?.invoiceNo || item?.invoiceNumber));
  const gatewayError = text(body?.error);
  const gatewayCode = text(body?.Code ?? body?.code);
  const malformed = gatewayCode === "03" && Boolean(gatewayError);
  const rejected = !hasReceipt && (malformed || (httpOk &&
    (isInvalid(validation) || hasError(validation) || items.some((item) => isInvalid(item) || hasError(item)))));

  const valid = httpOk && body?.success !== false && !gatewayError &&
    !(Array.isArray(body?.errors) && body.errors.length) &&
    (body?.statusCode == null || isValid(body)) && isValid(validation) &&
    (statuses == null || (Array.isArray(statuses) && items.every(isValid))) &&
    (!publishing || Boolean(invoiceNumber));

  const errors = [];
  if (gatewayError) errors.push([gatewayCode && `FBR ${gatewayCode}`, gatewayError].filter(Boolean).join(": "));
  if (hasError(validation)) errors.push([text(validation.errorCode), text(validation.error || validation.errorDescription)].filter(Boolean).join(": "));
  items.forEach((item, index) => {
    if (!isInvalid(item) && !hasError(item)) return;
    errors.push(`Item ${item.itemSNo || index + 1}: ${[text(item.errorCode), text(item.error || item.errorDescription)].filter(Boolean).join(": ") || "FBR rejected this line"}`);
  });

  return {
    valid: Boolean(valid), rejected, malformed, invoiceNumber,
    error: errors.join("\n") || text(body?.message) || "FBR did not confirm acceptance of this invoice",
  };
}
