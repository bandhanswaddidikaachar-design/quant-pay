/**
 * Hard India Regulatory Feature Gate.
 *
 * REGULATED_UPI_ENABLED=false and REGULATED_WALLET_ENABLED=false by default.
 * Any attempt to invoke UPI (NPCI TPAP) or PPI Wallet rails while disabled
 * fails closed with HTTP 451 REGULATORY_APPROVAL_REQUIRED.
 */

export const SANDBOX_RAILS = new Set([
  "SANDBOX_CARD",
  "SANDBOX_NETBANKING",
  "SANDBOX_TEST_RAIL",
]);

export function parseFlag(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    return value.trim().toLowerCase() === "true";
  }
  return false;
}

export function loadRegulatoryConfig(overrides = {}) {
  return {
    sandboxOnly: true,
    realMoneyEnabled: false,
    regulatedUpiEnabled:
      overrides.regulatedUpiEnabled !== undefined
        ? parseFlag(overrides.regulatedUpiEnabled)
        : parseFlag(process.env.REGULATED_UPI_ENABLED),
    regulatedWalletEnabled:
      overrides.regulatedWalletEnabled !== undefined
        ? parseFlag(overrides.regulatedWalletEnabled)
        : parseFlag(process.env.REGULATED_WALLET_ENABLED),
    npciApprovalRef: overrides.npciApprovalRef ?? process.env.NPCI_TPAP_APPROVAL_REF ?? null,
    rbiPpiApprovalRef: overrides.rbiPpiApprovalRef ?? process.env.RBI_PPI_APPROVAL_REF ?? null,
  };
}

export function normalizeRail(rawRail) {
  if (typeof rawRail !== "string" || rawRail.trim().length === 0) {
    return "";
  }
  return rawRail.trim().toUpperCase();
}

export function isUpiRail(rail) {
  return rail === "UPI" || rail.startsWith("UPI_");
}

export function isWalletRail(rail) {
  return rail === "WALLET" || rail === "PPI" || rail.startsWith("WALLET_") || rail.startsWith("PPI_");
}

export function assertRailPermitted(rawRail, regulatoryConfig) {
  const rail = normalizeRail(rawRail);
  if (!rail) {
    throw Object.assign(new Error("Payment rail is required"), {
      status: 400,
      code: "INVALID_RAIL",
    });
  }

  if (isUpiRail(rail)) {
    if (!regulatoryConfig.regulatedUpiEnabled) {
      throw Object.assign(
        new Error(
          "UPI rail is locked (REGULATED_UPI_ENABLED=false). Written NPCI TPAP approval and sponsor PSP bank agreement are required before enabling.",
        ),
        {
          status: 451,
          code: "REGULATORY_APPROVAL_REQUIRED",
          details: {
            rail,
            gate: "REGULATED_UPI_ENABLED",
            enabled: false,
            stageRequired: "Stage 4",
            requiredApproval: "Written NPCI TPAP approval + sponsor PSP bank agreement",
          },
        },
      );
    }
    return rail;
  }

  if (isWalletRail(rail)) {
    if (!regulatoryConfig.regulatedWalletEnabled) {
      throw Object.assign(
        new Error(
          "Wallet/PPI rail is locked (REGULATED_WALLET_ENABLED=false). Written RBI PPI authorisation (or partner PPI issuer agreement) is required before enabling.",
        ),
        {
          status: 451,
          code: "REGULATORY_APPROVAL_REQUIRED",
          details: {
            rail,
            gate: "REGULATED_WALLET_ENABLED",
            enabled: false,
            stageRequired: "Stage 4",
            requiredApproval: "Written RBI PPI authorisation or partner PPI issuer agreement",
          },
        },
      );
    }
    return rail;
  }

  if (!SANDBOX_RAILS.has(rail)) {
    throw Object.assign(
      new Error(`Unsupported sandbox rail "${rail}". Allowed: ${[...SANDBOX_RAILS].join(", ")}`),
      {
        status: 400,
        code: "UNSUPPORTED_RAIL",
      },
    );
  }

  return rail;
}
