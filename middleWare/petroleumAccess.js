export const requirePetroleumAccess = (req, res, next) => {
  if (req.user?.role === "admin" || req.user?.canManagePetroleumInvoices === true) return next();
  return res.status(403).json({ success: false, error: "Petroleum invoice access has not been enabled for your account" });
};
