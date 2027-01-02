// Single source for the product name and public contact details. Rename the product here.
export const BRAND = {
  name: "InvoicePulls",
  tagline: "Invoices to accounting-ready data",
  description: "Process invoice PDFs in bulk, review the extracted values and export clean Excel or CSV files without manual data entry.",
  // shortcut: temporary personal address, replace with one on your own domain. No brackets: they would break the mail link.
  supportEmail: "samudraroy10@gmail.com",
  // Used by the Terms, Privacy policy and DPA. shortcut: values in [brackets] are temporary, confirm or replace them before taking customers.
  legal: {
    entity: "[Samudra Roy]",
    address: "[Kolkata], India",
    jurisdiction: "India",
    grievanceOfficer: "[Samudra Roy]", // India: DPDP Act and IT Rules want a named person
    updated: "December 31, 2026", // changing this asks every customer to accept the Terms again (lib/terms.ts)
  },
} as const;
