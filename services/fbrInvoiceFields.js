export const roundMoney = (value) => Math.round((value + Number.EPSILON * Math.abs(value)) * 100) / 100;

export const cleanFbrText = (value, fallback = "") =>
  String(value ?? fallback)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// FBR validation rejects escaped double quotes in product descriptions.
export const toFbrProductDescription = (value) => cleanFbrText(value)
  .replace(/(\d)"/g, "$1 inch")
  .replaceAll('"', "")
  .trim();

export const calculateLineTax = (item) => {
  if (item.rate === "Exempt") return 0;
  if (/^3rd schedule goods$/i.test(item.saleType)) return null;
  const percentage = /^(\d+(?:\.\d+)?)%$/.exec(item.rate);
  if (percentage) return roundMoney(item.valueSalesExcludingST * Number(percentage[1]) / 100);
  const combined = /^(\d+(?:\.\d+)?)% along with rupees (\d+(?:\.\d+)?) per kilogram$/i.exec(item.rate);
  if (combined) return roundMoney(item.valueSalesExcludingST * Number(combined[1]) / 100 + item.quantity * Number(combined[2]));
  const perUnit = /^(?:rs\.?\s*|rupees\s+)(\d+(?:\.\d+)?)\s*(?:per\s+|\/\s*)(?:unit|kilogram|kg)$/i.exec(item.rate);
  return perUnit ? roundMoney(item.quantity * Number(perUnit[1])) : null;
};
