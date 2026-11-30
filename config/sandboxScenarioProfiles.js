// FBR DI API v1.12, section 10. Retailer scenarios also require retailer registration in IRIS.
const general = [1, 2, 5, 6, 7, 15, 16, 17, 21, 22, 24];
const retail = [8, 26, 27, 28];
const services = [18, 19];
const steel = [3, 4, 11];

const sectors = {
  "All Other Sectors": [],
  Steel: steel,
  FMCG: [8],
  Textile: [9],
  Telecom: [10],
  Petroleum: [12],
  "Electricity Distribution": [13],
  "Gas Distribution": [14],
  Services: services,
  Automobile: [20],
  "CNG Stations": [23],
  Pharmaceuticals: [25],
  "Wholesale / Retails": retail,
};

const withGeneral = (sector, extra) => [...general, ...extra];
const distribution = (sector, extra) => {
  if (sector === "All Other Sectors") return [...general, ...retail];
  if (sector === "Wholesale / Retails") return [1, 2, ...retail];
  return [...extra, ...retail];
};

const rules = {
  Manufacturer: (sector, extra) => {
    if (sector === "Steel") return steel;
    if (sector === "Pharmaceuticals") return general;
    return withGeneral(sector, extra);
  },
  Importer: withGeneral,
  Distributor: distribution,
  Wholesaler: distribution,
  Exporter: withGeneral,
  Retailer: (sector, extra) => {
    if (sector === "All Other Sectors") return [...general, ...retail];
    if (sector === "Steel") return steel;
    return [...extra, ...retail];
  },
  "Service Provider": (sector, extra) => [
    ...(sector === "All Other Sectors" ? general : extra),
    ...services,
  ],
  Other: withGeneral,
};

export const sandboxScenarioProfiles = Object.fromEntries(Object.entries(rules).map(([activity, rule]) => [
  activity,
  Object.fromEntries(Object.entries(sectors).map(([sector, extra]) => [
    sector,
    [...new Set(rule(sector, extra))].sort((a, b) => a - b).map((number) => `SN${String(number).padStart(3, "0")}`),
  ])),
]));
